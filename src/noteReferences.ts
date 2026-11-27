import { getLinkpath, type CachedMetadata, type MetadataCache, type ReferenceCache, type TFile } from "obsidian";

export function compareNotePositions(a: ReferenceCache["position"], b: ReferenceCache["position"]): number {
    return a.start.offset - b.start.offset;
}

export function* resolvedNoteReferences(
    cache: MetadataCache,
    note: TFile,
    metadata: CachedMetadata | null = cache.getFileCache(note),
): Generator<{ file: TFile; reference: ReferenceCache }> {
    const references = [...(metadata?.links ?? []), ...(metadata?.embeds ?? [])];
    references.sort((a, b) => compareNotePositions(a.position, b.position));

    for (const reference of references) {
        const file = cache.getFirstLinkpathDest(getLinkpath(reference.link), note.path);
        if (file) yield { file, reference };
    }
}

export function findReferenceEnd(text: string, reference: ReferenceCache): number | undefined {
    const { original, position } = reference;
    if (!original) return undefined;

    const start = position.start.offset;
    if (text.startsWith(original, start)) return start + original.length;

    // Earlier writes can move the link before Obsidian refreshes its metadata cache.
    // Recover a unique match and leave ambiguous notes alone.
    const shifted = text.indexOf(original);
    if (shifted !== -1 && shifted === text.lastIndexOf(original)) return shifted + original.length;
    return undefined;
}
