import he from "he";
import { Vault, App, TFile, Notice } from "obsidian";
import nunjucks from "nunjucks";
import { z } from "zod";
import { AutoWikilinkEngine, UserCancelledError, UserSuspendedError, SuspendedPipelineState, type BatchReviewLabel } from "./engines/autoWikilinkEngine";
import { AudioTranscriptionEngine } from "./engines/audioTranscriptionEngine";
import { PipelineStep, PipelineInputSource, PipelineDefinition, BasePipelineStep } from "./pipelineDefinition";
import yaml from "yaml";
import { PromptModal } from "./promptModal";
import { TranscriptionSettings } from "./settings";
import { StatusBar } from "./status";
import { errorType, recorderFor, RunLog, StepLog } from "./runLog";
import { getFilesFromGlob } from "./vaultGlob";
import { UtilsEngine } from "./engines/utilsEngine";
import { SerialQueue } from "./serialQueue";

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

    async runPipeline(activeFile: TFile, inputFile: TFile, pipelineFile: TFile, runLog?: RunLog, signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel): Promise<string> {
        const pipelineDefinition = await this.parsePipelineDefinition(pipelineFile);
        await runLog?.setPipeline(pipelineDefinition);
        if (!pipelineDefinition.steps?.length) {
            throw new Error("Pipeline has no steps.");
        }

        const context = await this.resolveContext(pipelineDefinition.inputs, activeFile);
        context["input_file"] = inputFile.path;
        const results: Record<string, string> = {};
        let lastSuccessfulStepName: string | undefined = undefined;

        for (const step of pipelineDefinition.steps) {
            const scopedContext = { ...context, ...results };
            const result = await this.executeStepAndTag(step, scopedContext, runLog, signal, batchReviewLabel);
            if (result !== undefined) {
                results[step.name] = result;
                lastSuccessfulStepName = step.name;
            }
        }

        if (!lastSuccessfulStepName) {
            throw new Error("No steps in the pipeline produced a result.");
        }

        return results[lastSuccessfulStepName];
    }

    async resumeFromSuspended(state: SuspendedPipelineState, signal?: AbortSignal): Promise<string> {
        const runLog = state.runLog;
        const loggedStep = runLog?.getPausedStep();
        const linkedText = await this.recordStep(runLog, loggedStep, () =>
            this.autoWikilinkEngine.resumeAutoWikilink(state, loggedStep, signal),
        );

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
            const result = await this.executeStepAndTag(step, updatedContext, runLog, signal, state.batchReviewLabel);
            if (result !== undefined) {
                updatedContext = { ...updatedContext, [step.name]: result };
                lastResult = result;
            }
        }

        return lastResult;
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

    private async executeStepAndTag(step: PipelineStep, context: Record<string, string>, runLog?: RunLog, signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel): Promise<string | undefined> {
        const loggedStep = runLog?.beginStep(step.name, step.type);
        try {
            return await this.recordStep(runLog, loggedStep, () => this.executeStep(step, context, runLog, loggedStep, signal, batchReviewLabel));
        } catch (error) {
            if (error instanceof UserSuspendedError) {
                error.scopedContext = context;
                error.stepName = step.name;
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

    private async executeStep(step: PipelineStep, context: Record<string, string>, runLog?: RunLog, loggedStep?: StepLog, signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel): Promise<string | undefined> {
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
                // The recording itself is referenced by vault path, not copied into the log.
                if (loggedStep) loggedStep.input = { audioPath: audioFile.path, model: "whisper-1" };
                return this.audioTranscriptionEngine.transcribe(audioFile);
            }

            case "llm": {
                const messages = step.prompt.map((p) => ({
                    role: p.role,
                    content: he.decode(nunjucks.renderString(p.content, context)),
                }));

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
                return json.choices[0].message.content.trim();
            }

            case "human": {
                const renderedPrompt = he.decode(nunjucks.renderString(step.prompt, context));
                if (loggedStep) loggedStep.input = { prompt: renderedPrompt };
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
                const input = he.decode(nunjucks.renderString(step.input, context));
                if (loggedStep) {
                    loggedStep.input = {
                        text: input,
                        entityTypes: entityTypes.map(({ files, ...config }) => ({
                            ...config, filePaths: files.map((f) => f.path),
                        })),
                    };
                }
                return await this.autoWikilinkEngine.applyAutoWikilink(input, entityTypes, runLog, loggedStep, signal, batchReviewLabel);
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
