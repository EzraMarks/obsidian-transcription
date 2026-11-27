import { App, Modal, Setting } from "obsidian";

export class PromptModal extends Modal {
    result = "";
    promptText: string;
    private submitted = false;
    onSubmit: (result: string | null) => void;

    constructor(app: App, promptText: string, onSubmit: (result: string | null) => void) {
        super(app);
        this.promptText = promptText;
        this.onSubmit = onSubmit;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("p", { text: this.promptText });

        let inputEl: HTMLTextAreaElement;

        new Setting(contentEl).addTextArea((text) => {
            inputEl = text.inputEl;
            inputEl.style.width = "100%";
            inputEl.style.height = "10em";
            text.onChange((value) => {
                this.result = value;
            });
        });

        new Setting(contentEl).addButton((btn) =>
            btn
                .setButtonText("Submit")
                .setCta()
                .onClick(() => {
                    this.submitted = true;
                    this.close();
                }),
        );
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
        this.onSubmit(this.submitted ? this.result : null);
    }
}
