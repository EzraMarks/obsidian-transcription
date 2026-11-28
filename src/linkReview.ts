/**
 * Which of a note's names led to a link suggestion, and removing a wrong saved misspelling.
 * Pure functions so they can be tested offline.
 */

/** The suggested note and the exact name on it that phonetically matched the transcript. */
export interface SuggestionMatch {
    path: string;
    name: string;
}

/** A saved misspelling the reviewer asked to remove. Applied only when the review is applied. */
export interface MisspellingRemoval {
    path: string;
    name: string;
}

export type MatchedNameKind = "title" | "alias" | "misspelling";

const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What kind of name `name` is on the note today, or undefined if the note no longer has it (the
 * trace is then stale and should not be shown). A name that is also a title or alias is reported
 * as that, so only a misspelling saved on its own is treated as one.
 */
export function matchedNameKind(
    name: string, note: { basename: string; aliases?: readonly string[]; misspellings?: readonly string[] },
): MatchedNameKind | undefined {
    if (same(note.basename, name)) return "title";
    if ((note.aliases ?? []).some((a) => same(a, name))) return "alias";
    if ((note.misspellings ?? []).some((m) => same(m, name))) return "misspelling";
    return undefined;
}

/**
 * Remove `name` from a note's frontmatter `misspellings` (case-insensitive), leaving every other
 * value, including aliases, untouched. Accepts a single string as Obsidian does. Removes the key
 * when nothing is left. Returns whether anything changed, so a repeat or concurrent removal is a no-op.
 */
export function removeSavedMisspelling(frontmatter: Record<string, unknown>, name: string): boolean {
    const current = frontmatter.misspellings;
    const list = Array.isArray(current) ? current : typeof current === "string" ? [current] : [];
    const kept = list.filter((m) => !same(m, name));
    if (kept.length === list.length) return false;
    if (kept.length === 0) delete frontmatter.misspellings;
    else frontmatter.misspellings = kept;
    return true;
}

/** One removal per note and name, so several entities pointing at the same misspelling apply once. */
export function uniqueRemovals(removals: readonly (MisspellingRemoval | undefined)[]): MisspellingRemoval[] {
    const seen = new Map<string, MisspellingRemoval>();
    for (const r of removals) {
        if (!r || !r.path || !r.name?.trim()) continue;
        const key = `${r.path}\u0000${r.name.trim().toLowerCase()}`;
        if (!seen.has(key)) seen.set(key, { path: r.path, name: r.name.trim() });
    }
    return [...seen.values()];
}

/** A value restored from older saved review state, or undefined if it is missing or malformed. */
export function restoredPathAndName<T extends { path: string; name: string }>(value: unknown): T | undefined {
    if (!value || typeof value !== "object") return undefined;
    const { path, name } = value as Record<string, unknown>;
    return typeof path === "string" && path && typeof name === "string" && name.trim() ? { path, name } as T : undefined;
}
