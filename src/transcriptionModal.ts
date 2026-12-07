import { App, Modal, Setting, TFile, ToggleComponent, type HeadingCache } from "obsidian";
import { compareNotePositions, resolvedNoteReferences } from "./noteReferences";

type RecordingGroup = { heading?: string; files: TFile[] };

export class TranscriptionModal extends Modal {
    private selectedFiles: Set<TFile> = new Set();
    private readonly speakerFiles = new Set<string>();
    private selectedPipeline: TFile;
    private multiSelectMode = false;
    private recordingGroups: RecordingGroup[] = [];

    constructor(
        app: App,
        private readonly parentFile: TFile,
        private readonly files: TFile[],
        private readonly pipelineFiles: TFile[],
        private readonly onConfirm: (files: TFile[], pipeline: TFile, speakerFiles: ReadonlySet<string>) => void,
    ) {
        super(app);
        this.selectedPipeline = pipelineFiles[0];
    }

    onOpen() {
        const { contentEl } = this;
        this.setTitle("Transcribe");
        this.recordingGroups = this.getRecordingGroups();

        if (this.pipelineFiles.length > 1) {
            new Setting(contentEl)
                .setName("Pipeline")
                .addDropdown(dropdown => {
                    for (const pf of this.pipelineFiles) {
                        dropdown.addOption(pf.path, pf.basename);
                    }
                    dropdown.onChange(value => {
                        this.selectedPipeline = this.pipelineFiles.find(f => f.path === value)!;
                    });
                });
        }

        if (this.files.length > 1) {
            new Setting(contentEl)
                .setName("Select multiple")
                .addToggle(toggle => toggle
                    .setValue(false)
                    .onChange(value => {
                        this.multiSelectMode = value;
                        this.renderFileList(fileListEl);
                    })
                );
        }

        const fileListEl = contentEl.createDiv({ cls: "transcription-file-list" });
        this.renderFileList(fileListEl);
    }

    private getRecordingGroups(): RecordingGroup[] {
        const cache = this.app.metadataCache;
        const metadata = cache.getFileCache(this.parentFile);
        if (!metadata?.headings?.length) return [{ files: this.files }];

        const headings = [...metadata.headings].sort((a, b) => compareNotePositions(a.position, b.position));
        const remaining = new Map(this.files.map((file) => [file.path, file]));
        const groups: RecordingGroup[] = [];
        let nextHeading = 0;
        let previousHeading: HeadingCache | undefined;

        for (const { file, reference } of resolvedNoteReferences(cache, this.parentFile, metadata)) {
            const recording = remaining.get(file.path);
            if (!recording) continue;

            while (nextHeading < headings.length &&
                headings[nextHeading].position.start.offset <= reference.position.start.offset) {
                nextHeading++;
            }
            const heading = headings[nextHeading - 1];
            let group = groups[groups.length - 1];
            if (!group || heading !== previousHeading) {
                group = { heading: heading?.heading, files: [] };
                groups.push(group);
                previousHeading = heading;
            }
            group.files.push(recording);
            remaining.delete(recording.path);
            if (remaining.size === 0) break;
        }

        if (remaining.size > 0) groups.push({ files: [...remaining.values()] });
        return groups;
    }

    private renderFileList(containerEl: HTMLElement) {
        containerEl.empty();
        this.selectedFiles.clear();

        for (const group of this.recordingGroups) {
            if (group.heading) {
                containerEl.createEl("h3", { text: group.heading, cls: "transcription-file-heading" });
            }

            for (const file of group.files) {
                const setting = new Setting(containerEl).setName(file.name);
                setting.settingEl.addClass("transcription-recording-row");
                const speakerOption = setting.controlEl.createDiv({ cls: "transcription-speaker-toggle" });
                const label = speakerOption.createSpan({ text: "Speaker labels" });
                const toggle = new ToggleComponent(speakerOption).setValue(this.speakerFiles.has(file.path));
                toggle.toggleEl.setAttribute("aria-label", "Speaker labels for " + file.name);
                const setSpeakerLabels = (enabled: boolean) => {
                    if (enabled) this.speakerFiles.add(file.path);
                    else this.speakerFiles.delete(file.path);
                };
                toggle.onChange(setSpeakerLabels);
                label.onclick = () => {
                    const enabled = !this.speakerFiles.has(file.path);
                    toggle.setValue(enabled);
                    setSpeakerLabels(enabled);
                };
                if (this.multiSelectMode) {
                    setting.addToggle(toggle => toggle
                        .setValue(false)
                        .onChange(value => {
                            value ? this.selectedFiles.add(file) : this.selectedFiles.delete(file);
                        }),
                    );
                } else {
                    setting.addButton(btn => btn
                        .setButtonText("Transcribe")
                        .setCta()
                        .onClick(() => {
                            this.close();
                            this.onConfirm([file], this.selectedPipeline, new Set(this.speakerFiles));
                        }),
                    );
                }
            }
        }

        if (this.multiSelectMode) {
            const btnRow = containerEl.createDiv({ cls: "modal-button-container" });
            const transcribeBtn = btnRow.createEl("button", { text: "Transcribe", cls: "mod-cta" });
            transcribeBtn.addEventListener("click", () => {
                if (this.selectedFiles.size === 0) return;
                this.close();
                this.onConfirm([...this.selectedFiles], this.selectedPipeline, new Set(this.speakerFiles));
            });
        }
    }

    onClose() { this.contentEl.empty(); }
}
