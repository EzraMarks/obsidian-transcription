import { normalizePath, Notice, Vault } from "obsidian";
import type { AudioGapChanges } from "./unclearAudioReview";

export type RunStatus = "running" | "paused" | "completed" | "cancelled" | "discarded" | "failed";
export type StepStatus = "running" | "paused" | "completed" | "skipped" | "cancelled" | "failed";

/**
 * One provider call made while executing a step. `request` is the exact payload sent (no credentials).
 * Failures keep only a safe error class: vendor and transport messages can echo sensitive data.
 */
export type ModelCallLog = {
    purpose: string;
    request: unknown;
    response?: string;
    durationMs: number;
    errorType?: string;
};
export type ModelCallRecorder = (call: ModelCallLog) => void;

export type StepLog = {
    name: string;
    type: string;
    status: StepStatus;
    durationMs: number;
    input?: unknown;
    output?: string;
    errorType?: string;
    details?: Record<string, unknown>;
    modelCalls?: ModelCallLog[];
};

/**
 * Human choice in the wikilink review.
 * - `ignore`: a real name/entity that should stay unlinked here.
 * - `not_entity`: the tagger marked a generic word (e.g. "person") as an entity.
 */
export type ReviewChoice = "link" | "new" | "ignore" | "not_entity";

export type LinkOutcome =
    | "accepted_suggestion"
    | "wrong_note_corrected"
    | "linked_without_suggestion"
    | "new_note"
    | "not_an_entity"
    | "left_unlinked";

/** What went wrong upstream, if anything: tagging (generic word tagged) vs matching (wrong or missing note). */
export type LinkIssue = "tagged_non_entity" | "wrong_note_suggested" | "missed_existing_note";

export function classifyLinkDecision(decision: {
    suggestedPath?: string;
    choice: ReviewChoice;
    chosenPath?: string;
}): { outcome: LinkOutcome; issue?: LinkIssue } {
    const { suggestedPath, choice, chosenPath } = decision;
    if (choice === "not_entity") return { outcome: "not_an_entity", issue: "tagged_non_entity" };
    if (choice === "link" && chosenPath) {
        if (!suggestedPath) return { outcome: "linked_without_suggestion", issue: "missed_existing_note" };
        if (suggestedPath === chosenPath) return { outcome: "accepted_suggestion" };
        return { outcome: "wrong_note_corrected", issue: "wrong_note_suggested" };
    }
    if (choice === "new") {
        // Choosing a new note over a suggestion is an explicit correction.
        return suggestedPath ? { outcome: "new_note", issue: "wrong_note_suggested" } : { outcome: "new_note" };
    }
    // "ignore", or "link" without a chosen file: the name stays unlinked. Ignoring a suggestion is
    // ambiguous (wrong note, or right note but not worth linking), so no issue is inferred.
    return { outcome: "left_unlinked" };
}

export function recorderFor(step: StepLog | undefined): ModelCallRecorder | undefined {
    if (!step) return undefined;
    return (call) => {
        if (!step.modelCalls) step.modelCalls = [];
        step.modelCalls.push(call);
    };
}

const TERMINAL: RunStatus[] = ["completed", "cancelled", "discarded", "failed"];

export class RunLog {
    private readonly record;
    private readonly path: string;
    private warned = false;
    private saving: Promise<void> = Promise.resolve();

    constructor(private readonly vault: Vault, folder: string, metadata: {
        pluginVersion: string;
        pipelinePath: string;
        audioPath: string;
    }) {
        const startedAt = new Date();
        const runId = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
        // `note` is first on purpose: it is the most important metadata for reviewing a run.
        this.record = {
            note: "",
            schemaVersion: 1,
            runId,
            status: "running" as RunStatus,
            startedAt: startedAt.toISOString(),
            updatedAt: startedAt.toISOString(),
            pluginVersion: metadata.pluginVersion,
            pipelinePath: metadata.pipelinePath,
            audioPath: metadata.audioPath,
            audioGapChanges: undefined as AudioGapChanges | undefined,
            journalWrite: "pending" as "pending" | "completed" | "failed",
            errorType: undefined as string | undefined,
            events: [{ status: "running" as RunStatus, at: startedAt.toISOString() }],
            pipeline: undefined as unknown,
            /** Set only when the pipeline definition changed between pause and resume. */
            pipelineAtResume: undefined as unknown,
            steps: [] as StepLog[],
        };
        const stamp = startedAt.toISOString().replace(/:/g, "-");
        this.path = normalizePath(folder) + "/" + stamp + " Journal transcription " + runId + ".json";
    }

    get filePath(): string { return this.path; }
    get runId(): string { return this.record.runId; }
    get status(): RunStatus { return this.record.status; }
    get note(): string { return this.record.note; }

    setNote(value: string): Promise<void> {
        this.record.note = value.trim();
        return this.save();
    }

    async setPipeline(definition: unknown): Promise<void> {
        this.record.pipeline = definition;
        await this.save();
    }

    /** Record the pipeline definition used after resuming, if it differs from the original. */
    recordResumedPipeline(definition: unknown): void {
        if (JSON.stringify(definition) !== JSON.stringify(this.record.pipeline)) {
            this.record.pipelineAtResume = definition;
        }
    }

    recordAudioGapChanges(changes: AudioGapChanges): void {
        this.record.audioGapChanges = changes;
    }

    beginStep(name: string, type: string): StepLog {
        const step: StepLog = { name, type, status: "running", durationMs: 0 };
        this.record.steps.push(step);
        return step;
    }

    getPausedStep(): StepLog | undefined {
        return this.record.steps.find(step => step.status === "paused");
    }

    async setStatus(status: RunStatus, error?: unknown): Promise<void> {
        this.record.status = status;
        this.record.errorType = error === undefined ? undefined : errorType(error);
        this.record.events.push({ status, at: new Date().toISOString() });
        if (TERMINAL.includes(status) && status !== "completed") {
            // A paused review that is discarded, or a step interrupted by a failure, did not finish.
            for (const step of this.record.steps) {
                if (step.status === "paused" || step.status === "running") step.status = "cancelled";
            }
        }
        await this.save();
    }

    async writeJournal(write: () => Promise<void>): Promise<void> {
        try {
            await write();
            this.record.journalWrite = "completed";
        } catch (error) {
            this.record.journalWrite = "failed";
            throw error;
        }
    }

    /** Serialized: saves never overlap, so an older snapshot cannot overwrite a newer one. */
    save(): Promise<void> {
        const next = this.saving.then(() => this.write());
        this.saving = next;
        return next;
    }

    private async write(): Promise<void> {
        try {
            const adapter = this.vault.adapter;
            const folder = this.path.slice(0, this.path.lastIndexOf("/"));
            if (!folder || folder.split("/").some(part => !part || part === "." || part === ".." || part.includes(":"))) {
                throw new Error("Run log folder must be inside the vault");
            }
            let current = "";
            for (const part of folder.split("/")) {
                current = current ? current + "/" + part : part;
                if (!await adapter.exists(current)) {
                    try { await adapter.mkdir(current); }
                    catch (error) {
                        if ((await adapter.stat(current))?.type !== "folder") throw error;
                    }
                }
            }
            this.record.updatedAt = new Date().toISOString();
            await adapter.write(this.path, JSON.stringify(this.record, null, 2) + "\n");
        } catch {
            if (!this.warned) {
                new Notice("Could not save the transcription run log. Check the Run log folder setting.");
                this.warned = true;
            }
        }
    }
}

/**
 * Safe, fixed error class for persisted logs. Error messages are never persisted: vendor and
 * transport errors can echo request data, headers or credentials.
 */
export function errorType(error: unknown): string {
    if (error instanceof TypeError) return "TypeError";
    if (error instanceof SyntaxError) return "SyntaxError";
    if (error instanceof Error && error.name === "AbortError") return "AbortError";
    if (error instanceof Error && error.name === "ZodError") return "ZodError";
    return "Error";
}
