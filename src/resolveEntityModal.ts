import { App, Modal, Notice, TFile, FuzzySuggestModal, TextComponent, FuzzyMatch, Menu, setIcon } from "obsidian";
import { SelectionConfidence } from "./engines/selectionConfidence";
import type { AudioNotice, EntityFileSelection, LinkDisplayChoice } from "./engines/autoWikilinkEngine";
import { resolveAutomaticDisplayName, tryCorrectSpelling } from "./engines/autoWikilinkEngine";
import { EnrichedFile, UtilsEngine } from "./engines/utilsEngine";
import type { SuspendedSelection } from "./engines/autoWikilinkEngine";
import type { ReviewChoice } from "./runLog";
import { excerptSegments, fullContextRadius, surroundingContext } from "./reviewContext";
import type { ContextSegment } from "./reviewContext";
import { matchedNameKind } from "./linkReview";
import type { MisspellingRemoval } from "./linkReview";

/**
 * @file
 * @author Generated with help from GPT-4.1, edited by Ezra Marks
 */

const CONFIDENCE_ORDER: Record<SelectionConfidence, number> = {
    [SelectionConfidence.Unmatched]: 0,
    [SelectionConfidence.Uncertain]: 1,
    [SelectionConfidence.Likely]: 2,
    [SelectionConfidence.Certain]: 3,
};

const SECTION_DEFS: { confidence: SelectionConfidence; label: string }[] = [
    { confidence: SelectionConfidence.Unmatched, label: "No match" },
    { confidence: SelectionConfidence.Uncertain, label: "Uncertain" },
    { confidence: SelectionConfidence.Likely, label: "Likely" },
    { confidence: SelectionConfidence.Certain, label: "Certain" },
];


const DISPLAY_HELP_ID = "resolve-entity-display-help";
/** What the link-text button beside each linked note does. Kept short: shown once for the whole review. */
const DISPLAY_HELP =
    "“Auto” chooses wording for each mention. An arrow previews a change. With no arrow, wording stays as written. " +
    "“Use transcript text” keeps each mention’s wording. Choosing a title or alias uses it for every mention.";

export class ResolveEntityModal extends Modal {
    private readonly selections: EntityFileSelection[];
    private readonly allFiles: EnrichedFile[];
    private readonly fileTypeTags: Map<string, string[]>;
    private readonly utilsEngine: UtilsEngine;
    private readonly onComplete: (selections: EntityFileSelection[] | null) => void;
    private readonly onSuspend?: (s: SuspendedSelection[]) => void;
    private isApplying: boolean = false;
    private isClosing: boolean = false;

    private selectedFiles: (TFile | null)[] = [];
    private newFileComponents: (TextComponent | null)[] = [];
    private newFileAliasComponents: (TextComponent | null)[] = [];
    private choices: ReviewChoice[] = [];
    /** null = toggle not shown (name already known); true/false = toggle shown + checked state */
    private misspellingToggles: (boolean | null)[] = [];
    private displayChoices: LinkDisplayChoice[];
    /** Pending removal of the saved misspelling that matched, per entity. Applied only on Apply. */
    private removals: (MisspellingRemoval | undefined)[];

    constructor(
        app: App,
        selections: EntityFileSelection[],
        allFiles: EnrichedFile[],
        fileTypeTags: Map<string, string[]>,
        utilsEngine: UtilsEngine,
        onComplete: (s: EntityFileSelection[] | null) => void,
        onSuspend?: (s: SuspendedSelection[]) => void,
        private readonly runNote?: { value: string },
        private readonly batchReviewLabel?: string,
        /** Unclear-audio summary for this recording, shown as one quiet line above the entities. */
        private readonly audioNotice?: AudioNotice,
        /** The tagged transcript, for More context. Without it only the short excerpts are shown. */
        private readonly taggedText?: string,
    ) {
        super(app);
        this.modalEl.addClass("resolve-entity-modal");
        // Sort least-confident first so the sketchy ones are at the top
        this.selections = [...selections].sort(
            (a, b) => CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence],
        );
        this.allFiles = allFiles;
        this.fileTypeTags = fileTypeTags;
        this.utilsEngine = utilsEngine;
        this.onComplete = onComplete;
        this.onSuspend = onSuspend;
        // Pre-populate with AI's selections so confirmed matches pass through untouched
        this.selectedFiles = this.selections.map((s) => s.selectedFile?.file ?? null);
        this.newFileComponents = new Array(this.selections.length).fill(null);
        this.displayChoices = this.selections.map((s) => s.displayChoice ?? { kind: "automatic" });
        this.removals = this.selections.map((s) => s.removeMisspelling);
    }

    onOpen(): void {
        if (this.selections.length === 0) {
            new Notice("No entities found.");
            this.isClosing = true;
            this.onComplete([]);
            this.close();
            return;
        }
        this.render();
    }

    close(): void {
        if (this.isApplying || this.isClosing) {
            super.close();
            return;
        }
        this.isClosing = true;
        if (this.onSuspend) {
            this.onSuspend(this.buildSuspendedSelections());
        } else {
            this.onComplete(null);
        }
        super.close();
    }

    onClose(): void {
        // All paths are handled explicitly — nothing to do here
    }

    private buildSuspendedSelections(): SuspendedSelection[] {
        return this.selections.map((sel, idx) => {
            const userChoice = this.choices[idx] ?? "ignore";
            return {
                entity: sel.entityWithFileCandidates.entity,
                candidatePaths: sel.entityWithFileCandidates.candidates.map(
                    (c) => c.enrichedFile.file.path,
                ),
                confidence: sel.confidence,
                userChoice,
                reviewNote: sel.reviewNote?.trim() || undefined,
                chosenFilePath:
                    userChoice === "link" ? (this.selectedFiles[idx]?.path ?? undefined) : undefined,
                newFileName:
                    userChoice === "new"
                        ? (this.newFileComponents[idx]?.getValue().trim() || undefined)
                        : undefined,
                addMisspelling: this.misspellingToggles[idx] ?? undefined,
                displayChoice: userChoice === "link" ? this.displayChoices[idx] : undefined,
                newFileAlias: userChoice === "new"
                    ? this.newFileAliasComponents[idx]?.getValue().trim() || undefined
                    : undefined,
                suggestionMatch: sel.suggestionMatch,
                removeMisspelling: this.removals[idx],
            };
        });
    }

    private getFileDisplayNames(file: TFile): string[] {
        const enriched = this.utilsEngine.enrichFile(file);
        return [...new Set([file.basename, ...(enriched.aliases ?? [])])];
    }

    private render(): void {
        const { contentEl } = this;
        contentEl.empty();

        const form = contentEl.createEl("form");
        form.addClass("resolve-entity-form");

        if (this.audioNotice) {
            // Informational only: the markers are already in the transcript; nothing to decide here.
            for (const line of this.audioNotice.text.split("\n")) {
                form.createDiv({ cls: "resolve-entity-audio-note", text: line, attr: { role: "note" } });
            }
            this.audioNotice.shown = true;
        }

        const scrollContainer = form.createDiv("resolve-entity-scroll");

        // Group selections by confidence
        const grouped = new Map<SelectionConfidence, { sel: EntityFileSelection; idx: number }[]>();
        this.selections.forEach((sel, idx) => {
            const existing = grouped.get(sel.confidence) ?? [];
            existing.push({ sel, idx });
            grouped.set(sel.confidence, existing);
        });

        let isFirstSection = true;

        for (const { confidence, label } of SECTION_DEFS) {
            const group = grouped.get(confidence);
            if (!group || group.length === 0) continue;

            const sectionHeader = scrollContainer.createDiv("resolve-entity-section-header");
            sectionHeader.setText(`${label} (${group.length})`);
            sectionHeader.setAttribute("data-confidence", confidence);
            if (isFirstSection) sectionHeader.addClass("resolve-entity-section-header--first");
            isFirstSection = false;

            for (const { sel: entitySel, idx } of group) {
                const container = scrollContainer.createDiv("resolve-entity-block");
                container.setAttribute("data-confidence", confidence);

                // Name row: name + type badge + context toggle
                const nameRow = container.createDiv("resolve-entity-name-row");

                const nameGroup = nameRow.createDiv("resolve-entity-name-group");
                nameGroup.createEl("span", { text: entitySel.entityWithFileCandidates.entity.canonicalName });

                const typeBadge = nameGroup.createEl("span");
                typeBadge.setText(entitySel.entityWithFileCandidates.entity.type);
                typeBadge.addClass("resolve-entity-badge");

                const contextBtn = nameRow.createEl("button", { text: "Context" });
                contextBtn.type = "button";
                contextBtn.addClass("resolve-entity-context-btn");
                contextBtn.setAttribute("aria-expanded", "false");

                // Context panel — directly below the name row, above the action controls
                const contextPanel = container.createDiv("resolve-entity-context-panel");
                contextPanel.style.display = "none";
                contextPanel.id = `resolve-entity-context-${idx}`;
                contextBtn.setAttribute("aria-controls", contextPanel.id);
                const showShortContext = this.renderContext(contextPanel, entitySel);

                contextBtn.onclick = (e) => {
                    e.preventDefault();
                    const isHidden = contextPanel.style.display === "none";
                    // Each opening starts from the short excerpts.
                    if (isHidden) showShortContext();
                    contextPanel.style.display = isHidden ? "block" : "none";
                    contextBtn.setText(isHidden ? "Hide context" : "Context");
                    contextBtn.setAttribute("aria-expanded", String(isHidden));
                };

                // Hidden radios — carry the form value; segments drive them
                const radioContainer = container.createDiv();
                radioContainer.style.display = "none";

                const hasAiSelection = !!entitySel.selectedFile;
                const hasCandidates =
                    entitySel.entityWithFileCandidates.candidates &&
                    entitySel.entityWithFileCandidates.candidates.length > 0;
                // A choice restored from a paused review wins over the defaults.
                const savedChoice = entitySel.reviewChoice === "not_entity" ? "ignore" : entitySel.reviewChoice;
                const initialChoice: ReviewChoice = savedChoice
                    ?? (entitySel.newFile ? "new" : (hasAiSelection || hasCandidates) ? "link" : "ignore");

                this.choices[idx] = initialChoice;

                const makeRadio = (value: ReviewChoice) => radioContainer.createEl("input", {
                    attr: { type: "radio", name: `choice-${idx}`, value,
                        ...(initialChoice === value ? { checked: "checked" } : {}) },
                }) as HTMLInputElement;
                const linkRadio = makeRadio("link");
                const newRadio = makeRadio("new");
                const ignoreRadio = makeRadio("ignore");

                // Segmented button row
                const segmentGroup = container.createDiv("resolve-entity-segment-group");

                const linkSegment = segmentGroup.createEl("button", { text: "Link" });
                linkSegment.type = "button";
                linkSegment.addClass("resolve-entity-segment");

                const newSegment = segmentGroup.createEl("button", { text: "New file" });
                newSegment.type = "button";
                newSegment.addClass("resolve-entity-segment");

                const ignoreSegment = segmentGroup.createEl("button", { text: "Ignore" });
                ignoreSegment.type = "button";
                ignoreSegment.addClass("resolve-entity-segment");
                ignoreSegment.title = "Leave this unlinked.";

                // File detail area — shown below segments when Link or New is active
                const fileArea = container.createDiv("resolve-entity-file-area");

                // Which name on the suggested note matched, below the note it explains.
                const matchRow = container.createDiv("resolve-entity-match-row");
                const updateMatch = this.renderMatch(matchRow, entitySel, idx,
                    () => linkRadio.checked && this.selectedFiles[idx]?.path === entitySel.suggestionMatch?.path);

                // One row: the linked note, then a compact "as …" menu for the link text.
                const linkRow = fileArea.createDiv("resolve-entity-link-row");
                const chooseButton = linkRow.createEl("button", {
                    text: this.selectedFiles[idx]
                        ? `↗ ${this.selectedFiles[idx]?.basename}`
                        : "Choose file…",
                });
                chooseButton.type = "button";
                chooseButton.addClass("resolve-entity-choose-btn");

                const newInput = new TextComponent(fileArea);
                newInput.inputEl.name = `input-new-${idx}`;
                newInput.inputEl.placeholder = "File name…";
                newInput.setValue(entitySel.newFile?.baseName ?? entitySel.entityWithFileCandidates.entity.canonicalName);
                newInput.inputEl.addClass("resolve-entity-new-input");
                this.newFileComponents[idx] = newInput;

                const newAliasRow = fileArea.createDiv("resolve-entity-new-alias-row");
                newAliasRow.createEl("span", { text: "Display as:", cls: "resolve-entity-display-name-label" });
                const newFileAliasComp = new TextComponent(newAliasRow);
                newFileAliasComp.inputEl.placeholder = "Alias (optional)";
                newFileAliasComp.inputEl.addClass("resolve-entity-new-alias-input");
                newFileAliasComp.setValue(entitySel.newFile?.aliases?.[0] ?? "");
                this.newFileAliasComponents[idx] = newFileAliasComp;

                // Misspelling toggle — shown when linking to a file that doesn't already know this name
                const misspellingRow = fileArea.createDiv("resolve-entity-misspelling-row");
                const misspellingCheckbox = misspellingRow.createEl("input", {
                    attr: { type: "checkbox", id: `misspelling-${idx}` },
                }) as HTMLInputElement;
                misspellingCheckbox.checked = entitySel.addMisspelling === true;
                const misspellingLabel = misspellingRow.createEl("label", {
                    attr: { for: `misspelling-${idx}` },
                });
                misspellingCheckbox.onchange = () => {
                    this.misspellingToggles[idx] = misspellingCheckbox.checked;
                };

                const canonicalName = entitySel.entityWithFileCandidates.entity.canonicalName;

                const updateMisspellingToggle = (selectedFile: TFile | null) => {
                    if (!selectedFile || !linkRadio.checked) {
                        misspellingRow.style.display = "none";
                        this.misspellingToggles[idx] = null;
                        return;
                    }
                    const enriched = this.utilsEngine.enrichFile(selectedFile);
                    const knownNames = [
                        enriched.file.basename,
                        ...(enriched.aliases ?? []),
                        ...(enriched.misspellings ?? []),
                    ].map((n) => n.toLowerCase());
                    if (knownNames.includes(canonicalName.toLowerCase())) {
                        misspellingRow.style.display = "none";
                        this.misspellingToggles[idx] = null;
                    } else {
                        misspellingRow.style.display = "flex";
                        misspellingLabel.setText(`Add "${canonicalName}" as a misspelling`);
                        this.misspellingToggles[idx] = misspellingCheckbox.checked;
                    }
                };

                // Always available once a note is linked (manual links most need it), but kept to a
                // small display button beside the note so it adds no extra row.
                const displayNameButton = linkRow.createEl("button", {
                    cls: "resolve-entity-display-name-button",
                    attr: { type: "button", "aria-haspopup": "menu", title: "Display as" },
                });
                const displayNamePrefix = displayNameButton.createSpan({ text: "as", cls: "resolve-entity-display-name-label" });
                const displayNameText = displayNameButton.createSpan({ cls: "resolve-entity-display-name-text" });
                setIcon(displayNameButton.createSpan({ cls: "resolve-entity-display-name-chevron" }), "chevron-down");

                const newAliasInput = fileArea.createEl("input", {
                    cls: "resolve-entity-new-alias-input",
                    attr: { type: "text", placeholder: "New alias…", "aria-label": "New alias" },
                });
                linkRow.insertAdjacentElement("afterend", newAliasInput);
                newAliasInput.oninput = () => {
                    this.displayChoices[idx] = { kind: "new-alias", name: newAliasInput.value.trim() };
                };

                const showDisplayChoice = (label: string, editAlias = false) => {
                    displayNameText.setText(label);
                    displayNameButton.setAttribute("aria-label", `Display as: ${label}`);
                    newAliasInput.hidden = !editAlias;
                };

                // The name automatic display would use: the note name that sounds like the transcript.
                const correctedName = (names: string[]) => tryCorrectSpelling(canonicalName, names);

                const updateDisplayName = () => {
                    const file = this.selectedFiles[idx];
                    const names = file && linkRadio.checked ? this.getFileDisplayNames(file) : [];
                    const choice = this.displayChoices[idx];
                    if (names.length === 0) {
                        displayNameButton.hidden = true;
                        newAliasInput.hidden = true;
                        return;
                    }

                    displayNameButton.hidden = false;
                    displayNamePrefix.hidden = false;
                    displayNamePrefix.setText("as");
                    displayNameButton.removeClass("is-auto-preview");
                    displayNameButton.title = "Display as";
                    switch (choice.kind) {
                        case "transcript":
                            // Reads "as transcribed": each mention keeps its own wording, by choice.
                            showDisplayChoice("transcribed");
                            displayNameButton.setAttribute("aria-label", "Display as transcribed · Keeps each mention’s wording");
                            break;
                        case "name":
                            showDisplayChoice(choice.name);
                            break;
                        case "new-alias":
                            newAliasInput.value = choice.name;
                            showDisplayChoice("new alias", true);
                            break;
                        case "automatic": {
                            const fallback = correctedName(names) === null ? names[1] ?? names[0] : undefined;
                            this.displayChoices[idx] = { kind: "automatic", fallback };
                            const { occurrences } = entitySel.entityWithFileCandidates.entity;
                            const changedNames = new Set<string>();
                            for (const { displayName } of occurrences) {
                                const resolved = resolveAutomaticDisplayName(displayName, names, fallback);
                                if (resolved !== displayName) changedNames.add(resolved);
                            }

                            displayNamePrefix.hidden = changedNames.size === 0;
                            displayNamePrefix.setText("Auto →");
                            displayNameButton.toggleClass("is-auto-preview", changedNames.size > 0);
                            const preview = [...changedNames];
                            const label = preview.length === 0 ? "Auto" : preview.length === 1 ? preview[0] : `${preview.length} names`;
                            showDisplayChoice(label);
                            const description = preview.length === 0 ? "Automatic display · Keeps transcript wording"
                                : `Automatic display · Changes wording to ${preview.join(", ")}`;
                            displayNameButton.title = description;
                            displayNameButton.setAttribute("aria-label", description);
                            break;
                        }
                    }
                };

                const setDisplayChoice = (choice: LinkDisplayChoice) => {
                    this.displayChoices[idx] = choice;
                    updateDisplayName();
                };

                displayNameButton.onclick = (event) => {
                    const file = this.selectedFiles[idx];
                    if (!file) return;

                    const names = this.getFileDisplayNames(file);
                    const [title, ...aliases] = names;
                    const choice = this.displayChoices[idx];
                    const selectedName = choice.kind === "name" ? choice.name : undefined;
                    const menu = new Menu();
                    menu.addItem((item) => item
                        .setTitle("Automatic")
                        .setIcon("settings-2")
                        .setChecked(choice.kind === "automatic")
                        .onClick(() => setDisplayChoice({ kind: "automatic" })));
                    menu.addItem((item) => item
                        .setTitle("Use transcript text")
                        .setIcon("quote")
                        .setChecked(choice.kind === "transcript")
                        .onClick(() => setDisplayChoice({ kind: "transcript" })));
                    menu.addSeparator();

                    const addName = (name: string, icon: string) => {
                        menu.addItem((item) => item
                            .setTitle(name)
                            .setIcon(icon)
                            .setChecked(selectedName === name)
                            .onClick(() => setDisplayChoice({ kind: "name", name })));
                    };
                    addName(title, "file-text");
                    if (aliases.length > 0) {
                        menu.addSeparator();
                        menu.addItem((item) => item.setTitle("Aliases").setIsLabel(true));
                        for (const alias of aliases) addName(alias, "tag");
                    }

                    menu.addSeparator();
                    menu.addItem((item) => item
                        .setTitle("Add alias")
                        .setIcon("plus")
                        .onClick(() => {
                            setDisplayChoice(choice.kind === "new-alias" ? choice : { kind: "new-alias", name: "" });
                            newAliasInput.focus();
                        }));

                    const rect = displayNameButton.getBoundingClientRect();
                    if (typeof menu.showAtPosition === "function") {
                        menu.showAtPosition({ x: rect.left, y: rect.bottom }, displayNameButton.ownerDocument);
                    } else {
                        menu.showAtMouseEvent(event);
                    }
                };

                chooseButton.onclick = async () => {
                    const candidateFiles =
                        entitySel.entityWithFileCandidates.candidates?.map((c) => c.enrichedFile.file) || [];
                    const otherFiles = this.allFiles
                        .map((f) => f.file)
                        .filter((file) => !candidateFiles.some((cf) => cf.path === file.path));

                    const modal = new FileSuggestModal(
                        this.app,
                        [...candidateFiles, ...otherFiles],
                        this.selectedFiles[idx],
                        candidateFiles,
                        this.fileTypeTags,
                    );
                    modal.onChoose = (file) => {
                        this.selectedFiles[idx] = file;
                        chooseButton.setText(`↗ ${file.basename}`);
                        linkRadio.checked = true;
                        if (this.displayChoices[idx].kind !== "transcript") {
                            this.displayChoices[idx] = { kind: "automatic" };
                        }
                        updateVisibility();
                    };
                    modal.open();
                };

                const updateVisibility = () => {
                    linkSegment.toggleClass("is-active", linkRadio.checked);
                    newSegment.toggleClass("is-active", newRadio.checked);
                    ignoreSegment.toggleClass("is-active", ignoreRadio.checked);
                    fileArea.style.display = (linkRadio.checked || newRadio.checked) ? "block" : "none";
                    linkRow.style.display = linkRadio.checked ? "flex" : "none";
                    newInput.inputEl.style.display = newRadio.checked ? "block" : "none";
                    newAliasRow.style.display = newRadio.checked ? "flex" : "none";
                    updateMisspellingToggle(linkRadio.checked ? this.selectedFiles[idx] : null);
                    updateDisplayName();
                    updateMatch();
                };

                linkSegment.onclick = () => { linkRadio.checked = true; this.choices[idx] = "link"; updateVisibility(); };
                newSegment.onclick = () => { newRadio.checked = true; this.choices[idx] = "new"; updateVisibility(); };
                ignoreSegment.onclick = () => { ignoreRadio.checked = true; this.choices[idx] = "ignore"; updateVisibility(); };

                updateVisibility();

                if (this.runNote) {
                    this.addFeedback(nameRow, "Feedback on " + entitySel.entityWithFileCandidates.entity.canonicalName,
                        entitySel.reviewNote ?? "", (value) => { entitySel.reviewNote = value; });
                }
            }
        }

        // One shared explanation of the link-text button, opened from the footer, instead of an icon per row.
        const displayHelp = contentEl.createEl("p", {
            cls: "transcription-feedback-help resolve-entity-display-help",
            attr: { id: DISPLAY_HELP_ID },
            text: DISPLAY_HELP,
        });
        displayHelp.hidden = true;

        const note = this.runNote;
        const controls = contentEl.createDiv("resolve-entity-controls");
        const helpButton = controls.createEl("button", {
            cls: "clickable-icon transcription-feedback-info resolve-entity-display-help-button",
            attr: { type: "button", "aria-label": "How link text works", title: "How link text works",
                "aria-expanded": "false", "aria-controls": DISPLAY_HELP_ID },
        });
        setIcon(helpButton, "info");
        helpButton.addEventListener("click", () => {
            displayHelp.hidden = !displayHelp.hidden;
            helpButton.setAttribute("aria-expanded", String(!displayHelp.hidden));
        });
        if (note) {
            this.addFeedback(controls, "Feedback on this run", note.value,
                (value) => { note.value = value; });
        }

        if (this.batchReviewLabel) {
            controls.createSpan({ text: this.batchReviewLabel, cls: "resolve-entity-batch-progress" });
        }

        const applyBtn = controls.createEl("button", { text: "Apply" });
        applyBtn.type = "submit";

        form.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !(e.target instanceof HTMLElement && e.target.closest("textarea, button"))) {
                e.preventDefault();
                applyBtn.click();
            }
        });

        applyBtn.onclick = (e) => {
            e.preventDefault();
            this.handleApply(form);
        };
    }

    /**
     * One quiet line saying which name on the suggested note matched the transcript, shown only
     * when the note still has that name (a reliable trace). A title or alias is shown while the
     * suggestion is linked and only if it differs from what was transcribed. A saved misspelling is
     * always shown, with Remove: a pending choice, undone with Keep, applied only with Apply and
     * kept when the review is paused. Returns an update function for choice changes.
     */
    private renderMatch(row: HTMLElement, entitySel: EntityFileSelection, idx: number, linksSuggestion: () => boolean): () => void {
        const match = entitySel.suggestionMatch;
        const file = match && this.allFiles.find((f) => f.file.path === match.path)?.file;
        const note = file ? this.utilsEngine.enrichFile(file) : undefined;
        const kind = match && note
            ? matchedNameKind(match.name, { basename: note.file.basename, aliases: note.aliases, misspellings: note.misspellings })
            : undefined;
        // A removal restored from a paused review only stands if the misspelling is still there.
        if (kind !== "misspelling" || this.removals[idx]?.path !== match?.path) this.removals[idx] = undefined;

        const spoken = entitySel.entityWithFileCandidates.entity.occurrences.map((o) => o.displayName.toLowerCase());
        const update = () => {
            row.empty();
            const show = kind === "misspelling" || (kind !== undefined && linksSuggestion() && !spoken.includes(match!.name.toLowerCase()));
            row.hidden = !show;
            if (!show || !match || !note) return;

            if (kind !== "misspelling") {
                row.appendText(`Matched ${kind === "title" ? "title" : "alias"} `);
                row.createSpan({ text: `“${match.name}”`, cls: "resolve-entity-match-name" });
                return;
            }

            const pending = this.removals[idx] !== undefined;
            row.toggleClass("is-pending-removal", pending);
            const noteName = note.file.basename;
            row.appendText(pending ? "Saved misspelling " : "Matched saved misspelling ");
            row.createSpan({ text: match.name, cls: "resolve-entity-misspelling-chip" });
            row.appendText(pending ? ` will be removed from ${noteName} when you apply` : ` on ${noteName}`);
            const action = row.createEl("button", {
                text: pending ? "Keep" : "Remove",
                cls: "resolve-entity-match-action",
                attr: {
                    type: "button",
                    "aria-label": pending
                        ? `Keep saved misspelling “${match.name}” on ${noteName}`
                        : `Remove saved misspelling “${match.name}” from ${noteName} when you apply`,
                },
            });
            action.onclick = (e) => {
                e.preventDefault();
                this.removals[idx] = pending ? undefined : { path: match.path, name: match.name };
                // Re-render this row only, then return focus to its button for keyboard users.
                update();
                row.querySelector<HTMLButtonElement>(".resolve-entity-match-action")?.focus({ preventScroll: true });
            };
        };
        return update;
    }

    /**
     * Fills the context panel. Level -1 shows the short excerpts; More context then shows the whole
     * paragraphs that mention the entity (level 0) and one more paragraph on each side per step,
     * with repeated mentions merged into one passage. Returns a function that resets to the excerpts.
     */
    private renderContext(panel: HTMLElement, entitySel: EntityFileSelection): () => void {
        const entity = entitySel.entityWithFileCandidates.entity;
        const fullRadius = this.taggedText ? fullContextRadius(this.taggedText, entity) : -1;
        const body = panel.createDiv("resolve-entity-context-body");
        const actions = panel.createDiv("resolve-entity-context-actions");
        const less = actions.createEl("button", { text: "Less context", cls: "resolve-entity-context-step", attr: { type: "button" } });
        const more = actions.createEl("button", { text: "More context", cls: "resolve-entity-context-step", attr: { type: "button" } });
        let level = -1;

        const addSegments = (el: HTMLElement, segments: ContextSegment[]) => {
            for (const s of segments) {
                if (s.mention) el.createEl("strong", { text: s.text });
                else el.appendText(s.text);
            }
        };
        const draw = () => {
            body.empty();
            panel.toggleClass("is-expanded", level >= 0);
            if (level < 0 || !this.taggedText) {
                for (const occ of entity.occurrences) {
                    addSegments(body.createDiv("resolve-entity-context-excerpt"), excerptSegments(occ.sentence, occ.displayName));
                }
            } else {
                surroundingContext(this.taggedText, entity, level).forEach((passage, i) => {
                    if (i > 0) body.createDiv({ cls: "resolve-entity-context-gap", text: "…", attr: { "aria-hidden": "true" } });
                    for (const paragraph of passage) {
                        addSegments(body.createDiv(paragraph.heading ? "resolve-entity-context-heading" : "resolve-entity-context-paragraph"), paragraph.segments);
                    }
                });
            }
            less.hidden = level < 0;
            more.hidden = fullRadius < 0 || level >= fullRadius;
            actions.hidden = less.hidden && more.hidden;
        };
        // Keep focus on a step button that is still there after redrawing.
        const step = (delta: number, from: HTMLButtonElement) => {
            level += delta;
            draw();
            (from.hidden ? (from === more ? less : more) : from).focus({ preventScroll: true });
        };
        more.onclick = (e) => { e.preventDefault(); step(1, more); };
        less.onclick = (e) => { e.preventDefault(); step(-1, less); };

        return () => { level = -1; draw(); };
    }

    private addFeedback(
        buttonParent: HTMLElement, label: string,
        value: string, onInput: (value: string) => void,
    ): void {
        const button = buttonParent.createEl("button", {
            cls: "clickable-icon transcription-feedback",
            attr: { type: "button", "aria-label": label, title: label, "aria-haspopup": "dialog" },
        });
        setIcon(button, "message-square-warning");
        if (!button.querySelector("svg")) setIcon(button, "message-square-exclamation-point");
        // Older Obsidian releases bundle a smaller Lucide set.
        if (!button.querySelector("svg")) {
            setIcon(button, "message-square");
            button.querySelector("svg")?.createSvg("path", { attr: { d: "M12 7v5m0 3h.01" } });
        }
        const updateIndicator = () => button.classList.toggle("has-feedback", Boolean(value.trim()));
        updateIndicator();
        button.addEventListener("click", () => {
            new FeedbackModal(this.app, label, value, (next) => {
                value = next;
                onInput(next);
                updateIndicator();
            }, button).open();
        });
    }

    private handleApply(form: HTMLFormElement): void {
        this.isApplying = true;

        this.selections.forEach((current, idx) => {
            const choice = (form.querySelector(`input[name='choice-${idx}']:checked`) as HTMLInputElement)?.value;

            current.selectedFile = undefined;
            current.newFile = undefined;
            current.wasManuallyResolved = true;
            current.displayChoice = choice === "link" ? this.displayChoices[idx] : undefined;
            current.reviewChoice = choice === "link" || choice === "new" ? choice : "ignore";
            current.removeMisspelling = this.removals[idx];

            if (choice === "new") {
                const name = this.newFileComponents[idx]?.getValue().trim();
                if (name) {
                    const alias = this.newFileAliasComponents[idx]?.getValue().trim() || undefined;
                    current.newFile = { baseName: name, ...(alias ? { aliases: [alias] } : {}) };
                }
            } else if (choice === "link") {
                const selected = this.selectedFiles[idx];
                if (selected) {
                    current.selectedFile = this.utilsEngine.enrichFile(selected);
                }
                current.addMisspelling = this.misspellingToggles[idx] ?? undefined;
            }
        });

        this.onComplete(this.selections);
        this.close();
    }
}

class FeedbackModal extends Modal {
    private viewport: VisualViewport | null = null;

    constructor(app: App, private label: string, private value: string,
                private onInput: (value: string) => void, private trigger: HTMLElement) {
        super(app);
        this.modalEl.addClass("transcription-feedback-modal");
    }

    private fitViewport = (): void => {
        if (!this.viewport) return;
        this.modalEl.style.setProperty("--feedback-visible-height", this.viewport.height + "px");
        this.modalEl.style.setProperty("--feedback-visible-top", this.viewport.offsetTop + "px");
    };

    onOpen(): void {
        this.titleEl.setText(this.label);
        const info = this.titleEl.createEl("button", {
            cls: "clickable-icon transcription-feedback-info",
            attr: { type: "button", "aria-label": "How feedback is used", "aria-expanded": "false" },
        });
        setIcon(info, "info");
        const help = this.contentEl.createEl("p", {
            cls: "transcription-feedback-help",
            text: "Your feedback is saved in this run’s log in your vault so you can review what went wrong and improve future transcriptions.",
        });
        help.hidden = true;
        info.addEventListener("click", () => {
            help.hidden = !help.hidden;
            info.setAttribute("aria-expanded", String(!help.hidden));
        });
        this.viewport = this.modalEl.ownerDocument.defaultView?.visualViewport ?? null;
        this.fitViewport();
        this.viewport?.addEventListener("resize", this.fitViewport);
        this.viewport?.addEventListener("scroll", this.fitViewport);

        const field = this.contentEl.createEl("textarea", {
            cls: "transcription-feedback-field",
            attr: { rows: "3", "aria-label": this.label },
        });
        field.value = this.value;
        field.addEventListener("input", () => this.onInput(field.value));
        const done = this.contentEl.createEl("button", { text: "Done", attr: { type: "button" } });
        done.addEventListener("click", () => this.close());
        field.focus({ preventScroll: true });
        field.setSelectionRange(field.value.length, field.value.length);
    }

    onClose(): void {
        this.viewport?.removeEventListener("resize", this.fitViewport);
        this.viewport?.removeEventListener("scroll", this.fitViewport);
        this.trigger.focus({ preventScroll: true });
    }
}

class FileSuggestModal extends FuzzySuggestModal<TFile> {
    onChoose: (file: TFile) => void = () => {};
    private candidateFilePaths: Set<string>;

    constructor(
        app: App,
        private files: TFile[],
        private initialSelection: TFile | null,
        candidateFiles: TFile[] = [],
        private fileTypeTags: Map<string, string[]> = new Map(),
    ) {
        super(app);
        this.candidateFilePaths = new Set(candidateFiles.map((file) => file.path));
    }

    getItems(): TFile[] {
        return this.files;
    }

    getItemText(item: TFile): string {
        return item.basename;
    }

    onOpen(): void {
        super.onOpen();
        if (this.initialSelection) {
            this.inputEl.value = this.initialSelection.basename;
        }
    }

    renderSuggestion(fuzzyMatch: FuzzyMatch<TFile>, el: HTMLElement): void {
        el.addClass("file-suggest-row");

        const textWrapper = el.createDiv("file-suggest-text");
        super.renderSuggestion(fuzzyMatch, textWrapper);

        if (this.candidateFilePaths.has(fuzzyMatch.item.path)) {
            el.addClass("is-candidate");
        }

        const types = this.fileTypeTags.get(fuzzyMatch.item.path);
        if (types && types.length > 0) {
            const badgeContainer = el.createDiv("file-suggest-badges");
            for (const type of types) {
                badgeContainer.createEl("span", { text: type, cls: "resolve-entity-badge" });
            }
        }
    }

    onChooseItem(item: TFile, evt: MouseEvent | KeyboardEvent): void {
        this.onChoose(item);
    }
}
