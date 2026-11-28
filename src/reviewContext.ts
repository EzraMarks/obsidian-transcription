/**
 * Plain-text context for the link review dialog, built from the tagged transcript.
 * Pure functions: no Obsidian or DOM access, so they can be tested offline.
 */

export interface ContextSegment {
    text: string;
    /** True for a mention of the entity being reviewed. */
    mention?: boolean;
}

export interface ContextParagraph {
    heading?: boolean;
    segments: ContextSegment[];
}

const ENTITY_TAG = /<entity id="([^"]*)" type="([^"]*)">([\s\S]*?)<\/entity>/;
const AUDIO_GAP = /<audio-gap\b[^>]*\/>/g;
/** Shown in place of an unclear-audio placeholder; the final transcript uses the same word. */
export const INAUDIBLE = "[inaudible]";

/**
 * Readable text for review: unclear-audio placeholders become "[inaudible]", complete entity tags
 * keep their inner text, and stray or cut-off entity tags are dropped.
 */
export function cleanMarkup(text: string): string {
    return text
        .replace(AUDIO_GAP, INAUDIBLE)
        .replace(/<entity\b[^>]*>([\s\S]*?)<\/entity>/g, "$1")
        .replace(/<\/?entity\b[^>]*(>|$)/g, "")
        .replace(/<audio-gap\b[^>]*$/, "");
}

/**
 * One short excerpt (an occurrence sentence, with the reviewed mention as `<entity/>`) as segments.
 * Leading/trailing ellipses mark that the excerpt is cut from a longer paragraph.
 */
export function excerptSegments(sentence: string, displayName: string): ContextSegment[] {
    const parts = sentence.trim().split("<entity/>");
    const segments: ContextSegment[] = [];
    parts.forEach((part, i) => {
        const text = cleanMarkup(part);
        if (text) segments.push({ text });
        if (i < parts.length - 1) segments.push({ text: displayName, mention: true });
    });
    return [{ text: "…" }, ...segments, { text: "…" }];
}

interface Line { text: string; heading: boolean }

function paragraphs(taggedText: string): Line[] {
    return taggedText
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "")
        .map((line) => {
            const heading = /^#{1,6}\s/.test(line);
            return { text: heading ? line.replace(/^#{1,6}\s+/, "") : line, heading };
        });
}

/** All complete entity tags in a line (tsconfig targets ES6 libs, so no String.matchAll). */
interface EntityTag { index: number; whole: string; id: string; type: string; inner: string }

function entityTags(text: string): EntityTag[] {
    const re = new RegExp(ENTITY_TAG.source, "g");
    const tags: EntityTag[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) tags.push({ index: m.index, whole: m[0], id: m[1], type: m[2], inner: m[3] });
    return tags;
}

function segmentsFor(text: string, entity: { canonicalName: string; type: string }): ContextSegment[] {
    const segments: ContextSegment[] = [];
    const push = (value: string, mention?: boolean) => {
        const clean = mention ? value : cleanMarkup(value);
        if (!clean) return;
        const last = segments[segments.length - 1];
        if (last && !last.mention && !mention) last.text += clean;
        else segments.push(mention ? { text: clean, mention: true } : { text: clean });
    };
    let at = 0;
    for (const tag of entityTags(text)) {
        push(text.slice(at, tag.index));
        const isTarget = tag.id === entity.canonicalName && tag.type === entity.type;
        push(isTarget ? cleanMarkup(tag.inner) : tag.inner, isTarget);
        at = tag.index + tag.whole.length;
    }
    push(text.slice(at));
    return segments;
}

function mentionIndexes(lines: Line[], entity: { canonicalName: string; type: string }): number[] {
    return lines.flatMap((line, i) =>
        entityTags(line.text).some((t) => t.id === entity.canonicalName && t.type === entity.type) ? [i] : []);
}

/**
 * Paragraphs around every mention of the entity, `radius` paragraphs on each side (0 = only the
 * paragraphs that mention it). Overlapping or adjacent ranges are merged so a paragraph appears
 * once even when it mentions the entity repeatedly. Each block is a run of consecutive paragraphs.
 */
export function surroundingContext(
    taggedText: string, entity: { canonicalName: string; type: string }, radius: number,
): ContextParagraph[][] {
    const lines = paragraphs(taggedText);
    const ranges: [number, number][] = [];
    for (const i of mentionIndexes(lines, entity)) {
        const start = Math.max(0, i - radius);
        const end = Math.min(lines.length - 1, i + radius);
        const last = ranges[ranges.length - 1];
        if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
    }
    return ranges.map(([start, end]) => lines.slice(start, end + 1).map((line) => ({
        ...(line.heading ? { heading: true } : {}),
        segments: segmentsFor(line.text, entity),
    })));
}

/** The smallest radius that already shows every paragraph, or -1 if the entity has no tagged mention. */
export function fullContextRadius(taggedText: string, entity: { canonicalName: string; type: string }): number {
    const lines = paragraphs(taggedText);
    const indexes = mentionIndexes(lines, entity);
    if (indexes.length === 0) return -1;
    // Every paragraph must be within the radius of its nearest mention.
    let radius = 0;
    lines.forEach((_, i) => {
        radius = Math.max(radius, Math.min(...indexes.map((m) => Math.abs(m - i))));
    });
    return radius;
}
