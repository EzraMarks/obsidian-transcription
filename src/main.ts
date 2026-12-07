import { ChildProcess } from "child_process";
import {
    Editor,
    MarkdownView,
    Modal,
    Plugin,
    TFile,
    Notice,
    Platform,
    App,
    Menu,
} from "obsidian";
import { StatusBar } from "./status";
import { TranscriptionSettings, DEFAULT_SETTINGS, TranscriptionSettingTab } from "./settings";
import { PipelineEngine, type AssignSpeakers } from "./pipelineEngine";
import { SpeakerAssignmentModal } from "./speakerAssignmentModal";
import { UserCancelledError, UserSuspendedError, SuspendedPipelineState, type BatchReviewLabel } from "./engines/autoWikilinkEngine";
import { TranscriptionModal } from "./transcriptionModal";
// Type-only: the runtime module needs Node's `http`, which does not exist on mobile.
// It is loaded on demand in onload() only on desktop with testMode enabled.
import type { TestServer } from "./testServer";
import { RunLog } from "./runLog";
import { SerialQueue } from "./serialQueue";
import { findReferenceEnd, resolvedNoteReferences } from "./noteReferences";

export default class Transcription extends Plugin {
    settings: TranscriptionSettings;
    statusBar: StatusBar;

    public static plugin: Plugin;
    public static children: Array<ChildProcess> = [];
    public pipelineEngine: PipelineEngine;

    private ongoingTranscriptionTasks: Array<{
        task: Promise<void>;
        abortController: AbortController;
        preparationProgress?: number;
        preparationReady?: boolean;
    }> = [];
    private readonly journalWrites = new SerialQueue();
    private transcriptionActivityTotal = 0;
    private transcriptionActivityFailures = 0;
    private transcriptionActivityEl?: HTMLElement;
    private transcriptionActivityNotice?: Notice;
    private suspendedPipelines: SuspendedPipelineState[] = [];
    private testServer: TestServer | null = null;
    public static transcribeFileExtensions: string[] = [
        "mp3",
        "wav",
        "webm",
        "ogg",
        "flac",
        "m4a",
        "aac",
        "amr",
        "opus",
        "aiff",
        "m3gp",
        "mp4",
        "m4v",
        "mov",
        "avi",
        "wmv",
        "flv",
        "mpeg",
        "mpg",
        "mkv",
    ];

    public getTranscribeableFiles = async (file: TFile) => {
        // Get all linked files in the markdown file
        const filesLinked = Object.keys(this.app.metadataCache.resolvedLinks[file.path]);

        // Now that we have all the files linked in the markdown file, we need to filter them by the file extensions we want to transcribe
        const filesToTranscribe: TFile[] = [];
        for (const linkedFilePath of filesLinked) {
            const linkedFileExtension = linkedFilePath.split(".").pop();
            if (
                linkedFileExtension === undefined ||
                !Transcription.transcribeFileExtensions.includes(linkedFileExtension.toLowerCase())
            ) {
                if (this.settings.debug)
                    console.log(
                        "Skipping " +
                            linkedFilePath +
                            " because the file extension is not in the list of transcribeable file extensions",
                    );
                continue;
            }

            // We now know that the file extension is in the list of transcribeable file extensions
            const linkedFile = this.app.vault.getAbstractFileByPath(linkedFilePath);

            // Validate that we are dealing with a file and add it to the list of verified files to transcribe
            if (linkedFile instanceof TFile) filesToTranscribe.push(linkedFile);
            else {
                if (this.settings.debug) console.log("Could not find file " + linkedFilePath);
                continue;
            }
        }
        return filesToTranscribe;
    };

    private openTranscriptionModal(
        parentFile: TFile,
        files: TFile[],
        onConfirm: (files: TFile[], pipeline: TFile, speakerFiles: ReadonlySet<string>) => void,
    ): void {
        const pipelineFiles = this.pipelineEngine.getPipelineFiles();
        if (pipelineFiles.length === 0) {
            new Notice("No pipeline definitions found. Set Pipeline Definitions Folder in settings.");
            return;
        }
        new TranscriptionModal(this.app, parentFile, files, pipelineFiles, onConfirm).open();
    }

    private startTranscription(run: (abortController: AbortController) => Promise<void>, needsPreparation = true): void {
        const abortController = new AbortController();
        const task = Promise.resolve()
            .then(() => run(abortController))
            .catch((error) => {
                this.endTranscriptionActivity(abortController, true);
                if (this.settings.debug) console.log(error);
                new Notice(`Transcription failed: ${error}`, 10 * 1000);
            })
            .finally(() => this.endTranscriptionActivity(abortController));
        this.ongoingTranscriptionTasks.push({ task, abortController, preparationReady: !needsPreparation });
        this.transcriptionActivityTotal++;
        this.updateTranscriptionActivity();
    }

    private endTranscriptionActivity(abortController: AbortController | null, failed = false): void {
        const index = this.ongoingTranscriptionTasks.findIndex((entry) => entry.abortController === abortController);
        if (index === -1) return;
        this.ongoingTranscriptionTasks.splice(index, 1);
        if (failed && !abortController?.signal.aborted) this.transcriptionActivityFailures++;
        this.updateTranscriptionActivity();
    }

    private updatePreparationProgress(abortController: AbortController, progress: number, ready = false): void {
        const task = this.ongoingTranscriptionTasks.find((entry) => entry.abortController === abortController);
        if (!task || task.abortController.signal.aborted || task.preparationReady) return;
        if (!ready && (task.preparationProgress ?? -1) >= progress) return;
        task.preparationProgress = progress;
        task.preparationReady = ready;
        this.updateTranscriptionActivity();
    }

    private createTranscriptionActivity(): void {
        if (Platform.isMobileApp) return;

        const activity = this.addStatusBarItem();
        activity.classList.add("transcription-activity");
        activity.setAttribute("role", "status");
        this.transcriptionActivityEl = activity;
        this.updateTranscriptionActivity();
    }

    private updateTranscriptionActivity(): void {
        const active = this.ongoingTranscriptionTasks.filter(({ abortController }) => !abortController.signal.aborted);
        if (active.length === 0) {
            this.transcriptionActivityTotal = 0;
            this.transcriptionActivityFailures = 0;
        }
        const preparing = active.filter(({ preparationReady }) => !preparationReady);
        if (preparing.length === 0) {
            this.transcriptionActivityNotice?.hide();
            this.transcriptionActivityNotice = undefined;
            if (this.transcriptionActivityEl) {
                this.transcriptionActivityEl.replaceChildren();
                this.transcriptionActivityEl.hidden = true;
            }
            return;
        }

        const activity = this.renderTranscriptionActivity(preparing.map(({ preparationProgress }) => preparationProgress));
        if (Platform.isMobileApp) {
            if (this.transcriptionActivityNotice) {
                this.transcriptionActivityNotice.setMessage(activity);
            } else {
                this.transcriptionActivityNotice = new Notice(activity, 0);
            }
        } else if (this.transcriptionActivityEl) {
            this.transcriptionActivityEl.replaceChildren(activity);
            this.transcriptionActivityEl.hidden = false;
        }
    }

    private renderTranscriptionActivity(preparing: (number | undefined)[]): DocumentFragment {
        const total = this.transcriptionActivityTotal;
        const failures = this.transcriptionActivityFailures;
        const ready = preparing.includes(1);
        let message = ready ? "Ready for review" : "Transcribing";
        if (!ready && total > 1) message += ` · ${preparing.length} of ${total} remaining`;
        if (failures > 0) message += ` · ${failures} failed`;

        const label = document.createElement("span");
        label.textContent = message;
        const progress = document.createElement("progress");
        progress.className = "transcription-activity-progress";
        progress.setAttribute("aria-label", "Transcription preparation progress");
        if (total > 1 || preparing[0] !== undefined) {
            progress.max = total;
            progress.value = ready ? total : total - preparing.length + preparing.reduce<number>((sum, value) => sum + (value ?? 0), 0);
        }
        const activity = document.createDocumentFragment();
        activity.append(label, progress);
        return activity;
    }

    private startRecordings(parentFile: TFile, files: TFile[], pipelineFile: TFile, speakerFiles?: ReadonlySet<string>): void {
        const total = files.length;
        let reviewsOpened = 0;
        for (const file of files) {
            let position: number | undefined;
            const batchReviewLabel: BatchReviewLabel | undefined = total > 1 ? () => {
                position ??= ++reviewsOpened;
                return `${position} of ${total}`;
            } : undefined;
            this.startTranscription((controller) =>
                this.transcribeAndWrite(parentFile, file, pipelineFile, controller, batchReviewLabel, speakerFiles?.has(file.path)),
            );
        }
    }

    public async transcribeAndWrite(
        parent_file: TFile, file: TFile, pipelineFile: TFile,
        abortController: AbortController | null, batchReviewLabel?: BatchReviewLabel, speakerMode = false,
    ) {
        const folder = this.settings.runLogFolder;
        const runLog = folder ? new RunLog(this.app.vault, folder, {
            pluginVersion: this.manifest.version, pipelinePath: pipelineFile.path, audioPath: file.path,
        }) : undefined;
        try {
            await runLog?.save();
            if (this.settings.debug) console.log("Transcribing " + file.path);

            const transcription = await this.pipelineEngine.runPipeline(
                parent_file, file, pipelineFile, runLog, abortController?.signal, batchReviewLabel,
                abortController ? (progress, ready) => this.updatePreparationProgress(abortController, progress, ready) : undefined,
                speakerMode ? this.assignSpeakers(parent_file) : undefined,
            );

            if (abortController?.signal?.aborted) {
                await runLog?.setStatus("cancelled");
                new Notice(`Transcription of ${file.name} cancelled!`);
                return;
            }

            await this.finishTranscription(parent_file, file, transcription, runLog, abortController?.signal);
        } catch (error) {
            const cancelled = abortController?.signal.aborted || error instanceof UserCancelledError;
            const paused = error instanceof UserSuspendedError;
            this.endTranscriptionActivity(abortController, !cancelled && !paused);
            if (cancelled) {
                await runLog?.setStatus("cancelled");
                new Notice("Transcription cancelled.");
                return;
            }
            if (paused) {
                await runLog?.setStatus("paused");
                this.suspendedPipelines.push({
                    parentFilePath: parent_file.path,
                    audioFilePath: file.path,
                    batchReviewLabel,
                    pipelineFilePath: pipelineFile.path,
                    autoWikilinkStepName: error.stepName ?? "auto_wikilink",
                    taggedText: error.taggedText,
                    selections: error.selections,
                    fileTypeTags: error.fileTypeTags ?? {},
                    scopedContext: error.scopedContext ?? {},
                    audioMarkers: error.audioMarkers,
                    audioNotes: error.audioNotes,
                    speakerTranscript: error.speakerTranscript,
                    suspendedAt: Date.now(),
                    runLog,
                });
                new Notice("Dialog saved — run Transcribe to resume.");
                return;
            }
            await runLog?.setStatus("failed", error);
            if (this.settings.debug) console.log(error);
            new Notice(`Error transcribing file: ${error}`, 10 * 1000);
        }
    }

    onFileMenu(menu: Menu, file: TFile) {
        const parentFile = this.app.workspace.getActiveFile();

        // Check if the parent file is not null and the file is of a type you want to handle
        if (parentFile instanceof TFile && file instanceof TFile) {
            // Get the file extension
            const fileExtension = file.extension?.toLowerCase();

            // Check if the file extension is in the allowed list
            if (fileExtension && Transcription.transcribeFileExtensions.includes(fileExtension)) {
                // Add a new item to the right-click menu
                menu.addItem((item) => {
                    item.setTitle("Transcribe")
                        .setIcon("headphones")
                        .onClick(async () => {
                            this.openTranscriptionModal(parentFile, [file], (selectedFiles, pipelineFile, speakerFiles) => {
                                this.startRecordings(parentFile, selectedFiles, pipelineFile, speakerFiles);
                            });
                        });
                });
            }
        }
    }

    async onload() {
        await this.loadSettings();

        Transcription.plugin = this;
        console.log("Loading Obsidian Transcription");
        if (this.settings.debug) console.log("Debug mode enabled");

        this.pipelineEngine = new PipelineEngine(this.settings, this.app.vault, this.statusBar, this.app);

        if (!Platform.isMobileApp) {
            this.statusBar = new StatusBar(this.addStatusBarItem());
            this.registerInterval(window.setInterval(() => this.statusBar.display(), 1000));
        }

        this.createTranscriptionActivity();

        // Register the file-menu event
        this.registerEvent(this.app.workspace.on("file-menu", this.onFileMenu.bind(this)));

        this.addCommand({
            id: "obsidian-transcription-transcribe-specific-file-in-view",
            name: "Transcribe",
            editorCallback: async (editor: Editor, view: MarkdownView) => {
                const parentFile = view.file;
                if (parentFile === null) return;

                if (this.suspendedPipelines.length > 0) {
                    new SuspendResumeModal(
                        this.app,
                        this.suspendedPipelines,
                        (state) => this.startTranscription((controller) => this.resumeTranscription(state, controller), false),
                        (state) => {
                            this.suspendedPipelines = this.suspendedPipelines.filter((s) => s !== state);
                            void state.runLog?.setStatus("discarded");
                            new Notice("Pending dialog discarded.");
                        },
                    ).open();
                    return;
                }

                const files = await this.getTranscribeableFiles(parentFile);
                if (files.length === 0) {
                    new Notice("No transcribable files found in view.");
                    return;
                }
                this.openTranscriptionModal(parentFile, files, (selectedFiles, pipelineFile, speakerFiles) => {
                    this.startRecordings(parentFile, selectedFiles, pipelineFile, speakerFiles);
                });
            },
        });

        this.addCommand({
            id: "obsidian-transcription-stop",
            name: "Stop Transcription",
            editorCallback: () => {
                if (this.ongoingTranscriptionTasks.length === 0) {
                    new Notice("No ongoing transcription to stop");
                    return;
                }
                for (const { abortController } of this.ongoingTranscriptionTasks) {
                    abortController.abort();
                }
                this.updateTranscriptionActivity();
            },
        });

        // Kill child processes when the plugin is unloaded
        this.app.workspace.on("quit", () => {
            Transcription.children.forEach((child) => {
                child.kill();
            });
        });

        if (this.settings.testMode && Platform.isDesktopApp) {
            try {
                const { TestServer } = await import("./testServer");
                this.testServer = new TestServer(this.app);
                this.testServer.start();
            } catch (error) {
                console.error("Could not start the transcription test server:", error);
            }
        }

        // This adds a settings tab so the user can configure various aspects of the plugin
        this.addSettingTab(new TranscriptionSettingTab(this.app, this));
    }

    onunload() {
        if (this.settings.debug) console.log("Unloading Obsidian Transcription");
        for (const { abortController } of this.ongoingTranscriptionTasks) {
            abortController.abort();
        }
        this.updateTranscriptionActivity();
        this.testServer?.stop();
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    private async finishTranscription(
        note: TFile, audio: TFile | null, transcription: string, runLog?: RunLog, signal?: AbortSignal,
    ): Promise<void> {
        await this.journalWrites.run(async () => {
            if (signal?.aborted) throw new UserCancelledError();
            const write = () => this.writeTranscription(note, audio, transcription, signal);
            if (!runLog) {
                await write();
                return;
            }
            await runLog.writeJournal(write);
            await runLog.setStatus("completed");
        });
    }

    private async writeTranscription(
        note: TFile, audio: TFile | null, transcription: string, signal?: AbortSignal,
    ): Promise<void> {
        const update = (text: string): string => {
            if (signal?.aborted) throw new UserCancelledError();
            if (!audio) return text + `\n${transcription}`;

            for (const { file, reference } of resolvedNoteReferences(this.app.metadataCache, note)) {
                if (file.path !== audio.path) continue;
                const end = findReferenceEnd(text, reference);
                if (end !== undefined) return text.slice(0, end) + `\n${transcription}` + text.slice(end);
                break;
            }
            throw new Error(`Could not locate the recording link for ${audio.name} in ${note.name}`);
        };

        const vault = this.app.vault;
        if (typeof vault.process === "function") {
            await vault.process(note, update);
        } else {
            await vault.modify(note, update(await vault.read(note)));
        }
    }

    private assignSpeakers(target: TFile): AssignSpeakers {
        return (speakers, recording, signal) => new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new UserCancelledError());
                return;
            }
            const close = () => modal.close();
            const modal = new SpeakerAssignmentModal(this.app, recording, target, speakers, this.settings.speakerNotesFolder, assignments => {
                signal?.removeEventListener("abort", close);
                if (signal?.aborted) reject(new UserCancelledError());
                else resolve(assignments);
            });
            signal?.addEventListener("abort", close, { once: true });
            modal.open();
        });
    }

    private async resumeTranscription(state: SuspendedPipelineState, abortController: AbortController): Promise<void> {
        if (!this.suspendedPipelines.includes(state)) return;
        const parentFile = this.app.vault.getFileByPath(state.parentFilePath);
        if (!parentFile) {
            new Notice(`Cannot resume: parent file not found (${state.parentFilePath})`);
            return;
        }
        // Remove from suspended list — will be re-added if the user suspends again
        this.suspendedPipelines = this.suspendedPipelines.filter((s) => s !== state);

        const runLog = state.runLog;
        try {
            await runLog?.setStatus("running");
            const transcription = await this.pipelineEngine.resumeFromSuspended(state, abortController.signal, this.assignSpeakers(parentFile));

            if (abortController.signal.aborted) {
                await runLog?.setStatus("cancelled");
                new Notice("Transcription cancelled!");
                return;
            }

            const audioPath = state.audioFilePath ?? state.scopedContext["input_file"];
            const audioFile = audioPath ? this.app.vault.getFileByPath(audioPath) : null;
            await this.finishTranscription(parentFile, audioFile, transcription, runLog, abortController.signal);
        } catch (error) {
            const cancelled = abortController.signal.aborted || error instanceof UserCancelledError;
            const paused = error instanceof UserSuspendedError;
            this.endTranscriptionActivity(abortController, !cancelled && !paused);
            if (cancelled) {
                await runLog?.setStatus("cancelled");
                new Notice("Transcription cancelled.");
                return;
            }
            if (paused) {
                await runLog?.setStatus("paused");
                this.suspendedPipelines.push({
                    ...state,
                    taggedText: error.taggedText,
                    selections: error.selections,
                    fileTypeTags: error.fileTypeTags ?? state.fileTypeTags,
                    scopedContext: error.scopedContext ?? state.scopedContext,
                    audioMarkers: error.audioMarkers ?? state.audioMarkers,
                    audioNotes: error.audioNotes ?? state.audioNotes,
                    speakerTranscript: error.speakerTranscript ?? state.speakerTranscript,
                    autoWikilinkStepName: error.stepName ?? state.autoWikilinkStepName,
                    suspendedAt: Date.now(),
                });
                new Notice("Dialog saved — run Transcribe to resume.");
                return;
            }
            await runLog?.setStatus("failed", error);
            if (this.settings.debug) console.log(error);
            new Notice(`Error resuming transcription: ${error}`, 10 * 1000);
        }
    }
}

class SuspendResumeModal extends Modal {
    constructor(
        app: App,
        private readonly states: SuspendedPipelineState[],
        private readonly onResume: (state: SuspendedPipelineState) => void,
        private readonly onDiscard: (state: SuspendedPipelineState) => void,
    ) {
        super(app);
    }

    onOpen(): void {
        const { contentEl } = this;
        this.setTitle("Resume transcription");

        for (const state of this.states) {
            const row = contentEl.createDiv("suspend-resume-row");

            const info = row.createDiv("suspend-resume-info");
            const recordingPath = state.audioFilePath ?? state.scopedContext["input_file"];
            const recordingName = recordingPath?.split("/").pop() || "Recording unavailable";
            info.createEl("span", { text: recordingName, cls: "suspend-resume-filename" });

            const noteName = state.parentFilePath.split("/").pop() ?? state.parentFilePath;
            const date = new Date(state.suspendedAt).toLocaleString();
            info.createEl("span", { text: `${noteName} · ${date}`, cls: "suspend-resume-details" });

            const buttons = row.createDiv("suspend-resume-buttons");

            const resumeBtn = buttons.createEl("button", { text: "Resume" });
            resumeBtn.addClass("mod-cta");
            resumeBtn.onclick = () => {
                this.close();
                this.onResume(state);
            };

            const discardBtn = buttons.createEl("button", { text: "✕" });
            discardBtn.title = "Discard";
            discardBtn.onclick = () => {
                this.onDiscard(state);
                row.remove();
                if (contentEl.querySelectorAll(".suspend-resume-row").length === 0) {
                    this.close();
                }
            };
        }
    }
}

export { Transcription };
