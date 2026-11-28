// Candidate-selection prompt, shared by the plugin (autoWikilinkEngine.ts) and the offline replay
// so both send exactly the same text. Plain JavaScript with JSDoc
// types so Node scripts can import it without a build step.

/**
 * A candidate is "clearly more active" than another only when frequency and recency agree and the
 * frequency gap is large. Below this, activity is treated as too close to decide a thin-context mention.
 */
export const CLEAR_ACTIVITY_RATIO = 3;
export const CLEAR_ACTIVITY_MIN_GAP = 5;

/**
 * @typedef {{ mentions?: number, daysSinceActive?: number }} Activity
 *   `daysSinceActive` is whole days; `Infinity` means never active.
 * @typedef {Activity & {
 *   id: string, title: string, aliases: string[], misspellings: string[],
 *   matchedBy?: string, details: string,
 * }} SelectionCandidate
 *   `matchedBy` says which name matched the mention, e.g. `alias "Matt"`. `details` is the body
 *   preview and past mentions, already formatted.
 * @typedef {{ header?: string | null, displayName: string, sentence: string }} Occurrence
 *   `sentence` has the mention replaced by `<entity/>`.
 */

/**
 * True when `a` has at least CLEAR_ACTIVITY_RATIO times and CLEAR_ACTIVITY_MIN_GAP more mentions
 * than `b` and was active more recently. False when either lacks data.
 * @param {Activity} a
 * @param {Activity} b
 * @returns {boolean}
 */
export function clearlyMoreActive(a, b) {
    if (![a.mentions, b.mentions, a.daysSinceActive, b.daysSinceActive].every((v) => typeof v === "number")) return false;
    return a.mentions >= CLEAR_ACTIVITY_RATIO * b.mentions
        && a.mentions - b.mentions >= CLEAR_ACTIVITY_MIN_GAP
        && a.daysSinceActive < b.daysSinceActive;
}

/**
 * @param {SelectionCandidate} c
 * @param {SelectionCandidate[]} all
 * @returns {string}
 */
export function activityLine(c, all) {
    if (typeof c.mentions !== "number" || typeof c.daysSinceActive !== "number") return "Activity: unknown";
    const days = c.daysSinceActive;
    const when = days === Infinity ? "never active" : `last active ${days} ${days === 1 ? "day" : "days"} ago`;
    const beats = all.filter((o) => o !== c && clearlyMoreActive(c, o)).map((o) => o.id);
    return `Activity: ${c.mentions} ${c.mentions === 1 ? "mention" : "mentions"}, ${when}.` +
        (beats.length ? ` Clearly more active than: ${beats.join(", ")}.` : "");
}

/**
 * @param {"phonetic" | "semantic"} matchStrategy
 * @returns {string}
 */
export function candidateSelectionSystemPrompt(matchStrategy) {
    const phonetic = matchStrategy !== "semantic";
    return `
You match a name mentioned in a speech-to-text journal transcript to the right note in the author's personal knowledge base.

The mention is shown in the passages as ⟦like this⟧, exactly as transcribed. ${phonetic
        ? "Transcription often misspells names but usually keeps how they sound. Names that sound the same (Aiden, Aidan) cannot be told apart by spelling, but a name that sounds clearly different from the mention is evidence against that candidate."
        : "The speaker may describe it casually instead of using its exact title (\"Bedroom Shelf Project\" for \"Building Shelves for Sleep Room\"), so compare meaning, not wording."}

Each candidate lists its title, aliases, and learned misspellings (spellings saved from earlier corrections)${phonetic
        ? ", and which of those matched the mention. When names sound alike, which kind of name matched does not favor one candidate over another."
        : "."}

In a candidate's sample occurrences, <entity/> stands for that candidate.

Each candidate also shows how many notes mention it and when it was last active. "Clearly more active than" lists the candidates it beats by a wide margin on both counts; it is computed for you, so use it as given.

Decide in this order:
1. Name: keep the candidates whose names could ${phonetic ? "sound like" : "mean the same as"} the mention.
2. Context: among those, compare the passages (who else is mentioned, what is happening) with each candidate's body preview and past mentions.${phonetic
        ? " Someone named separately in the same passage is usually a different person. Descriptions in note titles say who the person is, not who was present."
        : ""} Headings were generated later and are weak evidence. If the passages clearly identify one candidate, choose it even if it is far less active.
3. Activity: if the passages do not clearly identify one candidate, and one remaining candidate is clearly more active than every other remaining candidate, choose it. Otherwise activity does not settle it: choose the best fit, and answer "uncertain" unless the passages lean toward it.

Answer "none" if no candidate fits or the text suggests something new.

Confidence:
- "certain": the name and the passages both point to one candidate.
- "likely": the name fits, and either the passages lean toward the candidate or it is clearly more active than every other remaining candidate.
- "uncertain": the passages are thin or neutral and no candidate is clearly more active than the other remaining ones, or the name is a stretch.
`.trim();
}

const list = (/** @type {string[]} */ names) => (names.length ? names.join(", ") : "(none)");

/**
 * Body preview and past mentions for one candidate block.
 * @param {string} bodyPreview
 * @param {{ header?: string | null, sentence: string }[]} sampleOccurrences
 * @returns {string}
 */
export function candidateDetails(bodyPreview, sampleOccurrences) {
    const samples = sampleOccurrences.map((o, i) => `  ${i + 1}. ${o.header ? `[${o.header}] ` : ""}${o.sentence}`).join("\n");
    return [
        "Body preview:",
        bodyPreview ? bodyPreview.split("\n").map((l) => `> ${l}`).join("\n") : "> (empty)",
        "",
        "Sample occurrences:",
        samples || "  (none)",
    ].join("\n");
}

/**
 * @param {{ type: string, occurrences: Occurrence[], candidates: SelectionCandidate[] }} input
 * @returns {string}
 */
export function candidateSelectionUserPrompt({ type, occurrences, candidates }) {
    const spoken = [...new Set(occurrences.map((o) => o.displayName))];
    const passages = occurrences.map((o, i) => {
        const heading = o.header ? `[Heading: ${cleanTags(o.header)}] ` : "";
        return `${i + 1}. ${heading}${cleanTags(o.sentence.split("<entity/>").join(`⟦${o.displayName}⟧`))}`;
    });
    const blocks = candidates.map((c) => [
        `### ${c.id}`,
        `Title: ${c.title}`,
        `Aliases: ${list(c.aliases)}`,
        `Learned misspellings: ${list(c.misspellings)}`,
        ...(c.matchedBy ? [`Matched the mention by: ${c.matchedBy}`] : []),
        activityLine(c, candidates),
        "",
        c.details,
    ].join("\n"));
    return [
        "## Mention",
        `Transcribed as: ${spoken.map((s) => JSON.stringify(s)).join(", ")} (type: ${type})`,
        "",
        "### Passages",
        ...passages,
        "",
        "## Candidates",
        "",
        blocks.join("\n\n"),
        "",
        "Return the best matching candidate ID, or \"none\".",
    ].join("\n");
}

/**
 * Which name matched the mention, e.g. `alias "Matt"`.
 * @param {string | undefined} name
 * @param {{ basename?: string, aliases?: string[], misspellings?: string[] }} file
 * @returns {string | undefined}
 */
export function describeMatchedName(name, file) {
    if (!name) return undefined;
    const lower = name.toLowerCase();
    if (file.basename?.toLowerCase() === lower) return `title "${name}"`;
    if ((file.aliases ?? []).some((a) => a.toLowerCase() === lower)) return `alias "${name}"`;
    if ((file.misspellings ?? []).some((m) => m.toLowerCase() === lower)) return `learned misspelling "${name}"`;
    return `"${name}"`;
}

/**
 * Plain text for any entity markup left in a passage, including a tag cut off at the end.
 * @param {string} text
 * @returns {string}
 */
export function cleanTags(text) {
    return text
        .replace(/<entity\b[^>]*>(.*?)<\/entity>/g, "$1")
        .replace(/<\/?entity\b[^>]*(>|$)/g, "")
        .trim();
}
