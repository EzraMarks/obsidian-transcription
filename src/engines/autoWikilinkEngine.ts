import { SerialQueue } from "../serialQueue";
import { TFile, Vault, App, Notice } from "obsidian";
import { TranscriptionSettings } from "src/settings";
import { StatusBar } from "../status";
import levenshtein from "js-levenshtein";
import { z } from "zod";

import { BacklinkEngine, BacklinkEntry, BacklinksArrayDict } from "./backlinkEngine";
import { EnrichedFile, UtilsEngine } from "./utilsEngine";
import { extractSentence, findNearestHeading, getPhoneticEncoding, PhoneticEncoding, PhoneticMatch } from "../utils";
import { ResolveEntityModal } from "src/resolveEntityModal";
import { SelectionConfidence } from "./selectionConfidence";
import { classifyLinkDecision, recorderFor } from "../runLog";
import type { ModelCallRecorder, ReviewChoice, RunLog, StepLog } from "../runLog";

import { MatchStrategy } from "src/pipelineDefinition";
import { removeSavedMisspelling, restoredPathAndName, uniqueRemovals } from "../linkReview";
import type { MisspellingRemoval, SuggestionMatch } from "../linkReview";
import { candidateDetails, candidateSelectionSystemPrompt, candidateSelectionUserPrompt, describeMatchedName } from "./candidateSelectionPrompt";

/** An entity type with its associated candidate files */
export interface EntityTypeConfig {
    type: string; // e.g. "person"
    description?: string; // optional clarification of what counts as this type
    matchStrategy: MatchStrategy; // "phonetic" for names, "semantic" for descriptive titles
    files: TFile[]; // e.g. all person files in the vault
}

/** One sentence in which the entity appears */
export interface EntityOccurrence {
    header: string | null | undefined;
    displayName: string;
    sentence: string;
}

/** A single proper-noun (grouped across variants) and all its mentions */
export interface ExtractedEntity {
    canonicalName: string;
    type: string;
    occurrences: EntityOccurrence[];
}

/** Entity tagging model when a step sets no `tagging_model`. */
export const DEFAULT_TAGGING_MODEL = "gpt-6-luna";

/** Use provider defaults for overrides that need different sampling or reasoning settings. */
export function taggingRequestOptions(model: string): { model: string; temperature?: number; reasoningEffort?: "none" } {
    if (model === DEFAULT_TAGGING_MODEL || model.startsWith(DEFAULT_TAGGING_MODEL + "-")) return { model, reasoningEffort: "none" };
    if (model === "gpt-4.1") return { model, temperature: 0 };
    return { model };
}

/**
 * True if removing the tags the linker understands gives back the input (ignoring the outer
 * whitespace the API client trims). Changed words, dropped audio-gap tags, or tags the linker
 * would leave as raw markup all fail.
 */
export function taggingPreservedText(input: string, tagged: string): boolean {
    return tagged.replace(/<entity id="(.*?)" type="(.*?)">(.*?)<\/entity>/g, "$3").trim() === input.trim();
}

function logFile({ file, aliases, misspellings, phoneticEncodings }: EnrichedFile) {
    return { path: file.path, basename: file.basename, modifiedAt: file.stat.mtime, aliases, misspellings, phoneticEncodings };
}

export interface NewFile {
    baseName: string;
    aliases?: string[];
    misspellings?: string[];
}

/** A candidate match between an ExtractedEntity and a file */
export interface FileCandidate {
    enrichedFile: EnrichedFile;
    /** Present for phonetic candidates; absent for semantic candidates */
    matchedPhoneticEncoding?: PhoneticMatch;
}

interface SelectionCandidateContext extends FileCandidate {
    candidateId: string;
    backlinkCount: number;
    daysSinceLastBacklinkEdit: number;
    dateLastModified: string;
    sampleOccurrences: EntityOccurrence[];
    bodyPreview: string;
}

/** All matching file candidates for one entity */
export interface ExtractedEntityWithFileCandidates {
    /** The extracted entity */
    entity: ExtractedEntity;
    /** List of possible file matches */
    candidates: FileCandidate[];
}


export type LinkDisplayChoice =
    | { kind: "automatic"; fallback?: string }
    | { kind: "transcript" }
    | { kind: "name" | "new-alias"; name: string };

/** The extracted entity being matched and the chosen file */
export interface EntityFileSelection {
    entityWithFileCandidates: ExtractedEntityWithFileCandidates;
    selectedFile?: EnrichedFile;
    newFile?: NewFile;
    wasManuallyResolved?: boolean;
    confidence: SelectionConfidence;
    /** Whether to add the transcribed name as a misspelling on the linked file. Undefined = use default (true). */
    addMisspelling?: boolean;
    displayChoice?: LinkDisplayChoice;
    /** Explicit human choice from the review dialog (set on apply, or restored on resume). */
    reviewChoice?: ReviewChoice;
    reviewNote?: string;
    /** The suggested note and which of its names matched the transcript (phonetic matches only). */
    suggestionMatch?: SuggestionMatch;
    /** A saved misspelling the reviewer chose to remove; applied only with the rest of the review. */
    removeMisspelling?: MisspellingRemoval;
}

export type LoggedSuggestion = {
    entity: ExtractedEntity;
    candidates: { path: string }[];
    suggestedPath?: string;
    confidence: SelectionConfidence;
};

const entityKey = (entity: { canonicalName: string; type: string }) => `${entity.canonicalName}|||${entity.type}`;

/**
 * One row per entity: the tagger's data, candidates, the initial machine suggestion and the
 * final human choice and optional feedback.
 */
export function buildLinkDecisions(selections: EntityFileSelection[], suggestions: LoggedSuggestion[]) {
    const suggestionByKey = new Map(suggestions.map((s) => [entityKey(s.entity), s]));
    return selections.map((selection) => {
        const entity = selection.entityWithFileCandidates.entity;
        const suggestion = suggestionByKey.get(entityKey(entity));
        const choice: ReviewChoice = selection.reviewChoice
            ?? (selection.newFile ? "new" : selection.selectedFile ? "link" : "ignore");
        const chosenPath = choice === "link" ? selection.selectedFile?.file.path : undefined;
        return {
            entity: entity.canonicalName,
            type: entity.type,
            surfaceForms: [...new Set(entity.occurrences.map((o) => o.displayName))],
            candidatePaths: suggestion
                ? suggestion.candidates.map((c) => c.path)
                : selection.entityWithFileCandidates.candidates.map((c) => c.enrichedFile.file.path),
            suggestedPath: suggestion?.suggestedPath,
            suggestedConfidence: suggestion?.confidence ?? selection.confidence,
            choice,
            reviewNote: selection.reviewNote?.trim() || undefined,
            chosenPath,
            newFile: choice === "new" ? selection.newFile : undefined,
            displayChoice: selection.displayChoice,
            addMisspelling: selection.addMisspelling,
            ...(selection.removeMisspelling ? { removedMisspelling: selection.removeMisspelling } : {}),
            ...classifyLinkDecision({ suggestedPath: suggestion?.suggestedPath, choice, chosenPath }),
        };
    });
}

export class UserCancelledError extends Error {
    constructor() {
        super("User cancelled");
        this.name = "UserCancelledError";
    }
}

export interface SuspendedSelection {
    entity: ExtractedEntity;
    candidatePaths: string[];
    confidence: SelectionConfidence;
    userChoice: ReviewChoice;
    reviewNote?: string;
    chosenFilePath?: string;
    newFileName?: string;
    addMisspelling?: boolean;
    displayChoice?: LinkDisplayChoice;
    newFileAlias?: string;
    /** Absent in review state saved by older versions. */
    suggestionMatch?: SuggestionMatch;
    removeMisspelling?: MisspellingRemoval;
}

export type BatchReviewLabel = () => string;

/**
 * The unclear-audio summary shown at the top of the entity review. The review sets `shown` when it
 * renders, so the pipeline knows not to repeat it as a notice.
 */
export interface AudioNotice {
    text: string;
    shown: boolean;
}

export interface SuspendedPipelineState {
    runLog?: RunLog;
    parentFilePath: string;
    audioFilePath?: string;
    batchReviewLabel?: BatchReviewLabel;
    pipelineFilePath: string;
    autoWikilinkStepName: string;
    taggedText: string;
    selections: SuspendedSelection[];
    fileTypeTags: Record<string, string[]>;
    scopedContext: Record<string, string>;
    /** Gap-marker placeholders from the unclear-audio check, restored in the final text. */
    audioMarkers?: Record<string, string>;
    /** Unclear-audio summary lines, shown again when the review is resumed. */
    audioNotes?: string[];
    speakerTranscript?: import("./speakerAttribution").SpeakerTranscript;
    suspendedAt: number;
}

export class UserSuspendedError extends Error {
    /** Attached by pipelineEngine.runPipeline when it catches this error */
    scopedContext?: Record<string, string>;
    audioMarkers?: Record<string, string>;
    audioNotes?: string[];
    speakerTranscript?: import("./speakerAttribution").SpeakerTranscript;
    stepName?: string;
    fileTypeTags?: Record<string, string[]>;

    constructor(
        public readonly taggedText: string,
        public readonly selections: SuspendedSelection[],
    ) {
        super("User suspended pipeline");
        this.name = "UserSuspendedError";
    }
}

/**
 * Finds the best matching phonetic encoding from a list of candidates.
 * By default:
 *   - Only considers candidates with the same soundex encoding
 *   - Requires at least one metaphone encoding within a Levenshtein distance of maxMetaphoneDistance
 *   - Prefers the closest metaphone match, breaking ties by display name similarity
 */
function findBestPhoneticEncodingMatch(
    targetEncoding: PhoneticEncoding,
    candidateEncodings: PhoneticEncoding[],
    maxMetaphoneDistance: number = 1,
    maxSoundexDistance: number = 0,
): PhoneticMatch | undefined {
    let bestMatch: PhoneticMatch | undefined;

    for (const candidate of candidateEncodings) {
        const soundexDistance = levenshtein(targetEncoding.soundexEncoding, candidate.soundexEncoding);

        if (soundexDistance > maxSoundexDistance) continue;

        // Compare all metaphone encodings between target and candidate
        for (const targetMetaphone of targetEncoding.metaphoneEncodings) {
            for (const candidateMetaphone of candidate.metaphoneEncodings) {
                const metaphoneDistance = levenshtein(targetMetaphone, candidateMetaphone);

                if (metaphoneDistance > maxMetaphoneDistance) continue;

                // Also compare the display names for tie-breaking
                const displayNameDistance = levenshtein(targetEncoding.displayName, candidate.displayName);

                const isBetterMatch =
                    !bestMatch ||
                    metaphoneDistance < bestMatch.phoneticDistance ||
                    (metaphoneDistance === bestMatch.phoneticDistance &&
                        displayNameDistance < bestMatch.displayNameDistance);

                if (isBetterMatch) {
                    bestMatch = {
                        candidateEncoding: candidate,
                        targetEncoding,
                        phoneticDistance: metaphoneDistance,
                        displayNameDistance,
                    };
                }
            }
        }
    }

    return bestMatch;
}

/**
 * Attempts to correct a raw display name using phonetic matching against a list of known display names.
 * Returns the best matching display name, or null if no match is found.
 *
 * Soundex is intentionally skipped (maxSoundexDistance = MAX_SAFE_INTEGER) — it's too strict for
 * single-name phonetic variants (e.g. "Cole" vs "Nicole", soundex C400 vs N240).
 * Metaphone distance ≤ 2 is the sole gate.
 */
export function tryCorrectSpelling(rawDisplayName: string, displayNames: string[]): string | null {
    const bestMatch = findBestPhoneticEncodingMatch(
        getPhoneticEncoding(rawDisplayName),
        displayNames.map((str) => getPhoneticEncoding(str)),
        2,
        Number.MAX_SAFE_INTEGER,
    );
    return bestMatch?.candidateEncoding?.displayName ?? null;
}

export function resolveAutomaticDisplayName(surfaceText: string, displayNames: string[], fallback?: string): string {
    return tryCorrectSpelling(surfaceText, displayNames) ?? fallback ?? surfaceText;
}

/**
 * The name on the suggested note that made it a candidate, from the phonetic match. Undefined for
 * no suggestion or a semantic match, where no single name is responsible.
 */
export function suggestionMatchFor(selectedFile: EnrichedFile | undefined, candidates: FileCandidate[]): SuggestionMatch | undefined {
    if (!selectedFile) return undefined;
    const path = selectedFile.file.path;
    const name = candidates.find((c) => c.enrichedFile.file.path === path)?.matchedPhoneticEncoding?.candidateEncoding.displayName;
    return name ? { path, name } : undefined;
}

export class AutoWikilinkEngine {
    private readonly utilsEngine: UtilsEngine;
    private readonly backlinkEngine: BacklinkEngine;
    constructor(
        private readonly settings: TranscriptionSettings,
        private readonly vault: Vault,
        private readonly statusBar: StatusBar | null,
        private readonly app: App,
        private readonly reviews = new SerialQueue(),
    ) {
        this.utilsEngine = new UtilsEngine(settings, vault, app);
        this.backlinkEngine = new BacklinkEngine(settings, vault, app, this.utilsEngine);
    }

    /** Max candidates per LLM name-narrowing batch for semantic types. */
    private static readonly SEMANTIC_BATCH_SIZE = 300;

    /** Max number of LLM narrowing batches. Pools larger than BATCH_SIZE * MAX_BATCHES are trimmed by recency. */
    private static readonly SEMANTIC_MAX_BATCHES = 2;

    /** Main entry point: applies auto-wikilinks to the given text */
    async applyAutoWikilink(input: string, entityTypes: EntityTypeConfig[], runLog?: RunLog, loggedStep?: StepLog, signal?: AbortSignal, batchReviewLabel?: BatchReviewLabel, audioNotice?: AudioNotice, options: { taggingModel?: string; onReviewReady?: () => Promise<void> } = {}): Promise<string> {
        const record = recorderFor(loggedStep);

        // Tag all entity types in one LLM call. The tagger may only add tags: if removing them does not
        // give back the input, its text is discarded so the journal keeps the transcript as written.
        const taggedText = await this.generateTaggedText(input, entityTypes, record, options.taggingModel);
        if (!taggingPreservedText(input, taggedText)) {
            if (loggedStep) loggedStep.details = { ...loggedStep.details, taggingRejected: "text_changed" };
            new Notice("Entity tagging changed the transcript text, so no links were added for this entry.", 10 * 1000);
            return input;
        }

        // Extract entities from the tagged text (each entity now carries its type).
        // The tagger's exact prompts and raw response are in loggedStep.modelCalls (purpose "entity_tagging").
        const extractedEntities = this.parseTaggedEntitiesFromText(taggedText);
        if (loggedStep) loggedStep.details = { ...loggedStep.details, taggedText, extractedEntities };

        // Build enriched file pools per type
        const enrichedFilesByType = new Map<string, EnrichedFile[]>();
        for (const et of entityTypes) {
            enrichedFilesByType.set(et.type, et.files.map((f) => this.utilsEngine.enrichFile(f)));
        }

        // All enriched files combined (for the modal's file picker)
        const allEnrichedFiles = [...new Map(
            [...enrichedFilesByType.values()].flat().map((f) => [f.file.path, f])
        ).values()];

        // Build file-path → entity types map so the modal can show type badges
        const fileTypeTags = new Map<string, string[]>();
        for (const [type, files] of enrichedFilesByType) {
            for (const f of files) {
                const existing = fileTypeTags.get(f.file.path) ?? [];
                existing.push(type);
                fileTypeTags.set(f.file.path, existing);
            }
        }

        // Build a lookup from type name to its config (for matchStrategy access)
        const typeConfigByName = new Map(entityTypes.map((et) => [et.type, et]));

        // Build candidates per entity using the appropriate strategy:
        //
        // PHONETIC: Phonetic pre-filter → final selection LLM
        // SEMANTIC: Load all → batched LLM name-narrowing (chunked if large) → final selection LLM

        const entitiesWithMeta = await Promise.all(
            extractedEntities.map(async (entity) => {
                const pool = enrichedFilesByType.get(entity.type) ?? [];
                const config = typeConfigByName.get(entity.type);
                const isSemantic = config?.matchStrategy === "semantic";

                const candidates: FileCandidate[] = isSemantic
                    ? pool.map((f) => ({ enrichedFile: f }))
                    : await this.getFileCandidates(entity, pool);

                return { entity, candidates, needsLlmNarrowing: isSemantic };
            }),
        );

        if (loggedStep?.details) {
            loggedStep.details.candidatePools = Object.fromEntries(
                Array.from(enrichedFilesByType, ([type, files]) => [type, files.map(logFile)]),
            );
        }

        // LLM-narrow entities that need it (batched per type since they share a candidate pool)
        const narrowedByEntity = new Map<string, FileCandidate[]>();

        const toNarrowByType = new Map<string, typeof entitiesWithMeta>();
        for (const item of entitiesWithMeta) {
            if (item.needsLlmNarrowing && item.candidates.length > 0) {
                const group = toNarrowByType.get(item.entity.type) ?? [];
                group.push(item);
                toNarrowByType.set(item.entity.type, group);
            }
        }

        for (const [type, items] of toNarrowByType) {
            const sharedCandidates = enrichedFilesByType.get(type)!.map((f) => ({ enrichedFile: f }));
            const batchResult = await this.narrowDownCandidatesBatched(
                items.map((i) => i.entity),
                sharedCandidates,
                record,
            );
            for (const [name, narrowed] of batchResult) {
                narrowedByEntity.set(`${name}|||${type}`, narrowed);
            }
        }

        // Build selections: use narrowed candidates if LLM-narrowed, otherwise use phonetic pre-filtered candidates directly
        const selections: EntityFileSelection[] = await Promise.all(
            entitiesWithMeta.map(async (item) => {
                const candidates = item.needsLlmNarrowing
                    ? narrowedByEntity.get(`${item.entity.canonicalName}|||${item.entity.type}`) ?? []
                    : item.candidates;

                const entityWithFileCandidates: ExtractedEntityWithFileCandidates = {
                    entity: item.entity,
                    candidates,
                };

                const { selectedFile, confidence } = await this.selectFromNarrowed(
                    item.entity, candidates, item.needsLlmNarrowing ? "semantic" : "phonetic", record);

                return { entityWithFileCandidates, selectedFile, confidence, suggestionMatch: suggestionMatchFor(selectedFile, candidates) };
            }),
        );

        if (loggedStep?.details) {
            // Initial machine suggestion per entity, kept unchanged through pause/resume.
            loggedStep.details.suggestions = selections.map((selection) => ({
                entity: selection.entityWithFileCandidates.entity,
                candidates: selection.entityWithFileCandidates.candidates.map(candidate => ({
                    path: candidate.enrichedFile.file.path,
                    matchedPhoneticEncoding: candidate.matchedPhoneticEncoding,
                })),
                suggestedPath: selection.selectedFile?.file.path,
                confidence: selection.confidence,
            }));
        }
        await runLog?.save();
        if (selections.length && !signal?.aborted) await options.onReviewReady?.();
        const finalSelections = await this.reviews.run(() => this.logReview(loggedStep, () => this.openResolveModal(
            selections, allEnrichedFiles, fileTypeTags, taggedText, runLog, signal, batchReviewLabel, audioNotice,
        )));

        // Persist the reviewer's name changes: removed misspellings first, then new misspellings and aliases.
        await this.removeMisspellingsFromSelections(finalSelections);
        await this.updateMisspellingsFromSelections(finalSelections);
        await this.persistNewAliases(finalSelections);

        // Replace text with links
        const output = this.applyLinksToText(taggedText, finalSelections);
        return output;
    }

    /**
     * Re-open the wikilink dialog from a saved suspended state, with fresh vault data.
     * Returns the final linked text, or throws UserCancelledError / UserSuspendedError.
     */
    async resumeAutoWikilink(state: SuspendedPipelineState, loggedStep?: StepLog, signal?: AbortSignal, audioNotice?: AudioNotice): Promise<string> {
        // Rebuild allEnrichedFiles from live vault so newly-created notes appear
        const allEnrichedFiles = this.app.vault
            .getMarkdownFiles()
            .map((f) => this.utilsEngine.enrichFile(f));

        const fileTypeTags = new Map<string, string[]>(Object.entries(state.fileTypeTags));

        // Re-hydrate EntityFileSelection[] from saved state
        const selections: EntityFileSelection[] = state.selections.map((saved) => {
            const candidates: FileCandidate[] = saved.candidatePaths
                .map((p) => this.app.vault.getFileByPath(p))
                .filter((f): f is TFile => f !== null)
                .map((f) => ({ enrichedFile: this.utilsEngine.enrichFile(f) }));

            let selectedFile: EnrichedFile | undefined;
            if (saved.userChoice === "link" && saved.chosenFilePath) {
                const f = this.app.vault.getFileByPath(saved.chosenFilePath);
                if (f) selectedFile = this.utilsEngine.enrichFile(f);
            }

            const newFile: NewFile | undefined =
                saved.userChoice === "new" && saved.newFileName
                    ? {
                        baseName: saved.newFileName,
                        ...(saved.newFileAlias ? { aliases: [saved.newFileAlias] } : {}),
                    }
                    : undefined;

            return {
                entityWithFileCandidates: { entity: saved.entity, candidates },
                selectedFile,
                newFile,
                confidence: saved.confidence,
                addMisspelling: saved.addMisspelling,
                displayChoice: saved.displayChoice,
                reviewChoice: saved.userChoice,
                reviewNote: saved.reviewNote,
                suggestionMatch: restoredPathAndName<SuggestionMatch>(saved.suggestionMatch),
                removeMisspelling: restoredPathAndName<MisspellingRemoval>(saved.removeMisspelling),
            };
        });

        const finalSelections = await this.reviews.run(() => this.logReview(loggedStep, () => this.openResolveModal(
            selections, allEnrichedFiles, fileTypeTags, state.taggedText, state.runLog, signal, state.batchReviewLabel, audioNotice,
        )));

        await this.removeMisspellingsFromSelections(finalSelections);
        await this.updateMisspellingsFromSelections(finalSelections);
        await this.persistNewAliases(finalSelections);
        return this.applyLinksToText(state.taggedText, finalSelections);
    }

    private async logReview(
        loggedStep: StepLog | undefined, review: () => Promise<EntityFileSelection[]>,
    ): Promise<EntityFileSelection[]> {
        if (!loggedStep?.details) return review();
        const details = loggedStep.details;
        const started = performance.now();
        try {
            const selections = await review();
            details.decisions = buildLinkDecisions(
                selections, (details.suggestions as LoggedSuggestion[] | undefined) ?? [],
            );
            return selections;
        } catch (error) {
            if (error instanceof UserSuspendedError) {
                // Keep every paused snapshot; the initial suggestions stay in details.suggestions.
                const pauses = Array.isArray(details.reviewPauses) ? details.reviewPauses : [];
                details.reviewPauses = [...pauses, { at: new Date().toISOString(), choices: error.selections }];
            }
            throw error;
        } finally {
            const previousMs = typeof details.reviewDurationMs === "number" ? details.reviewDurationMs : 0;
            details.reviewDurationMs = previousMs + Math.round(performance.now() - started);
        }
    }

    private async openResolveModal(
        selections: EntityFileSelection[],
        allEnrichedFiles: EnrichedFile[],
        fileTypeTags: Map<string, string[]>,
        taggedText: string,
        runLog?: RunLog,
        signal?: AbortSignal,
        batchReviewLabel?: BatchReviewLabel,
        audioNotice?: AudioNotice,
    ): Promise<EntityFileSelection[]> {
        if (signal?.aborted) throw new UserCancelledError();
        // Nothing to review: the modal would close without resolving and hang the pipeline.
        if (selections.length === 0) return [];

        const note = runLog ? { value: runLog.note } : undefined;
        let suspendedSelections: SuspendedSelection[] | null = null;
        const finalSelections = await new Promise<EntityFileSelection[] | null>((resolve) => {
            new ResolveEntityModal(
                this.app,
                selections,
                allEnrichedFiles,
                fileTypeTags,
                this.utilsEngine,
                resolve,
                (s) => { suspendedSelections = s; resolve(null); },
                note,
                batchReviewLabel?.(),
                audioNotice,
                taggedText,
            ).open();
        });

        if (signal?.aborted) throw new UserCancelledError();
        if (runLog && note && note.value.trim() !== runLog.note) await runLog.setNote(note.value);

        if (suspendedSelections !== null) {
            const err = new UserSuspendedError(taggedText, suspendedSelections);
            err.fileTypeTags = Object.fromEntries(fileTypeTags);
            throw err;
        }

        if (finalSelections === null) throw new UserCancelledError();
        return finalSelections;
    }

    /**
     * Tag entities in the text with <entity id="Canonical Name" type="...">...</entity>
     */
    /** `model` omitted uses `DEFAULT_TAGGING_MODEL`. */
    async generateTaggedText(input: string, entityTypes: EntityTypeConfig[], record?: ModelCallRecorder, model = DEFAULT_TAGGING_MODEL): Promise<string> {
        const typeNames = entityTypes.map((et) => et.type);
        const typeList = typeNames.map((t) => `"${t}"`).join(", ");
        const typeDescriptions = entityTypes
            .map((et) => `- "${et.type}"${et.description ? `: ${et.description}` : ""}`)
            .join("\n            ");

        const systemPrompt = `
            You are an entity-tagging assistant with strong coreference resolution.
            Your task is to insert <entity> tags around every mention of the following entity types in markdown text.

            Entity types:
            ${typeDescriptions}

            Instructions:
            1. Identify every reference to any of these entity types.
            2. Wrap each mention with <entity> tags, adding:
               - \`id\`: the entity's most complete/canonical name as mentioned in the text
               - \`type\`: one of ${typeList}
            - Example (types "person" and "movie"): I watched <entity id="Inception" type="movie">Inception</entity> with <entity id="F. Scott Fitzgerald" type="person">Scott</entity>.
            3. Use coreference to group different surface forms of the same entity under one canonical id.
            4. If the same surface form refers to different entities in different parts of the text, treat them as separate entities.
            5. Do not tag pronouns (he/she/they/it) or generic references.
            6. Preserve the original text exactly — only insert <entity> tags, remove nothing.

            Return the entire markdown input with <entity> tags added and nothing else changed.
        `.trim();

        const userPrompt = `
            Tag every mention of the following entity types: ${typeList}.
            Do not tag pronouns or vague references.

            ${input}
        `.trim();

        const response = await this.utilsEngine.callOpenAI({
            systemPrompt,
            userPrompt,
            ...taggingRequestOptions(model),
            record,
            purpose: "entity_tagging",
        });

        return response;
    }

    parseTaggedEntitiesFromText(taggedText: string): ExtractedEntity[] {
        const entityRegex = /<entity id="(.*?)" type="(.*?)">(.*?)<\/entity>/g;
        const lines = taggedText.split(/\r?\n/);

        // Key: "canonicalName|||type" to keep same-name entities of different types separate
        const entities: Map<string, ExtractedEntity> = new Map();
        let currentHeader: string | undefined = undefined;

        for (const line of lines) {
            const headerMatch = line.match(/^#+ (.+)$/);
            if (headerMatch) {
                currentHeader = headerMatch[1].trim();
            }

            // If this line is a markdown header, skip entity extraction for this line
            if (/^#+ /.test(line)) {
                continue;
            }

            let match;
            while ((match = entityRegex.exec(line)) !== null) {
                const [fullMatch, canonicalName, entityType, rawText] = match;
                const col = match.index;

                const extractedSentence = extractSentence(line, col);
                const redactedSentence = this.redactTranscriptionTextForLlm(extractedSentence, fullMatch);
                const redactedHeader = currentHeader && this.redactTranscriptionTextForLlm(currentHeader);

                const occurrence: EntityOccurrence = {
                    header: redactedHeader,
                    displayName: rawText,
                    sentence: redactedSentence,
                };

                const key = `${canonicalName}|||${entityType}`;
                if (!entities.has(key)) {
                    entities.set(key, {
                        canonicalName,
                        type: entityType,
                        occurrences: [],
                    });
                }

                entities.get(key)!.occurrences.push(occurrence);
            }
        }

        return Array.from(entities.values());
    }

    /** Returns fuzzy-matched file candidates for an entity */
    private async getFileCandidates(entity: ExtractedEntity, enrichedFiles: EnrichedFile[]): Promise<FileCandidate[]> {
        // Maximum number of characters that can differ between two metaphone encodings
        const maxLevenshteinDistance = 1;

        const displayNameOccurrences = [...new Set(entity.occurrences.map((item) => item.displayName))];
        const phoneticEncodings = displayNameOccurrences.map((displayName) => getPhoneticEncoding(displayName));

        return enrichedFiles
            .map((file): FileCandidate | undefined => {
                // Find all phonetic encodings from the entity that match any encoding in the file
                const matchedEncodings = phoneticEncodings
                    .map((entityEncoding) => findBestPhoneticEncodingMatch(entityEncoding, file.phoneticEncodings))
                    .filter((it): it is PhoneticMatch => it != undefined);

                if (!matchedEncodings.length) {
                    return undefined;
                }

                // Pick the matched encoding with the lowest phonetic distance, breaking ties by longest displayName
                const bestMatch = matchedEncodings.reduce((best, current) => {
                    if (
                        current.phoneticDistance < best.phoneticDistance ||
                        (current.phoneticDistance === best.phoneticDistance &&
                            current.candidateEncoding.displayName.length > best.candidateEncoding.displayName.length)
                    ) {
                        return current;
                    }
                    return best;
                }, matchedEncodings[0]);

                return { enrichedFile: file, matchedPhoneticEncoding: bestMatch };
            })
            .filter((candidate): candidate is FileCandidate => candidate != undefined);
    }

    /** Retrieves a few examples of the context in which this file has been previously referenced */
    private async getSampleEntityOccurrences(
        enrichedFile: EnrichedFile,
        backlinks: BacklinksArrayDict,
    ): Promise<EntityOccurrence[]> {
        const backlinkEntries = this.backlinkEngine.getRandomRecentBacklinkEntries(backlinks, 3); // TODO: Add sample size to settings

        const namesToRedact = this.getMatchingNamesForFile(enrichedFile);

        const entityOccurrences: (EntityOccurrence | undefined)[] = await Promise.all(
            backlinkEntries.map((it) => {
                // Sorted by length descending because redactVaultTextForLlm expects this input order
                const sortedNamesToRedact = (
                    it.reference.displayText ? [...namesToRedact, it.reference.displayText] : [...namesToRedact]
                ).sort((a, b) => b.length - a.length);
                return this.getEntityOccurrence(it, sortedNamesToRedact);
            }),
        );
        return entityOccurrences.filter((it): it is EntityOccurrence => it != undefined);
    }

    private async getEntityOccurrence(
        backlinkEntry: BacklinkEntry,
        sortedNamesToRedact: string[],
    ): Promise<EntityOccurrence | undefined> {
        const { sourcePath, reference } = backlinkEntry;
        const file = this.utilsEngine.getFileOrThrow(sourcePath);
        const content = await this.app.vault.cachedRead(file);
        const lines = content.split("\n");

        // only handle in-body links with position data
        if ("position" in reference && reference.position) {
            const { line: lineNum, col } = reference.position.start;
            const lineText = lines[lineNum] || "";

            const header = findNearestHeading(lines, lineNum);
            const redactedHeader = header && this.redactVaultTextForLlm(header, sortedNamesToRedact);
            const extractedSentence = extractSentence(lineText, col).trim();
            const redactedSentence = this.redactVaultTextForLlm(extractedSentence, sortedNamesToRedact);
            const displayName = backlinkEntry.reference.displayText ?? backlinkEntry.reference.link;

            return {
                header: redactedHeader,
                displayName,
                sentence: redactedSentence,
            };
        }

        return undefined;
    }

    /** Gets the first few lines of the file contents */
    private async getBodyPreview(file: TFile): Promise<string> {
        const content = await this.vault.cachedRead(file);

        // Strip YAML frontmatter if present
        const body = content.replace(/^---\s*[\s\S]*?\n---\s*/, "").trimStart();

        const preview = body.length <= 400 ? body : body.slice(0, 400) + "...";
        return preview;
    }


    /**
     * Batched LLM name-narrowing: given multiple entities sharing a candidate pool,
     * narrows each entity's candidates via LLM. If the pool exceeds
     * SEMANTIC_BATCH_SIZE * SEMANTIC_MAX_BATCHES, it is trimmed to the most recently
     * modified files. Remaining candidates are chunked into batches.
     */
    private async narrowDownCandidatesBatched(
        entities: ExtractedEntity[],
        candidates: FileCandidate[],
        record?: ModelCallRecorder,
    ): Promise<Map<string, FileCandidate[]>> {
        if (entities.length === 0 || candidates.length === 0) {
            return new Map(entities.map((e) => [e.canonicalName, []]));
        }

        const maxCandidates = AutoWikilinkEngine.SEMANTIC_BATCH_SIZE * AutoWikilinkEngine.SEMANTIC_MAX_BATCHES;

        // Trim to most recently modified files if pool is too large
        if (candidates.length > maxCandidates) {
            console.log(`Semantic pool has ${candidates.length} candidates — trimming to ${maxCandidates} most recent`);
            candidates = [...candidates]
                .sort((a, b) =>
                    this.getLastModifiedDate(b.enrichedFile.file).localeCompare(this.getLastModifiedDate(a.enrichedFile.file)),
                )
                .slice(0, maxCandidates);
        }

        // If the candidate pool fits in one batch, send it directly
        if (candidates.length <= AutoWikilinkEngine.SEMANTIC_BATCH_SIZE) {
            return this.narrowDownCandidatesSingleBatch(entities, candidates, record);
        }

        // Chunk candidates into batches and union the results across batches
        const chunks: FileCandidate[][] = [];
        for (let i = 0; i < candidates.length; i += AutoWikilinkEngine.SEMANTIC_BATCH_SIZE) {
            chunks.push(candidates.slice(i, i + AutoWikilinkEngine.SEMANTIC_BATCH_SIZE));
        }

        console.log(`Narrowing ${candidates.length} candidates in ${chunks.length} batches for ${entities.length} entities`);

        const batchResults = await Promise.all(
            chunks.map((chunk) => this.narrowDownCandidatesSingleBatch(entities, chunk, record)),
        );

        // Union: for each entity, combine matches from all batches (deduplicated by file path)
        const resultMap = new Map<string, FileCandidate[]>();
        for (const entity of entities) {
            const seen = new Set<string>();
            const combined: FileCandidate[] = [];
            for (const batchResult of batchResults) {
                const matches = batchResult.get(entity.canonicalName) ?? [];
                for (const match of matches) {
                    if (!seen.has(match.enrichedFile.file.path)) {
                        seen.add(match.enrichedFile.file.path);
                        combined.push(match);
                    }
                }
            }
            resultMap.set(entity.canonicalName, combined);
        }
        return resultMap;
    }

    /**
     * Single-batch LLM name-narrowing. Sends all entities and candidates in one LLM call.
     */
    private async narrowDownCandidatesSingleBatch(
        entities: ExtractedEntity[],
        candidates: FileCandidate[],
        record?: ModelCallRecorder,
    ): Promise<Map<string, FileCandidate[]>> {
        if (entities.length === 0 || candidates.length === 0) {
            return new Map(entities.map((e) => [e.canonicalName, []]));
        }

        const entityInfos = entities.map((e) => ({
            canonicalName: e.canonicalName,
            displayNames: [...new Set(e.occurrences.map((o) => o.displayName))],
        }));

        const candidateInfos = candidates.map((c) => ({
            displayNames: this.getMatchingNamesForFile(c.enrichedFile),
            filePath: c.enrichedFile.file.path,
        }));

        const entityType = entities[0]?.type ?? "unknown";

        const prompt = `
            You are an expert at matching entities by name.
            Given a list of target entities and a shared list of candidate files, for each entity return
            the file paths that are plausible matches.

            Entity type: ${entityType}

            The targets come from transcribed speech.
            For **proper nouns** (people, places, bands, etc.), names may be phonetically garbled — match alternate spellings, misspellings, and phonetic variants (e.g. "Shawn" ↔ "Sean").
            For **descriptive names** (projects, topics, events, etc.), the speaker may paraphrase or use a casual description instead of the exact title — match by meaning and overlapping concepts (e.g. "Bedroom Shelf Project" ↔ "Building Shelves for Sleep Room").

            Rules:
            - If an entity has a full name, only include candidates whose name is a plausible variant — whether by spelling, phonetics, or meaning depending on entity type.
            - If an entity is only referenced by a short or partial name, include all candidates that could match.
            - Do not include candidates whose names are clearly different in both sound and meaning.

            Entities:
            ${entityInfos.map((e) => `  - canonicalName: ${JSON.stringify(e.canonicalName)}, displayNames: ${JSON.stringify(e.displayNames)}`).join("\n")}

            Candidates:
            ${candidateInfos.map((c) => `  - [${c.displayNames.join(", ")}] (${c.filePath})`).join("\n")}
        `.trim();

        let results: { canonicalName: string; matchingFilePaths: string[] }[] = [];
        try {
            const result = await this.utilsEngine.callOpenAIStructured({
                userPrompt: prompt,
                model: "gpt-6-luna", // Small tier
                reasoningEffort: "none",
                schemaName: "candidate_filter_batched",
                record,
                purpose: "candidate_narrowing",
                schema: z.object({
                    results: z.array(
                        z.object({
                            canonicalName: z.string(),
                            matchingFilePaths: z.array(z.string()),
                        }),
                    ),
                }),
            });
            results = result.results;
        } catch (e) {
            console.error("Failed to parse AI response in narrowDownCandidatesSingleBatch:", e);
            // Fall back: each entity gets all candidates
            return new Map(entities.map((e) => [e.canonicalName, candidates]));
        }

        const resultMap = new Map<string, FileCandidate[]>();
        for (const entity of entities) {
            const match = results.find((r) => r.canonicalName === entity.canonicalName);
            const filePaths = match?.matchingFilePaths ?? [];
            resultMap.set(
                entity.canonicalName,
                candidates.filter((c) => filePaths.includes(c.enrichedFile.file.path)),
            );
        }
        return resultMap;
    }

    /** Selects the best candidate from an already-narrowed candidate list. */
    private async selectFromNarrowed(
        entity: ExtractedEntity,
        narrowed: FileCandidate[],
        matchStrategy: MatchStrategy,
        record?: ModelCallRecorder,
    ): Promise<{ selectedFile: EnrichedFile | undefined; confidence: SelectionConfidence }> {
        if (narrowed.length === 0) {
            return { selectedFile: undefined, confidence: SelectionConfidence.Unmatched };
        }
        if (narrowed.length === 1) {
            return { selectedFile: narrowed[0].enrichedFile, confidence: SelectionConfidence.Likely };
        }
        const { candidate, confidence } = await this.selectFromFinalCandidates(entity, narrowed, matchStrategy, record);
        return {
            selectedFile: candidate?.enrichedFile,
            confidence: candidate ? confidence : SelectionConfidence.Unmatched,
        };
    }

    /** Returns the last-modified date for a file as a YYYY-MM-DD string.
     * Uses the configured frontmatter field first, falling back to the file's actual mtime. */
    private getLastModifiedDate(file: TFile): string {
        const field = this.settings.lastModifiedFrontmatterField;
        if (field) {
            const value = this.app.metadataCache.getFileCache(file)?.frontmatter?.[field];
            if (value) {
                const parsed = new Date(value);
                if (!isNaN(parsed.getTime())) {
                    return parsed.toISOString().split("T")[0];
                }
            }
        }
        return new Date(file.stat.mtime).toISOString().split("T")[0];
    }

    private getMatchingNamesForFile(enrichedFile: EnrichedFile): string[] {
        return [enrichedFile.file.basename, ...(enrichedFile.aliases ?? []), ...(enrichedFile.misspellings ?? [])];
    }

    /**
     * Given an entity and a list of candidate files, uses AI to select the best matching candidate file,
     * based on the context of where the candidate has been mentioned before and the metrics of the candidate files.
     */
    private static readonly MAX_FINAL_CANDIDATES = 10;

    /** Original selection system prompt, unchanged from before the shared prompt; used for non-person types. */
    private legacySelectionSystemPrompt(entity: ExtractedEntity): string {
        return `
You are matching a named entity from a speech transcription to an existing profile in a personal knowledge base.

## Key Context
- The input text is transcribed speech.
- Entity type: ${entity.type}
- For **proper nouns** (people, places, bands, etc.), transcribed names may be phonetic approximations (e.g. "Rhea" → "Riya", "Shawn" → "Sean"). Candidates have been pre-filtered by phonetic similarity.
- For **descriptive names** (projects, topics, events, etc.), the speaker may paraphrase or use a casual description instead of the exact title (e.g. "Bedroom Shelf Project" → "Building Shelves for Sleep Room"). Candidates have been pre-filtered by semantic similarity.

## How to Decide

1. **Name plausibility**: Could the transcribed name plausibly refer to the candidate? For proper nouns, this means phonetic similarity. For descriptive names, this means overlapping concepts or synonymous descriptions. This is necessary but not sufficient.

2. **Disambiguate using context and activity together**:
   - **Contextual fit** is the strongest disambiguation signal. Look at who else is mentioned nearby, what topics are being discussed, and what setting is described. Compare this to each candidate's sample occurrences and body preview. If the transcription mentions "Sophia" and one candidate always appears alongside Sophia while another never does, that's decisive — pick the contextual match regardless of activity levels.
   - **Activity and recency** are the best tiebreaker when context is ambiguous or absent. A candidate referenced dozens of times in recent weeks is far more likely to appear than one mentioned once months ago. When you can't tell from context which candidate is correct, prefer the more actively referenced one.
   - In short: context *overrides* activity when it points clearly to one candidate, but activity *breaks ties* when context is thin or inconclusive.

3. **Ruling candidates out**: Actively consider reasons a candidate might be the *wrong* match — different social context, mismatched domain, or the text implying something new or unfamiliar. If the text suggests a first encounter or a context that contradicts all candidates, select "none".

## Confidence Levels
- "certain": The name matches AND context clearly identifies the candidate (e.g. surrounding people or topics match the candidate's known associations), OR only one candidate exists and it has strong activity.
- "likely": The name matches and activity is strong but context is thin, OR context provides a reasonable but not decisive signal.
- "uncertain": The match is speculative — the name is a stretch, multiple candidates have similar activity and context, or context is contradictory.

Select "none" (not a confidence level — return selectedCandidateId: "none") when:
- No candidate's name plausibly matches (by sound or meaning)
- The text implies something new or unknown
- All candidates' contexts clearly conflict with the transcription context
        `.trim();
    }

    /** Original selection user prompt, unchanged from before the shared prompt; used for non-person types. */
    private legacySelectionUserPrompt(entity: ExtractedEntity, enrichedCandidates: SelectionCandidateContext[]): string {
        return `
## Entity to Match
Name in transcription: "${entity.canonicalName}" (this spelling comes from speech-to-text and may be badly garbled — do NOT rely on spelling similarity to match)
Type: ${entity.type}

### Occurrences in transcription:
${entity.occurrences.map((occ, idx) =>
            `${idx + 1}. ${occ.header ? `[Under heading: ${occ.header}] ` : ""}${occ.sentence}`
        ).join("\n")}

---

## Candidates

${enrichedCandidates.map((candidate) => {
            const lastActiveDays = Math.min(
                (Date.now() - new Date(candidate.dateLastModified).getTime()) / (1000 * 60 * 60 * 24),
                candidate.daysSinceLastBacklinkEdit,
            );
            const lastActiveString = lastActiveDays === Infinity
                ? "Never"
                : `${lastActiveDays.toFixed(0)} days ago`;

            const occurrences = candidate.sampleOccurrences
                .map((occ, i) =>
                    `  ${i + 1}. ${occ.header ? `[${occ.header}] ` : ""}${occ.sentence}`
                ).join("\n");

            return `### ${candidate.candidateId}
Known names: ${this.getMatchingNamesForFile(candidate.enrichedFile).join(", ")}
Mentions: ${candidate.backlinkCount} | Last active: ${lastActiveString}

Body preview:
${candidate.bodyPreview ? candidate.bodyPreview.split("\n").map((l: string) => `> ${l}`).join("\n") : "> (empty)"}

Sample occurrences:
${occurrences || "  (none)"}`;
        }).join("\n\n")}

---

Return the best matching candidate ID, or "none" if no candidate is appropriate.
        `.trim();
    }

    private async selectFromFinalCandidates(
        entity: ExtractedEntity,
        candidates: FileCandidate[],
        matchStrategy: MatchStrategy,
        record?: ModelCallRecorder,
    ): Promise<{ candidate: FileCandidate | undefined; confidence: SelectionConfidence }> {
        // Pre-fetch backlinks for all candidates once — reused for both sorting and enrichment
        const backlinksByPath = new Map(
            candidates.map((c) => [
                c.enrichedFile.file.path,
                this.backlinkEngine.getBacklinksForFile(c.enrichedFile.file),
            ]),
        );

        // Hard cap to prevent context blowout; keep most recently active (file mtime or most recent backlink edit)
        if (candidates.length > AutoWikilinkEngine.MAX_FINAL_CANDIDATES) {
            const getMostRecentActivity = (candidate: FileCandidate): number => {
                const fileMtime = candidate.enrichedFile.file.stat.mtime;
                const backlinks = backlinksByPath.get(candidate.enrichedFile.file.path) ?? [];
                const mostRecentBacklink = backlinks.reduce(
                    (max, [sourcePath]) => Math.max(max, this.utilsEngine.getSourceFileTime(sourcePath)),
                    0,
                );
                return Math.max(fileMtime, mostRecentBacklink);
            };
            candidates = [...candidates]
                .sort((a, b) => getMostRecentActivity(b) - getMostRecentActivity(a))
                .slice(0, AutoWikilinkEngine.MAX_FINAL_CANDIDATES);
        }

        const enrichedCandidates = await Promise.all(
            candidates.map(async (fileCandidate, idx) => {
                const backlinks = backlinksByPath.get(fileCandidate.enrichedFile.file.path)!;
                const backlinkCount = this.backlinkEngine.calculateBacklinkCount(backlinks);
                const daysSinceLastBacklinkEdit = this.backlinkEngine.calculateDaysSinceLastBacklinkEdit(backlinks);
                const dateLastModified = this.getLastModifiedDate(fileCandidate.enrichedFile.file);

                const sampleOccurrences = await this.getSampleEntityOccurrences(fileCandidate.enrichedFile, backlinks);
                const bodyPreview = await this.getBodyPreview(fileCandidate.enrichedFile.file);

                const candidateId = `candidate_${idx + 1}`;

                return {
                    ...fileCandidate,
                    backlinkCount,
                    daysSinceLastBacklinkEdit,
                    dateLastModified,
                    sampleOccurrences,
                    bodyPreview,
                    candidateId,
                };
            }),
        );

        // Build a map from candidateId to enrichedCandidate for easy lookup
        const candidateIdToCandidate = new Map<string, SelectionCandidateContext>();
        for (const candidate of enrichedCandidates) {
            candidateIdToCandidate.set(candidate.candidateId, candidate);
        }

        // Only person selections use the shared prompt; other types keep the original prompt below.
        const systemPrompt = entity.type === "person"
            ? candidateSelectionSystemPrompt(matchStrategy)
            : this.legacySelectionSystemPrompt(entity);
        const userPrompt = entity.type !== "person"
            ? this.legacySelectionUserPrompt(entity, enrichedCandidates)
            : candidateSelectionUserPrompt({
            type: entity.type,
            occurrences: entity.occurrences,
            candidates: enrichedCandidates.map((candidate) => {
                const lastActiveDays = Math.min(
                    (Date.now() - new Date(candidate.dateLastModified).getTime()) / (1000 * 60 * 60 * 24),
                    candidate.daysSinceLastBacklinkEdit,
                );
                const { file, aliases, misspellings } = candidate.enrichedFile;
                return {
                    id: candidate.candidateId,
                    title: file.basename,
                    aliases: aliases ?? [],
                    misspellings: misspellings ?? [],
                    matchedBy: describeMatchedName(candidate.matchedPhoneticEncoding?.candidateEncoding.displayName,
                        { basename: file.basename, aliases, misspellings }),
                    mentions: candidate.backlinkCount,
                    // A future date in frontmatter counts as active today.
                    daysSinceActive: Number.isNaN(lastActiveDays) ? undefined : Math.max(0, Math.round(lastActiveDays)),
                    details: candidateDetails(candidate.bodyPreview, candidate.sampleOccurrences),
                };
            }),
        });

        console.log(`Select from final candidates AI system prompt for ${entity.canonicalName}:`, systemPrompt);
        console.log(`Select from final candidates AI user prompt for ${entity.canonicalName}:`, userPrompt);

        let selectedCandidateId: string | undefined;
        let aiConfidence: "certain" | "likely" | "uncertain" = "uncertain";
        try {
            const result = await this.utilsEngine.callOpenAIStructured({
                systemPrompt,
                userPrompt,
                model: "gpt-6-luna", // Medium tier
                reasoningEffort: "none",
                schemaName: "candidate_selection",
                record,
                purpose: `candidate_selection:${entity.type}:${entity.canonicalName}`,
                schema: z.object({
                    reasoning: z.string(),
                    selectedCandidateId: z.string(),
                    confidence: z.enum(["certain", "likely", "uncertain"]),
                }),
            });
            selectedCandidateId = result.selectedCandidateId;
            aiConfidence = result.confidence;
        } catch (e) {
            console.error("Failed to parse AI response in selectFromFinalCandidates:", e);
            return { candidate: undefined, confidence: SelectionConfidence.Unmatched };
        }

        if (!selectedCandidateId || selectedCandidateId === "none") {
            return { candidate: undefined, confidence: SelectionConfidence.Unmatched };
        }

        const selectedCandidate = candidateIdToCandidate.get(selectedCandidateId);
        const confidence =
            aiConfidence === "certain" ? SelectionConfidence.Certain
                : aiConfidence === "likely" ? SelectionConfidence.Likely
                    : SelectionConfidence.Uncertain;
        return { candidate: selectedCandidate, confidence };
    }

    /**
     * Removes the saved misspellings the reviewer marked for removal. Reads each note's current
     * frontmatter, so edits made while the review was open or paused are kept, and a misspelling
     * already gone (or listed by several entities) is a no-op. A note that no longer exists is skipped.
     */
    private async removeMisspellingsFromSelections(selections: EntityFileSelection[]): Promise<void> {
        for (const { path, name } of uniqueRemovals(selections.map((s) => s.removeMisspelling))) {
            const file = this.app.vault.getFileByPath(path);
            if (!file) continue;
            await this.app.fileManager.processFrontMatter(file, (fm) => { removeSavedMisspelling(fm, name); });
        }
    }

    /**
     * For each selection with a chosen file, adds any transcribed display names that aren't
     * already known (basename, alias, or misspelling) to the file's misspellings frontmatter.
     * This lets the phonetic matcher find them directly on future runs.
     */
    private async updateMisspellingsFromSelections(selections: EntityFileSelection[]): Promise<void> {
        for (const sel of selections) {
            if (!sel.selectedFile) continue;

            const file = sel.selectedFile.file;
            const knownNames = this.getMatchingNamesForFile(sel.selectedFile).map((n) => n.toLowerCase());
            const basename = file.basename.toLowerCase();

            const newMisspellings = [
                sel.entityWithFileCandidates.entity.canonicalName,
            ].filter((name) => {
                const lower = name.toLowerCase();
                return lower !== basename && !knownNames.includes(lower);
            });

            if (newMisspellings.length === 0) continue;
            if (sel.addMisspelling !== true) continue;

            await this.app.fileManager.processFrontMatter(file, (fm) => {
                const existing: string[] = Array.isArray(fm.misspellings) ? fm.misspellings : [];
                const existingLower = existing.map((s: string) => s.toLowerCase());
                const toAdd = newMisspellings.filter((n) => !existingLower.includes(n.toLowerCase()));
                if (toAdd.length > 0) {
                    fm.misspellings = [...existing, ...toAdd];
                }
            });
        }
    }

    /**
     * For each selection where the user chose a preferred display name that isn't already
     * a known alias or basename, persist it as a new alias on the target file.
     */
    private async persistNewAliases(selections: EntityFileSelection[]): Promise<void> {
        for (const sel of selections) {
            const choice = sel.displayChoice;
            if (!sel.selectedFile || choice?.kind !== "new-alias" || !choice.name) continue;
            const alias = choice.name;

            const file = sel.selectedFile.file;
            const enriched = this.utilsEngine.enrichFile(file);
            const knownAliasNames = [
                file.basename,
                ...(enriched.aliases ?? []),
            ].map((n) => n.toLowerCase());

            if (knownAliasNames.includes(alias.toLowerCase())) continue;

            await this.app.fileManager.processFrontMatter(file, (fm) => {
                const existing: string[] = Array.isArray(fm.aliases) ? fm.aliases : [];
                const existingLower = existing.map((s: string) => s.toLowerCase());
                if (!existingLower.includes(alias.toLowerCase())) {
                    fm.aliases = [...existing, alias];
                }
                // Promote from misspelling to alias — remove it from misspellings if present
                const existingMisspellings: string[] = Array.isArray(fm.misspellings) ? fm.misspellings : [];
                fm.misspellings = existingMisspellings.filter(
                    (m: string) => m.toLowerCase() !== alias.toLowerCase(),
                );
                if (fm.misspellings.length === 0) delete fm.misspellings;
            });
        }
    }

    private resolveDisplayName(sel: EntityFileSelection, surfaceText: string): string | null {
        const targetName = sel.selectedFile?.file.basename || sel.newFile?.baseName;
        if (!targetName) return null;
        const choice = sel.displayChoice;
        if (choice?.kind === "transcript") return surfaceText;
        if (choice && "name" in choice && choice.name) return choice.name;

        const displayNames = [targetName, ...(sel.selectedFile?.aliases ?? sel.newFile?.aliases ?? [])];
        const fallback = choice?.kind === "automatic" ? choice.fallback : sel.newFile?.aliases?.[0];
        return resolveAutomaticDisplayName(surfaceText, displayNames, fallback);
    }

    // TODO: Make it parameterizable whether we link all occurrences or only the first occurrence per line for each entity
    private applyLinksToText(taggedText: string, selections: EntityFileSelection[]): string {
        const entityRegex = /<entity id="(.*?)"[^>]*>(.*?)<\/entity>/g;

        const entityToSelection = new Map<string, EntityFileSelection>();
        for (const sel of selections) {
            entityToSelection.set(sel.entityWithFileCandidates.entity.canonicalName, sel);

            if (sel.newFile) {
                this.createNewFile("", sel.newFile);
            }
        }

        const headingNames = new Map<string, string>();
        for (const [canonicalName, sel] of entityToSelection) {
            if (sel.displayChoice?.kind === "transcript") continue;
            const displayName = this.resolveDisplayName(sel, canonicalName);
            if (displayName !== null) headingNames.set(canonicalName.toLowerCase(), displayName);
        }
        const escapedNames = [...headingNames.keys()]
            .sort((a, b) => b.length - a.length)
            .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        // Match tagged and untagged names in one pass. Replacement text can itself contain a name.
        const headingPattern = new RegExp(
            entityRegex.source + (escapedNames.length ? `|(\\b(?:${escapedNames.join("|")})\\b)` : ""),
            "gi",
        );

        return taggedText.split(/\r?\n/).map((line) => {
            if (/^#+ /.test(line)) {
                return line.replace(headingPattern, (match, canonicalName, surfaceText, untagged) => {
                    if (canonicalName === undefined) return headingNames.get(untagged.toLowerCase()) ?? match;

                    const sel = entityToSelection.get(canonicalName);
                    return (sel && this.resolveDisplayName(sel, surfaceText)) ?? surfaceText;
                });
            }

            // Link only the first occurrence of an entity on each line.
            const linkedEntities = new Set<string>();
            return line.replace(entityRegex, (_match, canonicalName, surfaceText) => {
                const sel = entityToSelection.get(canonicalName);
                if (!sel) return surfaceText;

                const displayName = this.resolveDisplayName(sel, surfaceText);
                if (displayName === null) return surfaceText;
                if (linkedEntities.has(canonicalName)) return displayName;

                linkedEntities.add(canonicalName);
                const targetName = sel.selectedFile?.file.basename || sel.newFile!.baseName;
                return targetName === displayName ? `[[${targetName}]]` : `[[${targetName}|${displayName}]]`;
            });
        }).join("\n");
    }

    private async createNewFile(folderPath: string, fileData: NewFile): Promise<TFile> {
        const { baseName, aliases, misspellings } = fileData;
        const filePath = `${folderPath}/${baseName}.md`;

        // Format today's date as YYYY-MM-DD
        const today = new Date();
        const dateCreated = today.toISOString().split("T")[0]; // "2025-04-28" for example

        // Build YAML frontmatter
        const createdField = this.settings.dateCreatedFrontmatterField;
        const frontmatterLines = [
            "---",
            ...(createdField ? [`${createdField}: ${dateCreated}`] : []),
            ...(aliases ? [`aliases:\n${aliases.map((a) => `  - ${a}`).join("\n")}`] : []),
            ...(misspellings ? [`misspellings:\n${misspellings.map((m) => `  - ${m}`).join("\n")}`] : []),
            "---",
        ];
        const frontmatter = frontmatterLines.join("\n");

        // File content will start with frontmatter
        const content = `${frontmatter}\n\n`;

        // Create the file
        return await this.vault.create(filePath, content);
    }

    /**
     * Redacts a sentence from the vault by:
     * - Replacing all occurrences of any name in `namesToRedact` (e.g. "Bob Smith") with a neutral <entity/> tag.
     * - Removing all other Obsidian-style wikilinks by replacing them with their visible display name or target text.
     *
     * @param text - The full sentence text from the vault.
     * @param sortedNamesToRedact - An array of strings to replace with <entity/> (already sorted by length descending).
     * @returns A sanitized version of the text suitable for LLM input.
     */
    private redactVaultTextForLlm(text: string, sortedNamesToRedact: string[]): string {
        let redacted = text;
        for (const name of sortedNamesToRedact) {
            const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const nameRegex = new RegExp(escapedName, "g");
            redacted = redacted.replace(nameRegex, "<entity/>");
        }

        const stripped = redacted.replace(/\[\[([^\]]+)\]\]/g, (_, content) => {
            const pipeIndex = content.indexOf("|");
            return pipeIndex !== -1 ? content.slice(pipeIndex + 1) : content;
        });

        return stripped;
    }

    /**
     * Redacts a sentence from the transcription output by:
     * - Replacing the exact `targetEntitySubstring` (e.g. <entity id="X">Bob</entity>) with <entity/>.
     * - Removing all other <entity>...</entity> tags and leaving their inner text intact.
     *
     * @param text - The sentence containing one or more <entity> tags.
     * @param targetEntitySubstring - The exact <entity>...</entity> span to replace with <entity/>.
     * @returns The redacted sentence with only the target entity anonymized.
     */
    private redactTranscriptionTextForLlm(text: string, targetEntitySubstring?: string): string {
        const entityRegex = /<entity\b[^>]*>(.*?)<\/entity>/g;

        return text.replace(entityRegex, (fullMatch, innerText) => {
            if (fullMatch === targetEntitySubstring) {
                return "<entity/>";
            } else {
                return innerText;
            }
        });
    }
}
