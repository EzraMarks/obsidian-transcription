/**
 * Offline unit tests for the run log. No network, no Obsidian, no API key.
 *   npx vitest run tests/runLog.test.ts
 */
import { describe, expect, it, vi } from "vitest";
import { classifyLinkDecision, RunLog } from "src/runLog";
import { memoryAdapter } from "./helpers/memoryVault";

function memoryVault() {
    const memory = memoryAdapter();
    return { ...memory, vault: { adapter: memory.adapter } as any };
}

const META = { pluginVersion: "test", pipelinePath: "Pipelines/Journal.md", audioPath: "Audio/a.m4a" };

describe("classifyLinkDecision", () => {
    it("separates a generic word tagged as an entity from a real name linked to the wrong note", () => {
        expect(classifyLinkDecision({ choice: "not_entity" }))
            .toEqual({ outcome: "not_an_entity", issue: "tagged_non_entity" });
        expect(classifyLinkDecision({ choice: "not_entity", suggestedPath: "People/Person.md" }))
            .toEqual({ outcome: "not_an_entity", issue: "tagged_non_entity" });
        expect(classifyLinkDecision({ choice: "link", suggestedPath: "People/Jon.md", chosenPath: "People/Mike.md" }))
            .toEqual({ outcome: "wrong_note_corrected", issue: "wrong_note_suggested" });
    });

    it("covers accepted, missed, new and unlinked outcomes", () => {
        expect(classifyLinkDecision({ choice: "link", suggestedPath: "a.md", chosenPath: "a.md" }))
            .toEqual({ outcome: "accepted_suggestion" });
        expect(classifyLinkDecision({ choice: "link", chosenPath: "a.md" }))
            .toEqual({ outcome: "linked_without_suggestion", issue: "missed_existing_note" });
        expect(classifyLinkDecision({ choice: "new" })).toEqual({ outcome: "new_note" });
        expect(classifyLinkDecision({ choice: "new", suggestedPath: "a.md" }))
            .toEqual({ outcome: "new_note", issue: "wrong_note_suggested" });
        expect(classifyLinkDecision({ choice: "ignore" })).toEqual({ outcome: "left_unlinked" });
        // "Link" selected but no file chosen behaves like an unlinked name.
        expect(classifyLinkDecision({ choice: "link" })).toEqual({ outcome: "left_unlinked" });
    });

    it("does not infer a wrong-note issue when a preselected suggestion is ignored", () => {
        // Ignore is ambiguous: the suggestion may be right but not worth linking. Only an explicit
        // correction (linking another note or creating a new one) earns wrong_note_suggested.
        expect(classifyLinkDecision({ choice: "ignore", suggestedPath: "a.md" })).toEqual({ outcome: "left_unlinked" });
        expect(classifyLinkDecision({ choice: "link", suggestedPath: "a.md" })).toEqual({ outcome: "left_unlinked" });
    });
});

describe("RunLog", () => {
    it("keeps one log through pause and resume and saves feedback on the completed run", async () => {
        const { vault, files, folders } = memoryVault();
        const log = new RunLog(vault, "/Logs/Journal Transcription/", META);
        await log.save();

        const step = log.beginStep("links", "auto_wikilink");
        step.status = "paused";
        await log.setStatus("paused");
        expect(log.getPausedStep()).toBe(step);

        await log.setStatus("running");
        step.status = "completed";
        await log.writeJournal(async () => {});
        await log.setStatus("completed");
        expect(JSON.parse(files.get(log.filePath)!).note).toBe("");
        await log.setNote("person is generic; Jon is the wrong Jon");

        expect([...folders]).toEqual(["Logs", "Logs/Journal Transcription"]);
        expect([...files.keys()]).toEqual([log.filePath]);
        expect(log.filePath).toMatch(/^Logs\/Journal Transcription\/.+ Journal transcription [0-9a-f]{32}\.json$/);

        const run = JSON.parse(files.get(log.filePath)!);
        expect(Object.keys(run)[0]).toBe("note");
        expect(run.note).toBe("person is generic; Jon is the wrong Jon");
        expect(run.status).toBe("completed");
        expect(run.journalWrite).toBe("completed");
        expect(run.events.map((e: { status: string }) => e.status)).toEqual(["running", "paused", "running", "completed"]);
        expect(run.steps).toHaveLength(1);
    });

    it("trims feedback and saves it on submit", async () => {
        const { vault, files, adapter } = memoryVault();
        const log = new RunLog(vault, "Logs", META);
        await log.setNote("  Check the names  ");
        expect(adapter.write).toHaveBeenCalledTimes(1);
        expect(JSON.parse(files.get(log.filePath)!).note).toBe("Check the names");
    });

    it("marks a paused step cancelled when the paused review is discarded", async () => {
        const { vault, files } = memoryVault();
        const log = new RunLog(vault, "Logs", META);
        const step = log.beginStep("links", "auto_wikilink");
        step.status = "paused";
        await log.setStatus("discarded");
        const run = JSON.parse(files.get(log.filePath)!);
        expect(run.status).toBe("discarded");
        expect(run.steps[0].status).toBe("cancelled");
    });

    it("records only a safe error class on failure, never the message", async () => {
        const { vault, files } = memoryVault();
        const log = new RunLog(vault, "Logs", META);
        await log.setStatus("failed", new TypeError("401 Bearer sk-secret echoed by vendor"));
        const raw = files.get(log.filePath)!;
        const run = JSON.parse(raw);
        expect(run).toMatchObject({ status: "failed", errorType: "TypeError" });
        expect(run).not.toHaveProperty("errorMessage");
        expect(raw).not.toContain("sk-secret");
    });

    it("refuses folders that escape the vault and does not throw", async () => {
        const { vault, adapter } = memoryVault();
        const log = new RunLog(vault, "Logs/../../outside", META);
        await expect(log.save()).resolves.toBeUndefined();
        expect(adapter.write).not.toHaveBeenCalled();
    });

    it("serializes saves so the last write holds the newest state", async () => {
        const { vault, files, adapter } = memoryVault();
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const realWrite = adapter.write.getMockImplementation()!;
        adapter.write.mockImplementationOnce(async (p: string, d: string) => { await gate; await realWrite(p, d); });

        const log = new RunLog(vault, "Logs", META);
        const first = log.save();
        // Let the first write serialize the old state and block before setting the newer note.
        await vi.waitFor(() => expect(adapter.write).toHaveBeenCalledTimes(1));
        const second = log.setNote("newest");
        release();
        await Promise.all([first, second]);
        expect(JSON.parse(files.get(log.filePath)!).note).toBe("newest");
    });
});
