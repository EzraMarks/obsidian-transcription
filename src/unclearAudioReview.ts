/**
 * Pure helpers for the automatic unclear-audio markers: replacing passages the check could not
 * resolve, keeping those markers intact through later pipeline steps, and summarizing the result.
 *
 * Later steps (cleanup, headers, linking) see an opaque placeholder such as `<audio-gap id="1-qzxkt" />`.
 * It has no times for a cleanup prompt to reformat, no guess to build on, and a per-run code that
 * dictated words cannot produce. The final text gets the real marker back: `(not transcribed 5:00–5:09)`.
 * A marker a later step lost is still written, at the end, with its own time range.
 */
import type { UnclearSpan } from "./engines/unclearAudioDetector";

/**
 * - `keep`: leave the transcript as it is.
 * - `edit`: replace the flagged words with other text.
 * - `not_transcribed`: the recognizers could not agree; the words may still be recoverable from the recording.
 * - `inaudible`: judged unrecoverable.
 * The pipeline itself only ever writes `not_transcribed`; the others remain for direct use and tests.
 */
export type AudioDecision =
    | { action: "keep" }
    | { action: "edit"; text: string }
    | { action: "not_transcribed" }
    | { action: "inaudible" };

/** Canonical placeholder → final marker text. Kept in memory with a paused run. */
export type AudioMarkers = Record<string, string>;

const MARKER_LABEL = { not_transcribed: "not transcribed", inaudible: "inaudible" } as const;
const NONCE_LETTERS = "bcdfghjklmnpqrstvwxz";

const placeholder = (n: number | string, nonce: string) => `<audio-gap id="${n}-${nonce.toLowerCase()}" />`;

/**
 * Tolerate case, spacing, quote and Markdown-escaping changes. The per-run ID still has to match.
 */
const RENDERED_PLACEHOLDER = /([ \t]*)`?(?:\\?<|&lt;)audio-gap[ \t]+id[ \t]*=[ \t]*(?:["']|&quot;|&#39;)?(\d+)-([a-z]{5})(?:["']|&quot;|&#39;)?[ \t]*\/?[ \t]*(?:\\?>|&gt;)`?/gi;

// This tag name is reserved for pipeline placeholders, including tags returned with a damaged ID.
const AUDIO_GAP_TAG = /[ \t]*`?(?:\\?<|&lt;)\/?audio-gap(?=[ \t/\\>]|&gt;)[^<>\r\n]*?(?:\\?>|&gt;)`?/gi;

export function containsAudioGapTag(text: string): boolean {
    return text.search(AUDIO_GAP_TAG) !== -1;
}

export interface AudioGapChanges {
    missing: number;
    reformatted: number;
    duplicated: number;
    unrecognized: number;
}

function inspectAudioGapTags(input: readonly string[], markers: AudioMarkers) {
    const counts = new Map<string, { total: number; reformatted: number }>();
    let unrecognized = 0;
    for (const text of input) {
        const remaining = text.replace(RENDERED_PLACEHOLDER, (match, _lead, n: string, nonce: string) => {
            const key = placeholder(Number(n), nonce);
            if (!(key in markers)) return match;
            const count = counts.get(key) ?? { total: 0, reformatted: 0 };
            count.total++;
            if (match.trim() !== key) count.reformatted++;
            counts.set(key, count);
            return "";
        });
        unrecognized += Array.from(remaining.matchAll(AUDIO_GAP_TAG)).length;
    }
    return { counts, unrecognized };
}

/** Counts only changes introduced in this output, so an earlier anomaly is not blamed on later steps. */
export function audioGapChanges(input: readonly string[], output: string, markers: AudioMarkers): AudioGapChanges | undefined {
    if (!Object.keys(markers).length) return;
    const before = inspectAudioGapTags(input, markers);
    const after = inspectAudioGapTags([output], markers);
    const changes: AudioGapChanges = {
        missing: 0, reformatted: 0, duplicated: 0,
        unrecognized: Math.max(0, after.unrecognized - before.unrecognized),
    };
    for (const [key, count] of after.counts) {
        const prior = before.counts.get(key);
        changes.reformatted += Math.max(0, count.reformatted - (prior?.reformatted ?? 0));
        changes.duplicated += Math.max(0, count.total - Math.max(1, prior?.total ?? 0));
    }
    for (const key of before.counts.keys()) {
        if (!after.counts.has(key)) changes.missing++;
    }
    return Object.values(changes).some(Boolean) ? changes : undefined;
}

export function newMarkerNonce(): string {
    let nonce = "";
    for (let i = 0; i < 5; i++) nonce += NONCE_LETTERS[Math.floor(Math.random() * NONCE_LETTERS.length)];
    return nonce;
}

export function formatClock(seconds: number): string {
    const s = Math.max(0, seconds);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    const pad = (n: number) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** Times as written into markers. The end is rounded up so it never precedes the start. */
export function formatRange(startTime: number, endTime: number): string {
    const start = Math.floor(startTime), end = Math.max(start + 1, Math.ceil(endTime));
    return `${formatClock(start)}–${formatClock(end)}`;
}

/** The marker length as written: whole seconds, rounded the same way as `formatRange`. */
export function markedSeconds(spans: readonly Pick<UnclearSpan, "startTime" | "endTime">[]): number {
    return spans.reduce((sum, s) => sum + Math.max(1, Math.ceil(s.endTime) - Math.floor(s.startTime)), 0);
}

/** What one recording's check found, for the compact notice and the run log. */
export interface AudioCheckSummary {
    recording: string;
    /** Seconds of audio covered by the transcript. */
    duration: number;
    /** Passages replaced by markers, and their length in seconds. */
    passages: number;
    seconds: number;
    /** Seconds of disagreement left unmarked because the second pass itself was unreliable there. */
    uncheckedSeconds: number;
    /** Where the second pass appears to stop: nothing after this was checked. */
    incompleteFrom?: number;
    /** The wording check could not run; its short flags kept Whisper's text and count as unchecked. */
    wordingCheckFailed?: boolean;
    /** Why the whole check could not run; the transcript was then kept unchecked. */
    skipped?: string;
}

const seconds = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : formatClock(s));

/**
 * One line for the entity review (or a notice when there is none), or undefined when there is
 * nothing to report. Short on purpose: it is meant to be glanced at across recordings.
 */
export function audioNotice(summary: AudioCheckSummary): string | undefined {
    const { recording, duration, passages, uncheckedSeconds, incompleteFrom, wordingCheckFailed, skipped } = summary;
    if (skipped) return `${recording}: not checked for unclear audio (${skipped}).`;
    const parts: string[] = [];
    if (passages) {
        const share = duration > 0 ? ` (${Math.max(1, Math.round((100 * summary.seconds) / duration))}%)` : "";
        parts.push(`${seconds(summary.seconds)} of ${formatClock(duration)} not transcribed${share}, ${passages} passage${passages === 1 ? "" : "s"}`);
    }
    if (uncheckedSeconds > 0) parts.push(`${seconds(uncheckedSeconds)} could not be checked`);
    if (incompleteFrom !== undefined) parts.push(`not checked after ${formatClock(incompleteFrom)}`);
    if (wordingCheckFailed) parts.push("wording check unavailable");
    return parts.length ? `${recording}: ${parts.join("; ")}.` : undefined;
}

/**
 * Apply decisions to the text the spans index into. Only the flagged ranges change.
 * Throws, without touching `markers`, if any span does not match the text exactly, is out of
 * order or overlaps another. Callers then keep the text unchanged.
 */
export function applyAudioDecisions(
    text: string, spans: readonly UnclearSpan[], decisions: readonly AudioDecision[], markers: AudioMarkers,
    nonce = newMarkerNonce(),
): string {
    let previousEnd = 0;
    for (const { primary: { start, end }, primaryText } of spans) {
        if (!(start >= previousEnd && end >= start && end <= text.length) || text.slice(start, end) !== primaryText) {
            throw new Error("Unclear-audio ranges do not match the transcript.");
        }
        previousEnd = end;
    }

    const created: AudioMarkers = {};
    let next = Object.keys(markers).length + 1;
    const replacements = spans.map((span, i) => {
        const decision = decisions[i] ?? { action: "keep" };
        if (decision.action === "keep") return null;
        if (decision.action === "edit") {
            const edited = decision.text.trim();
            return edited === span.primaryText.trim() ? null : edited;
        }
        const key = placeholder(next++, nonce);
        created[key] = `(${MARKER_LABEL[decision.action]} ${formatRange(span.startTime, span.endTime)})`;
        return key;
    });

    // Right to left, so earlier offsets stay valid.
    for (let i = spans.length - 1; i >= 0; i--) {
        const replacement = replacements[i];
        if (replacement === null) continue;
        let { start, end } = spans[i].primary;
        if (start === end) {
            // Insertion (missing speech): add a separating space on whichever side needs one.
            if (!replacement) continue;
            const before = start > 0 && !/\s/.test(text[start - 1]) ? " " : "";
            const after = start < text.length && !/\s/.test(text[start]) ? " " : "";
            text = text.slice(0, start) + before + replacement + after + text.slice(end);
            continue;
        }
        // Deleting the words outright: also drop one neighbouring space.
        if (!replacement && /\s/.test(text[end] ?? "")) end++;
        else if (!replacement && start > 0 && /\s/.test(text[start - 1])) start--;
        text = text.slice(0, start) + replacement + text.slice(end);
    }
    Object.assign(markers, created);
    return text;
}

/**
 * Swap placeholders for final markers. The first copy of each is restored and later copies are
 * removed. A marker no step kept is appended at the end with its own time range, so the
 * reviewer's decision always reaches the journal.
 */
export function restoreAudioMarkers(text: string, markers: AudioMarkers): { text: string; missing: number } {
    const seen = new Set<string>();
    let restored = text.replace(RENDERED_PLACEHOLDER, (match, lead: string, n: string, nonce: string) => {
        const key = placeholder(Number(n), nonce);
        if (!(key in markers)) return match;
        if (seen.has(key)) return "";
        seen.add(key);
        return lead + markers[key];
    });
    restored = restored.replace(AUDIO_GAP_TAG, "");
    const lost = Object.keys(markers).filter((key) => !seen.has(key)).map((key) => markers[key]);
    if (lost.length) restored = restored.trimEnd() + `\n\nUnclear audio (position lost in processing): ${lost.join(", ")}`;
    return { text: restored, missing: lost.length };
}
