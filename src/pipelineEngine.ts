import he from "he";
import { Vault, App, TFile, Notice } from "obsidian";
import nunjucks from "nunjucks";
import { z } from "zod";
import {
    AutoWikilinkEngine, UserCancelledError, UserSuspendedError, SuspendedPipelineState, type AudioNotice, type BatchReviewLabel,
} from "./engines/autoWikilinkEngine";
import { AudioTranscriptionEngine, CheckUnavailable, DIARIZATION_MODEL, VERIFIER } from "./engines/audioTranscriptionEngine";
import { attributeSpeakers, hasSpeakerTurns, markSpeakerTurns, preservesSpeakerWording, renderSpeakerTurns,
    type SpeakerAssignments, type SpeakerAuditReport, type SpeakerSample, type SpeakerTranscript,
} from "./engines/speakerAttribution";
import { SEMANTIC_MODEL, triageSmallDifferences } from "./engines/semanticTriage";
import {
    applyAudioDecisions, AudioCheckSummary, AudioDecision, AudioMarkers, audioGapChanges, audioNotice, containsAudioGapTag, markedSeconds, restoreAudioMarkers,
} from "./unclearAudioReview";
import { PipelineStep, PipelineInputSource, PipelineDefinition, BasePipelineStep } from "./pipelineDefinition";
import yaml from "yaml";
import { PromptModal } from "./promptModal";
import { TranscriptionSettings } from "./settings";
import { StatusBar } from "./status";
import { errorType, recorderFor, RunLog, StepLog } from "./runLog";
import { getFilesFromGlob } from "./vaultGlob";
import { UtilsEngine } from "./engines/utilsEngine";
import { SerialQueue } from "./serialQueue";

type ReviewReady = () => Promise<void>;

export type AssignSpeakers = (samples: SpeakerSample[], recording: TFile, signal?: AbortSignal) => Promise<SpeakerAssignments>;

/** Per-run unclear-audio state: marker placeholders and summary lines, carried across an entity pause. */
interface RunAudio {
    markers: AudioMarkers;
    notes: string[];
    /** The entity review already showed the notes, so no notice is needed. */
    noticeShown: boolean;
    speakerMode?: boolean;
    speakerFile?: TFile;
    speakers?: SpeakerTranscript;
}

const SKIP_REASONS: Record<CheckUnavailable, string> = {
    second_pass_failed: "the second transcription failed",
    second_pass_empty: "the second transcription was empty",
    no_timing: "no timestamps",
    check_failed: "the comparison failed",
};

export class PipelineEngine {
    private readonly reviews = new SerialQueue();
    private readonly audioTranscriptionEngine: AudioTranscriptionEngine;
    private readonly autoWikilinkEngine: AutoWikilinkEngine;
    private readonly utilsEngine: UtilsEngine;

    constructor(
        private readonly settings: TranscriptionSettings,
        private readonly vault: Vault,
        private readonly statusBar: StatusBar | null,
        private readonly app: App,
    ) {
        this.audioTranscriptionEngine = new AudioTranscriptionEngine(settings, vault, statusBar, app);
        this.autoWikilinkEngine = new AutoWikilinkEngine(settings, vault, statusBar, app, this.reviews);
        this.utilsEngine = new UtilsEngine(settings, vault, app);
    }

    getPipelineFiles(): TFile[] {
        const folder = this.app.vault.getFolderByPath(this.settings.pipelineDefinitionsFolder);
        if (!folder) return [];
        return folder.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md");
    }

    private estimatePreparationMs(step: PipelineStep, inputFile: TFile, speakerMode: boolean): number {
        // Rounded from journal run timings. For M4A, size tracks speech duration at roughly 4 kB/s.
        const bytesPerSecond = inputFile.extension.toLowerCase() === "wav" ? 32_000 : 4_100;
        const seconds = Math.min(3600, inputFile.stat.size / bytesPerSecond || 205);
        switch (step.type) {
            case "audio_transcription": return speakerMode ? 12_000 + seconds * 365 : 4_000 + seconds * 52;
            case "llm": return 5_000 + seconds * 40;
            case "add_headers": return 2_000 + seconds * 12;
            case "auto_wikilink": return 4_000 + seconds * 11;
            default: return 250;
        }
    }

    async runPipeline(
        activeFile: TFile, inputFile: TFile, pipelineFile: TFile, runLog?: RunLog, signal?: AbortSignal,
        batchReviewLabel?: BatchReviewLabel, onPreparationProgress?: (fraction: number, ready?: boolean) => void,
        assignSpeakers?: AssignSpeakers,
    ): Promise<string> {
        const pipelineDefinition = await this.parsePipelineDefinition(pipelineFile);
        await runLog?.setPipeline(pipelineDefinition);
        if (!pipelineDefinition.steps?.length) {
            throw new Error("Pipeline has no steps.");
        }

        const context = await this.resolveContext(pipelineDefinition.inputs, activeFile);
        context["input_file"] = inputFile.path;
        const results: Record<string, string> = {};
        const audio: RunAudio = { markers: {}, notes: [], noticeShown: false, speakerMode: Boolean(assignSpeakers) };
        let lastSuccessfulStepName: string | undefined = undefined;

        const { steps } = pipelineDefinition;
        const estimates = steps.map(step => this.estimatePreparationMs(step, inputFile, Boolean(assignSpeakers)));
        let reviewReady = false;
        const onReviewReady: ReviewReady = async () => {
            if (reviewReady || signal?.aborted) return;
            reviewReady = true;
            if (!onPreparationProgress) return;
            onPreparationProgress(1);
            // Leave time for the completed bar to paint before presenting the dialog.
            await new Promise<void>(resolve => setTimeout(resolve, 180));
            if (!signal?.aborted) onPreparationProgress(1, true);
        };
        let preparationEnd = 0;
        let elapsedBudget = 0;
        let totalBudget = 0;
        for (const [index, step] of steps.entries()) {
            if (index === preparationEnd) {
                const nextReview = steps.findIndex(({ type }, pos) =>
                    pos >= index && (type === "auto_wikilink" || type === "human"),
                );
                preparationEnd = nextReview < 0 ? steps.length : nextReview + 1;
                totalBudget = estimates.slice(0, preparationEnd).reduce((sum, estimate) => sum + estimate, 0);
            }
            const stepBudget = estimates[index];
            const started = performance.now();
            const tick = () => {
                if (reviewReady || signal?.aborted) return;
                const elapsed = performance.now() - started;
                const estimated = stepBudget * (1 - Math.exp(-2.3 * elapsed / stepBudget));
                onPreparationProgress?.(Math.min(0.98, (elapsedBudget + estimated) / totalBudget));
            };
            const timer = onPreparationProgress && !reviewReady ? setInterval(tick, 350) : undefined;
            tick();
            const scopedContext = { ...context, ...results };
            let result: string | undefined;
            try {
                result = await this.executeStepAndTag(step, scopedContext, audio, runLog, signal, batchReviewLabel, onReviewReady);
            } finally {
                if (timer !== undefined) clearInterval(timer);
            }
            elapsedBudget += stepBudget;
            if (result !== undefined) {
                results[step.name] = result;
                lastSuccessfulStepName = step.name;
            }
        }

        if (!lastSuccessfulStepName) {
            throw new Error("No steps in the pipeline produced a result.");
        }

        return this.finishRun(results[lastSuccessfulStepName], audio, runLog, signal, assignSpeakers, onReviewReady);
    }

    /**
     * Final text gets real gap markers back; one a later step lost is appended at the end, not
     * guessed into place. The unclear-audio summary becomes a notice only if no review showed it.
     */
    private async finishRun(
        text: string, audio: RunAudio, runLog?: RunLog, signal?: AbortSignal,
        assignSpeakers?: AssignSpeakers, onReviewReady?: ReviewReady,
    ): Promise<string> {
        const speakers = audio.speakers;
        if (speakers) {
            if (!hasSpeakerTurns(text, speakers)) text = speakers.latest;
            let assignments: SpeakerAssignments = new Map();
            const recording = audio.speakerFile;
            if (recording && assignSpeakers && speakers.samples.length) {
                await onReviewReady?.();
                assignments = await this.reviews.run(async () => {
                    if (signal?.aborted) throw new UserCancelledError();
                    return assignSpeakers(speakers.samples, recording, signal);
                });
            }
            text = renderSpeakerTurns(text, speakers, assignments);
        }
        if (audio.notes.length && !audio.noticeShown) this.notify(audio.notes.join("\n"), 15 * 1000);
        if (!Object.keys(audio.markers).length) return text;
        const changes = runLog && audioGapChanges(Object.keys(audio.markers), text, audio.markers);
        if (changes) runLog.recordAudioGapChanges(changes);
        const restored = restoreAudioMarkers(text, audio.markers);
        if (restored.missing) {
            this.notify(
                `A later pipeline step lost the position of ${restored.missing} unclear-audio marker${restored.missing === 1 ? "" : "s"}. ` +
                "They were added at the end of the entry.",
            );
        }
        return restored.text;
    }

    /** Non-blocking message. A method so tests can observe it. */
    private notify(message: string, timeout = 10 * 1000): void {
        new Notice(message, timeout);
    }

    /** The summary for the next review, if there is anything to say. */
    private noticeFor(audio: RunAudio): AudioNotice | undefined {
        return audio.notes.length ? { text: audio.notes.join("\n"), shown: false } : undefined;
    }

    async resumeFromSuspended(state: SuspendedPipelineState, signal?: AbortSignal, assignSpeakers?: AssignSpeakers): Promise<string> {
        const runLog = state.runLog;
        const loggedStep = runLog?.getPausedStep();
        const audioPath = state.audioFilePath ?? state.scopedContext["input_file"];
        const audio: RunAudio = {
            markers: { ...state.audioMarkers }, notes: [...(state.audioNotes ?? [])], noticeShown: false,
            speakers: state.speakerTranscript,
            speakerFile: state.speakerTranscript && audioPath ? this.app.vault.getFileByPath(audioPath) ?? undefined : undefined,
        };
        const notice = this.noticeFor(audio);
        const linkedText = await this.recordStep(runLog, loggedStep, async () => {
            const output = await this.autoWikilinkEngine.resumeAutoWikilink(state, loggedStep, signal, notice);
            this.logAudioGapChanges(loggedStep, "audioGapLinking", [state.taggedText], output, audio);
            return output;
        });
        if (notice?.shown) audio.noticeShown = true;
        if (audio.speakers && hasSpeakerTurns(linkedText, audio.speakers)) audio.speakers.latest = linkedText;

        // Re-parse pipeline to get steps after auto_wikilink
        const pipelineFile = this.app.vault.getFileByPath(state.pipelineFilePath);
        if (!pipelineFile) throw new Error(`Pipeline file not found: ${state.pipelineFilePath}`);
        const pipelineDefinition = await this.parsePipelineDefinition(pipelineFile);
        runLog?.recordResumedPipeline(pipelineDefinition);

        const autoWikilinkIdx = pipelineDefinition.steps.findIndex(
            (s) => s.name === state.autoWikilinkStepName,
        );
        if (autoWikilinkIdx === -1) {
            // Without this guard, slice(0) would rerun the whole pipeline, including transcription.
            throw new Error(`Step "${state.autoWikilinkStepName}" is no longer in ${state.pipelineFilePath}; cannot resume.`);
        }
        const remainingSteps = pipelineDefinition.steps.slice(autoWikilinkIdx + 1);

        let updatedContext = { ...state.scopedContext, [state.autoWikilinkStepName]: linkedText };
        let lastResult = linkedText;

        for (const step of remainingSteps) {
            const result = await this.executeStepAndTag(step, updatedContext, audio, runLog, signal, state.batchReviewLabel);
            if (result !== undefined) {
                updatedContext = { ...updatedContext, [step.name]: result };
                lastResult = result;
            }
        }

        return this.finishRun(lastResult, audio, runLog, signal, assignSpeakers);
    }

    private async resolveContext(
        additionalInputs: PipelineInputSource[] | undefined,
        activeFile: TFile,
    ): Promise<Record<string, string>> {
        const context: Record<string, string> = {};
        if (!additionalInputs) return context;

        for (const input of additionalInputs) {
            if (input.type === "file_content") {
                const file = this.app.vault.getFileByPath(input.file);
                if (!file) throw new Error(`File not found at path: ${input.file}`);
                context[input.name] = await this.vault.read(file);
            } else if (input.type === "file_list") {
                const folder = this.app.vault.getFolderByPath(input.folder);
                if (!folder) throw new Error(`Folder not found at path: ${input.folder}`);

                context[input.name] = folder.children
                    .filter((f): f is TFile => f instanceof TFile)
                    .map((f) => {
                        const frontmatter = this.app.metadataCache.getFileCache(f)?.frontmatter;
                        const included: Record<string, string> = {};

                        if (frontmatter && Array.isArray(input.frontmatterProperties)) {
                            for (const key of input.frontmatterProperties) {
                                if (frontmatter[key] !== undefined) {
                                    included[key] = frontmatter[key];
                                }
                            }
                        }

                        return JSON.stringify({
                            name: f.basename,
                            linkText: this.app.metadataCache.fileToLinktext(f, activeFile.path, true),
                            ...included,
                        });
                    })
                    .toString();
            }
        }

        return context;
    }

    private async executeStepAndTag(
        step: PipelineStep, context: Record<string, string>, audio: RunAudio, runLog?: RunLog,
        signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel, onReviewReady?: ReviewReady,
    ): Promise<string | undefined> {
        const loggedStep = runLog?.beginStep(step.name, step.type);
        try {
            const result = await this.recordStep(runLog, loggedStep, () => this.executeStep(step, context, audio, runLog, loggedStep, signal, batchReviewLabel, onReviewReady));
            if (result !== undefined && audio.speakers && hasSpeakerTurns(result, audio.speakers)) audio.speakers.latest = result;
            return result;
        } catch (error) {
            if (error instanceof UserSuspendedError) {
                error.scopedContext = context;
                error.stepName = step.name;
                error.speakerTranscript = audio.speakers;
                if (Object.keys(audio.markers).length) error.audioMarkers = audio.markers;
                if (audio.notes.length) error.audioNotes = audio.notes;
            }
            throw error;
        }
    }

    private async recordStep<T extends string | undefined>(
        runLog: RunLog | undefined, loggedStep: StepLog | undefined, execute: () => Promise<T>,
    ): Promise<T> {
        if (!runLog || !loggedStep) return execute();
        loggedStep.status = "running";
        await runLog.save();
        const started = performance.now();
        try {
            const output = await execute();
            loggedStep.output = output;
            loggedStep.status = output === undefined ? "skipped" : "completed";
            return output;
        } catch (error) {
            if (error instanceof UserSuspendedError) loggedStep.status = "paused";
            else if (error instanceof UserCancelledError) loggedStep.status = "cancelled";
            else {
                loggedStep.status = "failed";
                loggedStep.errorType = errorType(error);
            }
            throw error;
        } finally {
            loggedStep.durationMs += Math.round(performance.now() - started);
            await runLog.save();
        }
    }

    private logAudioGapChanges(
        step: StepLog | undefined, key: string, input: readonly string[], output: string, audio: RunAudio,
    ): void {
        if (!step) return;
        const changes = audioGapChanges(input, output, audio.markers);
        if (changes) step.details = { ...step.details, [key]: changes };
    }

    private async executeStep(
        step: PipelineStep, context: Record<string, string>, audio: RunAudio, runLog?: RunLog,
        loggedStep?: StepLog, signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel, onReviewReady?: ReviewReady,
    ): Promise<string | undefined> {
        if (signal?.aborted) throw new UserCancelledError();
        // TODO: Debug the "if" condition - seems to not work properly
        if (step.if) {
            const conditionResult = this.renderTemplatedString(step.if, context);
            if (loggedStep) loggedStep.details = { ...loggedStep.details, condition: step.if, conditionResult };
            if (conditionResult !== "true") {
                if (loggedStep) loggedStep.input = { condition: step.if, context };
                return undefined;
            }
        }

        switch (step.type) {
            case "audio_transcription": {
                const renderedFilePath = this.renderTemplatedString(step.file, context);
                const audioFile = this.utilsEngine.getFileOrThrow(renderedFilePath);
                const review = step.unclear_audio_review;
                const semanticSetting = step.unclear_audio_semantic_check;
                for (const [key, value] of [["unclear_audio_review", review], ["unclear_audio_semantic_check", semanticSetting]] as const) {
                    if (value !== undefined && typeof value !== "boolean") {
                        throw new Error(`Step "${step.name}": ${key} must be true or false.`);
                    }
                }
                if (semanticSetting && !review) {
                    throw new Error(`Step "${step.name}": unclear_audio_semantic_check needs unclear_audio_review: true.`);
                }
                // On by default with the check: with no human in the loop, it is what stops a time
                // written two ways or a filler phrase from replacing correctly heard words.
                const semantic = semanticSetting !== false;
                // The recording itself is referenced by vault path, not copied into the log.
                const labelSpeakers = audio.speakerMode && !audio.speakerFile;
                if (!review && !labelSpeakers) {
                    if (loggedStep) loggedStep.input = { audioPath: audioFile.path, model: "whisper-1" };
                    return this.audioTranscriptionEngine.transcribe(audioFile);
                }
                if (loggedStep) {
                    loggedStep.input = {
                        audioPath: audioFile.path, model: "whisper-1",
                        ...(review ? { verifierModel: VERIFIER.model, verifierTemperature: VERIFIER.temperature } : {}),
                        ...(review && semantic ? { semanticModel: SEMANTIC_MODEL } : {}),
                        ...(labelSpeakers ? { diarizationModel: DIARIZATION_MODEL } : {}),
                    };
                }
                return this.transcribeChecked(audioFile, audio, semantic, loggedStep, signal, Boolean(review), Boolean(labelSpeakers));
            }

            case "llm": {
                const messages = step.prompt.map((p) => ({
                    role: p.role,
                    content: he.decode(nunjucks.renderString(p.content, context)),
                }));

                const input = messages.map(({ content }) => content);
                const speakers = audio.speakers;
                const speakerInput = speakers && input.find(part => hasSpeakerTurns(part, speakers));
                if (speakerInput) messages.unshift({ role: "system", content: "Keep each <speaker-turn ... /> marker exactly, in order, immediately before the words it labels. Preserve the spoken words and their order within each turn. Fix punctuation and paragraphs; only remove obvious um, uh, erm, or hmm fillers." });
                if (Object.keys(audio.markers).length && input.some(containsAudioGapTag)) {
                    messages.unshift({
                        role: "system",
                        content: "Copy every <audio-gap ... /> tag exactly as written. Keep each tag in the same place relative to the surrounding text.",
                    });
                }

                const payload = {
                    model: step.model.name,
                    temperature: step.model.temperature,
                    messages,
                    max_completion_tokens: 16384,
                };

                if (loggedStep) loggedStep.input = payload;
                const response = await fetch("https://api.openai.com/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${this.settings.openaiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(payload),
                });

                const json = await response.json();
                let output = json.choices[0].message.content.trim();
                if (speakers && speakerInput && (!hasSpeakerTurns(output, speakers) || !preservesSpeakerWording(speakerInput, output))) {
                    output = speakerInput;
                }
                this.logAudioGapChanges(loggedStep, "audioGapChanges", input, output, audio);
                return output;
            }

            case "human": {
                const renderedPrompt = he.decode(nunjucks.renderString(step.prompt, context));
                if (loggedStep) loggedStep.input = { prompt: renderedPrompt };
                await onReviewReady?.();
                return this.reviews.run(() => this.waitForUserResponse(renderedPrompt, signal));
            }

            case "templating": {
                // Template plus the full context it was rendered with, so the output can be reproduced.
                if (loggedStep) loggedStep.input = { template: step.template, context };
                return he.decode(nunjucks.renderString(step.template, context));
            }

            case "auto_wikilink": {
                if (!step.entity_types) {
                    throw new Error("auto_wikilink step is missing required field 'entity_types'.");
                }
                const entityTypes = step.entity_types.map((et) => {
                    if (et.match_strategy !== "phonetic" && et.match_strategy !== "semantic") {
                        throw new Error(
                            `Invalid match_strategy '${et.match_strategy}' for entity type '${et.type}'. Must be 'phonetic' or 'semantic'.`,
                        );
                    }
                    return {
                        type: et.type,
                        description: et.description,
                        matchStrategy: et.match_strategy,
                        files: et.files.flatMap((glob) => getFilesFromGlob(this.vault, glob, ["md"])),
                    };
                });
                if (step.tagging_model !== undefined && (typeof step.tagging_model !== "string" || !step.tagging_model.trim())) {
                    throw new Error("auto_wikilink 'tagging_model' must be a non-empty model name when set.");
                }
                const taggingModel = step.tagging_model?.trim();
                const input = he.decode(nunjucks.renderString(step.input, context));
                if (loggedStep) {
                    loggedStep.input = {
                        text: input,
                        ...(taggingModel ? { taggingModel } : {}),
                        entityTypes: entityTypes.map(({ files, ...config }) => ({
                            ...config, filePaths: files.map((f) => f.path),
                        })),
                    };
                }
                // The unclear-audio summary rides along with the review the user already does.
                const notice = this.noticeFor(audio);
                try {
                    const output = await this.autoWikilinkEngine.applyAutoWikilink(input, entityTypes, runLog, loggedStep, signal, batchReviewLabel, notice, { taggingModel, onReviewReady });
                    const tagged = loggedStep?.details?.taggedText;
                    if (typeof tagged === "string") this.logAudioGapChanges(loggedStep, "audioGapLinking", [tagged], output, audio);
                    return output;
                } finally {
                    const tagged = loggedStep?.details?.taggedText;
                    if (typeof tagged === "string") this.logAudioGapChanges(loggedStep, "audioGapTagging", [input], tagged, audio);
                    if (notice?.shown) audio.noticeShown = true;
                }
            }

            case "add_headers": {
                const text = this.renderTemplatedString(step.input, context);
                const systemPrompt = this.renderTemplatedString(step.system_prompt, context);

                const schema = z.object({
                    headers: z.array(
                        z.object({
                            level: z.number().int(),
                            title: z.string(),
                            before_paragraph: z.number().int().nonnegative(),
                        }),
                    ),
                });

                // Pre-number each paragraph so the model can read indices directly
                // rather than counting blank lines itself (which it does unreliably).
                const paragraphs = text.replace(/\r\n/g, "\n").split(/\n\n/);
                const numberedText = paragraphs.map((p, i) => `[${i}] ${p}`).join("\n\n");

                const fullSystemPrompt =
                    systemPrompt.trimEnd() +
                    "\n\nEach paragraph in the text is prefixed with its index in brackets, e.g. [0], [1]. Use these indices for before_paragraph.";

                const headerInput = {
                    systemPrompt: fullSystemPrompt,
                    userPrompt: numberedText,
                    model: step.model.name,
                    temperature: step.model.temperature,
                };
                if (loggedStep) loggedStep.input = { text, ...headerInput };
                const result = await this.utilsEngine.callOpenAIStructured({
                    ...headerInput,
                    schemaName: "add_headers",
                    schema,
                    record: recorderFor(loggedStep),
                    purpose: "add_headers",
                });

                if (loggedStep) loggedStep.details = { ...loggedStep.details, headers: result.headers };
                return this.insertHeaders(paragraphs, result.headers);
            }

            default:
                throw new Error(`Unknown step type: ${(step as BasePipelineStep).type}`);
        }
    }

    /**
     * Opt-in unclear-audio check on raw model output, before any cleanup, with no review of its own.
     * Disagreements the wording check resolves keep Whisper's text. Every other flag becomes a
     * `(inaudible …)` marker, so no guessed words reach later steps or the journal. Text between
     * flags is never touched. A one-line summary goes to the next review, or a notice at the end.
     */
    private async transcribeChecked(
        audioFile: TFile, audio: RunAudio, semantic: boolean, loggedStep?: StepLog, signal?: AbortSignal,
        check = true, speakerMode = false,
    ): Promise<string> {
        const result = speakerMode
            ? await this.audioTranscriptionEngine.transcribeWithSpeakers(audioFile, check, signal)
            : await this.audioTranscriptionEngine.transcribeWithCheck(audioFile, signal);
        const timing = result.speakerTiming;
        const logSpeakerAudit = (report: SpeakerAuditReport) => {
            if (loggedStep) loggedStep.details = { ...loggedStep.details, speakerAudit: report };
        };
        const turns = timing
            ? await attributeSpeakers(result.text, timing.words, timing.segments, this.settings.openaiKey, signal, loggedStep ? logSpeakerAudit : undefined)
            : [];
        if (speakerMode && !timing) logSpeakerAudit({ status: "timing_unavailable" });
        if (signal?.aborted) throw new UserCancelledError();
        if (speakerMode) audio.speakerFile = audioFile;
        const withSpeakers = (text: string) => {
            if (!speakerMode) return text;
            audio.speakers = markSpeakerTurns(text, turns);
            if (!audio.speakers && text) audio.notes.push("Speaker labels unavailable for " + audioFile.name + ".");
            return audio.speakers?.latest ?? text;
        };
        // Counts, times and statuses only: no transcript text, no second-pass text, no prompts.
        const log = (details: Record<string, unknown>) => {
            if (!loggedStep) return;
            const previous = (loggedStep.details?.unclearAudio ?? {}) as Record<string, unknown>;
            loggedStep.details = { ...loggedStep.details, unclearAudio: { ...previous, ...details } };
        };
        const base = { recording: audioFile.name, duration: 0, passages: 0, seconds: 0, uncheckedSeconds: 0 };
        const note = (summary: AudioCheckSummary) => {
            const line = audioNotice(summary);
            if (line) audio.notes.push(line);
        };
        if (!result.check) {
            if (result.unavailable) note({ ...base, skipped: SKIP_REASONS[result.unavailable] });
            log({ status: result.unavailable ?? "empty_transcript" });
            return withSpeakers(result.text);
        }

        const { incompleteFrom, duration } = result.check;
        let spans = result.check.spans;
        const unchecked = [...result.check.unchecked];
        const flagged = spans.length;
        let wordingCheckFailed = false;
        if (semantic && spans.length) {
            const triage = await triageSmallDifferences(result.text, result.check.alternateText, spans, this.settings.openaiKey, signal);
            log({ semanticCheck: triage.log });
            spans = triage.spans;
            // No verdict is no evidence: those short flags keep Whisper's text and count as unchecked.
            unchecked.push(...triage.unanswered);
            wordingCheckFailed = triage.log.status !== "ok" && triage.log.status !== "not_needed";
        }

        let text = result.text;
        if (spans.length) {
            try {
                text = applyAudioDecisions(
                    result.text, spans, spans.map((): AudioDecision => ({ action: "inaudible" })), audio.markers, undefined,
                    (start, end, length) => {
                        for (const turn of turns) {
                            if (turn.offset <= start) continue;
                            turn.offset = turn.offset >= end ? turn.offset + length - (end - start) : start + length;
                        }
                    },
                );
            } catch (error) {
                // Never cost the transcript: keep it whole, and say it was not checked.
                console.error("Unclear-audio markers could not be placed:", error);
                note({ ...base, skipped: "the markers could not be placed" });
                log({ status: "check_failed" });
                return withSpeakers(result.text);
            }
        }
        const summary: AudioCheckSummary = {
            ...base, duration, passages: spans.length, seconds: markedSeconds(spans),
            uncheckedSeconds: unchecked.length ? markedSeconds(unchecked) : 0, incompleteFrom, wordingCheckFailed,
        };
        note(summary);
        log({
            status: spans.length ? "marked" : "no_disagreement",
            agreement: Math.round(result.check.agreement * 100) / 100,
            durationSeconds: Math.round(duration),
            flagged,
            marked: spans.length,
            markedSeconds: summary.seconds,
            markedRanges: spans.map(({ startTime, endTime }) => ({ startSeconds: startTime, endSeconds: endTime })),
            unchecked: unchecked.length,
            uncheckedSeconds: summary.uncheckedSeconds,
            ...(incompleteFrom !== undefined ? { incompleteFrom: Math.round(incompleteFrom) } : {}),
        });
        return withSpeakers(text);
    }

    private insertHeaders(
        paragraphs: string[],
        headers: { level: number; title: string; before_paragraph: number }[],
    ): string {
        paragraphs = [...paragraphs];

        // Insert in reverse paragraph order so earlier insertions don't shift later indices.
        // Break ties by level ascending so ### always precedes #### at the same position.
        const sorted = [...headers].sort(
            (a, b) => b.before_paragraph - a.before_paragraph || a.level - b.level,
        );
        for (const header of sorted) {
            const idx = Math.max(0, Math.min(header.before_paragraph, paragraphs.length));
            paragraphs.splice(idx, 0, "#".repeat(header.level) + " " + header.title);
        }

        return paragraphs.join("\n\n");
    }

    private renderTemplatedString(templatedString: string, context: object) {
        return he.decode(nunjucks.renderString(templatedString, context));
    }

    private async parsePipelineDefinition(file: TFile): Promise<PipelineDefinition> {
        try {
            const content = await this.app.vault.read(file);
            return this.parsePromptChainSpecFile(content);
        } catch (error) {
            console.error("Error while reading or parsing the prompt chain file:", error);
            throw new Error("Failed to parse prompt chain settings");
        }
    }

    private async waitForUserResponse(prompt: string, signal?: AbortSignal): Promise<string> {
        if (signal?.aborted) throw new UserCancelledError();
        new Notice(prompt);
        const response = await new Promise<string | null>((resolve) => {
            new PromptModal(this.app, prompt, resolve).open();
        });
        if (response === null || signal?.aborted) throw new UserCancelledError();
        return response;
    }

    private parsePromptChainSpecFile(fullText: string): PipelineDefinition {
        // Strip frontmatter
        const withoutFrontmatter = fullText.replace(/^---[\s\S]*?---/, "").trim();
        // Extract content inside ```yaml code block
        const match = withoutFrontmatter.match(/```yaml([\s\S]*?)```/);
        if (!match) {
            throw new Error("YAML code block not found");
        }

        const yamlContent = match[1].trim().replace(/\t/g, "    ");
        const parsed = yaml.parse(yamlContent);
        return parsed;
    }
}
