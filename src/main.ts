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
import { PipelineEngine } from "./pipelineEngine";
import { UserCancelledError, UserSuspendedError, SuspendedPipelineState } from "./engines/autoWikilinkEngine";
import { TranscriptionModal } from "./transcriptionModal";
// Type-only: the runtime module needs Node's `http`, which does not exist on mobile.
// It is loaded on demand in onload() only on desktop with testMode enabled.
import type { TestServer } from "./testServer";
import { RunLog } from "./runLog";

export default class Transcription extends Plugin {
    settings: TranscriptionSettings;
    statusBar: StatusBar;

    public static plugin: Plugin;
    public static children: Array<ChildProcess> = [];
    public pipelineEngine: PipelineEngine;

    private ongoingTranscriptionTasks: Array<{
        task: Promise<void>;
        abortController: AbortController;
    }> = [];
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
        files: TFile[],
        onConfirm: (files: TFile[], pipeline: TFile) => void,
    ): void {
        const pipelineFiles = this.pipelineEngine.getPipelineFiles();
        if (pipelineFiles.length === 0) {
            new Notice("No pipeline definitions found. Set Pipeline Definitions Folder in settings.");
            return;
        }
        new TranscriptionModal(this.app, files, pipelineFiles, onConfirm).open();
    }

    public async transcribeAndWrite(parent_file: TFile, file: TFile, pipelineFile: TFile, abortController: AbortController | null) {
        const folder = this.settings.runLogFolder;
        const runLog = folder ? new RunLog(this.app.vault, folder, {
            pluginVersion: this.manifest.version, pipelinePath: pipelineFile.path, audioPath: file.path,
        }) : undefined;
        try {
            await runLog?.save();
            if (this.settings.debug) console.log("Transcribing " + file.path);

            const transcription = await this.pipelineEngine.runPipeline(parent_file, file, pipelineFile, runLog);

            if (abortController?.signal?.aborted) {
                await runLog?.setStatus("cancelled");
                new Notice(`Transcription of ${file.name} cancelled!`);
                return;
            }

            const write = () => this.insertTranscriptionAfterLink(parent_file, file, transcription);
            await this.finishTranscription(write, runLog);
        } catch (error) {
            if (error instanceof UserCancelledError) {
                await runLog?.setStatus("cancelled");
                new Notice("Transcription cancelled.");
                return;
            }
            if (error instanceof UserSuspendedError) {
                await runLog?.setStatus("paused");
                this.suspendedPipelines.push({
                    parentFilePath: parent_file.path,
                    pipelineFilePath: pipelineFile.path,
                    autoWikilinkStepName: error.stepName ?? "auto_wikilink",
                    taggedText: error.taggedText,
                    selections: error.selections,
                    fileTypeTags: error.fileTypeTags ?? {},
                    scopedContext: error.scopedContext ?? {},
                    suspendedAt: Date.now(),
                    runLog,
                });
                new Notice("Dialog saved — run Transcribe to resume.");
                return;
            }
            await runLog?.setStatus("failed", error);
            if (this.settings.debug) console.log(error);
            new Notice(`Error transcribing file: ${error}`, 10 * 1000);
        } finally {
            // Clear the AbortController after completion or cancellation
            abortController = null;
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
                            this.openTranscriptionModal([file], (selectedFiles, pipelineFile) => {
                                for (const f of selectedFiles) {
                                    const abortController = new AbortController();
                                    const task = this.transcribeAndWrite(parentFile, f, pipelineFile, abortController);
                                    this.ongoingTranscriptionTasks.push({ task, abortController });
                                }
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

        // Register the file-menu event
        this.registerEvent(this.app.workspace.on("file-menu", this.onFileMenu.bind(this)));

        this.addCommand({
            id: "obsidian-transcription-transcribe-specific-file-in-view",
            name: "Transcribe",
            editorCallback: async (editor: Editor, view: MarkdownView) => {
                if (view.file === null) return;

                if (this.suspendedPipelines.length > 0) {
                    new SuspendResumeModal(
                        this.app,
                        this.suspendedPipelines,
                        (state) => this.resumeTranscription(state),
                        (state) => {
                            this.suspendedPipelines = this.suspendedPipelines.filter((s) => s !== state);
                            void state.runLog?.setStatus("discarded");
                            new Notice("Pending dialog discarded.");
                        },
                    ).open();
                    return;
                }

                const files = await this.getTranscribeableFiles(view.file);
                if (files.length === 0) {
                    new Notice("No transcribable files found in view.");
                    return;
                }
                this.openTranscriptionModal(files, (selectedFiles, pipelineFile) => {
                    for (const file of selectedFiles) {
                        const abortController = new AbortController();
                        const task = this.transcribeAndWrite(view.file!, file, pipelineFile, abortController);
                        this.ongoingTranscriptionTasks.push({ task, abortController });
                    }
                });
            },
        });

        this.addCommand({
            id: "obsidian-transcription-stop",
            name: "Stop Transcription",
            editorCallback: async () => {
                try {
                    // Check if there is an ongoing transcription task
                    if (this.ongoingTranscriptionTasks.length > 0) {
                        console.log("Stopping ongoing transcription...");

                        // Loop through each ongoing task and signal abort
                        for (const { abortController, task } of this.ongoingTranscriptionTasks) {
                            abortController.abort();
                            await task.catch(() => {}); // Catch any errors during abortion
                        }

                        // Clear the ongoing transcription tasks after completion or cancellation
                        this.ongoingTranscriptionTasks = [];
                    } else {
                        new Notice("No ongoing transcription to stop");
                    }
                } catch (error) {
                    console.error("Error stopping transcription:", error);
                }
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
        this.testServer?.stop();
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    private async finishTranscription(write: () => Promise<void>, runLog?: RunLog): Promise<void> {
        if (!runLog) {
            await write();
            return;
        }
        await runLog.writeJournal(write);
        await runLog.setStatus("completed");
    }

    private async insertTranscriptionAfterLink(parentFile: TFile, audioFile: TFile, transcription: string): Promise<void> {
        let fileText = await this.app.vault.read(parentFile);
        const link = `[[${this.app.metadataCache.fileToLinktext(audioFile, parentFile.path)}]]`;
        const insertIdx = fileText.indexOf(link) + link.length;
        fileText = fileText.slice(0, insertIdx) + `\n${transcription}` + fileText.slice(insertIdx);
        await this.app.vault.modify(parentFile, fileText);
    }

    private async resumeTranscription(state: SuspendedPipelineState): Promise<void> {
        const parentFile = this.app.vault.getFileByPath(state.parentFilePath);
        if (!parentFile) {
            new Notice(`Cannot resume: parent file not found (${state.parentFilePath})`);
            return;
        }

        // Remove from suspended list — will be re-added if the user suspends again
        this.suspendedPipelines = this.suspendedPipelines.filter((s) => s !== state);

        const abortController = new AbortController();
        const runLog = state.runLog;
        const task = (async () => {
            try {
                await runLog?.setStatus("running");
                const transcription = await this.pipelineEngine.resumeFromSuspended(state);

                if (abortController.signal.aborted) {
                    await runLog?.setStatus("cancelled");
                    new Notice("Transcription cancelled!");
                    return;
                }

                const audioFile = this.app.vault.getFileByPath(state.scopedContext["input_file"] ?? "");
                const write = async () => {
                    if (audioFile) {
                        await this.insertTranscriptionAfterLink(parentFile, audioFile, transcription);
                    } else {
                        await this.app.vault.modify(parentFile, await this.app.vault.read(parentFile) + `\n${transcription}`);
                    }
                };
                await this.finishTranscription(write, runLog);
            } catch (error) {
                if (error instanceof UserCancelledError) {
                    await runLog?.setStatus("cancelled");
                    new Notice("Transcription cancelled.");
                    return;
                }
                if (error instanceof UserSuspendedError) {
                    await runLog?.setStatus("paused");
                    this.suspendedPipelines.push({
                        ...state,
                        taggedText: error.taggedText,
                        selections: error.selections,
                        fileTypeTags: error.fileTypeTags ?? state.fileTypeTags,
                        scopedContext: error.scopedContext ?? state.scopedContext,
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
        })();
        this.ongoingTranscriptionTasks.push({ task, abortController });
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
        contentEl.createEl("p", { text: "Pending wikilink dialogs:" });

        for (const state of this.states) {
            const row = contentEl.createDiv("suspend-resume-row");

            const info = row.createDiv("suspend-resume-info");
            const fileName = state.parentFilePath.split("/").pop() ?? state.parentFilePath;
            info.createEl("span", { text: fileName, cls: "suspend-resume-filename" });
            const date = new Date(state.suspendedAt).toLocaleString();
            info.createEl("span", { text: date, cls: "suspend-resume-date" });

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
