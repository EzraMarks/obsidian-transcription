import { App, FuzzySuggestModal, Modal, TFile, normalizePath } from "obsidian";
import { toArray } from "./utils";
import type { SpeakerAssignments, SpeakerSample } from "./engines/speakerAttribution";

function noteAliases(app: App, file: TFile): string[] {
    const aliases = app.metadataCache.getFileCache(file)?.frontmatter?.aliases;
    return [...new Set(toArray<unknown>(aliases).flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []))];
}

class SpeakerNotePicker extends FuzzySuggestModal<TFile> {
    constructor(app: App, private readonly folder: string, private readonly choose: (file: TFile) => void) {
        super(app);
        this.setPlaceholder("Find a person’s note");
    }

    getItems(): TFile[] {
        const files = this.app.vault.getMarkdownFiles();
        const folder = this.folder.trim();
        if (!folder || folder === "/") return files;
        const prefix = normalizePath(folder).replace(/\/$/, "") + "/";
        return files.filter(file => file.path.startsWith(prefix));
    }

    getItemText(file: TFile): string {
        const aliases = noteAliases(this.app, file).filter(name => name !== file.basename);
        const name = file.path.replace(/\.md$/i, "");
        return aliases.length ? name + " · " + aliases.join(", ") : name;
    }

    onChooseItem(file: TFile): void {
        this.choose(file);
    }
}

export class SpeakerAssignmentModal extends Modal {
    private readonly selected = new Map<string, { file: TFile; display: string }>();
    private player?: HTMLAudioElement;

    constructor(
        app: App,
        private readonly recording: TFile,
        private readonly target: TFile,
        private readonly speakers: readonly SpeakerSample[],
        private readonly folder: string,
        private readonly done: (assignments: SpeakerAssignments) => void,
    ) {
        super(app);
    }

    onOpen(): void {
        this.setTitle("Assign speakers");
        this.modalEl.classList.add("transcription-speaker-modal");
        const content = this.contentEl;
        content.createEl("p", { text: this.recording.name, cls: "transcription-speaker-recording" });
        content.createEl("p", { text: "Link each voice to a person’s note, or keep its speaker label." });
        for (const sample of this.speakers) {
            const row = content.createDiv({ cls: "transcription-speaker-row" });
            const details = row.createDiv();
            details.createEl("strong", { text: sample.speaker });
            details.createEl("p", { text: sample.text, cls: "transcription-speaker-sample" });
            const actions = row.createDiv({ cls: "transcription-speaker-actions" });
            const play = actions.createEl("button", { text: "Play sample", attr: { "aria-label": "Play sample for " + sample.speaker } });
            play.onclick = () => this.playSample(sample.start, sample.end);
            const pick = actions.createEl("button", { text: "Choose note", attr: { "aria-label": "Choose note for " + sample.speaker } });
            const clear = actions.createEl("button", { text: "Clear", attr: { "aria-label": "Clear note for " + sample.speaker } });
            clear.hidden = true;
            const display = row.createEl("label", { cls: "transcription-speaker-display", text: "Display as" });
            const names = display.createEl("select", { cls: "dropdown", attr: { "aria-label": "Display name for " + sample.speaker } });
            display.hidden = true;
            pick.onclick = () => new SpeakerNotePicker(this.app, this.folder, file => {
                const options = [...new Set([file.basename, ...noteAliases(this.app, file)])];
                this.selected.set(sample.speaker, { file, display: file.basename });
                pick.setText(file.basename);
                pick.title = file.path;
                clear.hidden = false;
                names.replaceChildren();
                for (const name of options) names.add(new Option(name, name));
                display.hidden = options.length === 1;
                names.onchange = () => this.selected.set(sample.speaker, { file, display: names.value });
            }).open();
            clear.onclick = () => {
                this.selected.delete(sample.speaker);
                pick.setText("Choose note");
                pick.removeAttribute("title");
                clear.hidden = true;
                display.hidden = true;
            };
        }
        const buttons = content.createDiv({ cls: "modal-button-container" });
        const keep = buttons.createEl("button", { text: "Keep speaker labels" });
        keep.onclick = () => {
            this.selected.clear();
            this.close();
        };
        const save = buttons.createEl("button", { text: "Continue", cls: "mod-cta" });
        save.onclick = () => this.close();
    }

    private playSample(time: number, end: number): void {
        this.stopSample();
        const player = new Audio(this.app.vault.getResourcePath(this.recording));
        this.player = player;
        const clear = () => {
            if (this.player === player) this.player = undefined;
        };
        player.addEventListener("loadedmetadata", () => {
            if (this.player !== player) return;
            player.currentTime = time;
            player.play().catch(clear);
        }, { once: true });
        player.addEventListener("timeupdate", () => {
            if (player.currentTime >= end) {
                player.pause();
                clear();
            }
        });
        player.addEventListener("ended", clear, { once: true });
    }

    private stopSample(): void {
        if (this.player) {
            const player = this.player;
            this.player = undefined;
            player.pause();
            player.removeAttribute("src");
            player.load();
        }
    }

    onClose(): void {
        this.stopSample();
        this.contentEl.empty();
        const links = new Map<string, string>();
        for (const [speaker, { file, display }] of this.selected) {
            links.set(speaker, this.app.fileManager.generateMarkdownLink(file, this.target.path, "", display));
        }
        this.done(links);
    }
}
