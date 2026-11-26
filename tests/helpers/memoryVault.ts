import { vi } from "vitest";

/** In-memory stand-in for the parts of Obsidian's DataAdapter that RunLog uses. */
export function memoryAdapter() {
    const files = new Map<string, string>();
    const folders = new Set<string>();
    const adapter = {
        exists: async (p: string) => files.has(p) || folders.has(p),
        mkdir: async (p: string) => { folders.add(p); },
        stat: async (p: string) => (folders.has(p) ? { type: "folder" } : files.has(p) ? { type: "file" } : null),
        write: vi.fn(async (p: string, data: string) => { files.set(p, data); }),
    };
    return { adapter, files, folders };
}
