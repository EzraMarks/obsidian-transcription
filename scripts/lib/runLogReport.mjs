// Pure helpers for reading journal transcription run logs. No I/O, so they can be tested offline.

/** Throws unless `run` looks like a version 1 transcription run log. */
export function validateRun(run) {
    if (!run || typeof run !== "object" || run.schemaVersion !== 1 || typeof run.note !== "string" ||
        typeof run.runId !== "string" || !Array.isArray(run.steps)) {
        throw new Error("Expected a version 1 transcription run log.");
    }
    return run;
}

const OUTCOME_ORDER = [
    "not_an_entity",
    "wrong_note_corrected",
    "new_note",
    "left_unlinked",
    "linked_without_suggestion",
    "accepted_suggestion",
];

/** Older draft logs stored `reviewChoices` without suggestions joined in; derive what we can. */
function decisionsOf(step) {
    const details = step.details ?? {};
    if (Array.isArray(details.decisions)) return details.decisions;
    if (!Array.isArray(details.reviewChoices)) return undefined;
    const suggestions = new Map((details.suggestions ?? []).map(s => [s.entity?.canonicalName + "|||" + s.entity?.type, s]));
    return details.reviewChoices.map(choice => {
        const suggestedPath = suggestions.get(choice.entity + "|||" + choice.type)?.suggestedPath;
        const outcome = choice.choice === "new" ? "new_note"
            : choice.choice === "link" && choice.chosenPath
                ? (!suggestedPath ? "linked_without_suggestion" : suggestedPath === choice.chosenPath ? "accepted_suggestion" : "wrong_note_corrected")
                : "left_unlinked";
        return { ...choice, suggestedPath, outcome };
    });
}

function describeDecision(d) {
    const name = JSON.stringify(d.entity) + " (" + d.type + ")";
    switch (d.outcome) {
        case "not_an_entity":
            return name + ": not a name, wrongly tagged" + (d.suggestedPath ? "; suggested " + d.suggestedPath : "");
        case "wrong_note_corrected":
            return name + ": wrong note; suggested " + d.suggestedPath + ", chose " + d.chosenPath;
        case "new_note":
            return name + ": new note " + JSON.stringify(d.newFile?.baseName ?? "") +
                (d.suggestedPath ? "; suggested " + d.suggestedPath : "");
        case "left_unlinked":
            // Ignoring a suggestion is ambiguous; it is not evidence that the suggestion was wrong.
            return name + ": left unlinked" + (d.suggestedPath ? " (suggestion " + d.suggestedPath + " not used)" : "");
        case "linked_without_suggestion":
            return name + ": no suggestion; chose " + d.chosenPath;
        default:
            return undefined;
    }
}

/** Compact link review summary: counts per outcome plus one line per non-accepted decision. */
export function summarizeLinkDecisions(decisions) {
    const counts = {};
    for (const d of decisions) counts[d.outcome] = (counts[d.outcome] ?? 0) + 1;
    const corrections = [...decisions]
        .filter(d => d.outcome !== "accepted_suggestion")
        .sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome))
        .map(describeDecision)
        .filter(Boolean);
    // The decision each note was written about, so notes can be read without cross-referencing.
    const feedback = decisions
        .filter(d => typeof d.reviewNote === "string" && d.reviewNote.trim())
        .map(d => ({
            entity: d.entity, type: d.type, note: d.reviewNote, outcome: d.outcome,
            suggestedPath: d.suggestedPath, suggestedConfidence: d.suggestedConfidence, chosenPath: d.chosenPath,
        }));
    return feedback.length ? { counts, corrections, feedback } : { counts, corrections };
}

/** Notes from paused snapshots that aren't already in completed review feedback. */
function summarizePausedFeedback(pauses, finalFeedback) {
    const feedbackKey = ({ entity, type, note }) => JSON.stringify([entity, type, note.trim()]);
    const seen = new Set((finalFeedback ?? []).map(feedbackKey));
    const feedback = [];
    for (const pause of pauses ?? []) {
        for (const choice of pause.choices ?? []) {
            if (typeof choice.reviewNote !== "string" || !choice.reviewNote.trim()) continue;
            const entry = {
                entity: choice.entity?.canonicalName,
                type: choice.entity?.type,
                note: choice.reviewNote,
                at: pause.at,
                choice: choice.userChoice,
                confidence: choice.confidence,
                chosenPath: choice.chosenFilePath,
            };
            const key = feedbackKey(entry);
            if (seen.has(key)) continue;
            seen.add(key);
            feedback.push(entry);
        }
    }
    return feedback.length ? feedback : undefined;
}

/** Metadata view of one run: note first, compact steps, link decision summaries. Excludes journal text. */
export function summarizeRun(run, file) {
    validateRun(run);
    return {
        note: run.note,
        runId: run.runId,
        file,
        startedAt: run.startedAt,
        status: run.status,
        journalWrite: run.journalWrite,
        audioGapChanges: run.audioGapChanges,
        errorType: run.errorType,
        pluginVersion: run.pluginVersion,
        audioPath: run.audioPath,
        pipelineChangedOnResume: run.pipelineAtResume != null ? true : undefined,
        events: Array.isArray(run.events) ? run.events.map(e => e.status).join(" → ") : undefined,
        steps: run.steps.map(step => {
            const decisions = decisionsOf(step);
            const linkDecisions = decisions ? summarizeLinkDecisions(decisions) : undefined;
            const pausedReviewFeedback = summarizePausedFeedback(step.details?.reviewPauses, linkDecisions?.feedback);
            // Each note carries the arguments for its focused trace.
            const withTrace = entry => ({ ...entry, traceArgs: traceArgs(file, step.name, entry.entity) });
            return {
                name: step.name,
                type: step.type,
                status: step.status,
                durationMs: step.durationMs,
                errorType: step.errorType,
                audioGapChanges: step.details?.audioGapChanges,
                audioGapTagging: step.details?.audioGapTagging,
                audioGapLinking: step.details?.audioGapLinking,
                modelCalls: Array.isArray(step.modelCalls) ? step.modelCalls.length : undefined,
                reviewDurationMs: step.details?.reviewDurationMs,
                reviewPauses: Array.isArray(step.details?.reviewPauses) ? step.details.reviewPauses.length : undefined,
                linkDecisions: linkDecisions?.feedback
                    ? { ...linkDecisions, feedback: linkDecisions.feedback.map(withTrace) }
                    : linkDecisions,
                pausedReviewFeedback: pausedReviewFeedback?.map(withTrace),
            };
        }),
    };
}

/** Arguments for a focused trace. Keep recorded names and paths as data. */
function traceArgs(file, stepName, entity) {
    if (typeof file !== "string" || typeof entity !== "string") return undefined;
    return [file, "--step", stepName, "--entity", entity];
}

/** Prioritize any handwritten feedback, then newest first. */
export function sortReports(reports) {
    const hasFeedback = run => Boolean(run.note?.trim() || run.steps?.some(step =>
        step.linkDecisions?.feedback?.length || step.pausedReviewFeedback?.length,
    ));
    return [...reports].sort((a, b) =>
        Number(hasFeedback(b)) - Number(hasFeedback(a)) ||
        String(b.startedAt).localeCompare(String(a.startedAt)));
}

function findPipelineStep(pipeline, stepName) {
    return Array.isArray(pipeline?.steps) ? pipeline.steps.find(step => step?.name === stepName) : undefined;
}

/**
 * Pipeline configuration for one step. When the pipeline file changed between pause and resume,
 * the steps after the review ran with the newer definition, so both are returned.
 */
function pipelineConfigFor(run, stepName) {
    const original = findPipelineStep(run.pipeline, stepName);
    if (run.pipelineAtResume == null) return { pipelineChangedOnResume: false, pipelineStep: original };
    const atResume = findPipelineStep(run.pipelineAtResume, stepName);
    const stepChanged = JSON.stringify(original) !== JSON.stringify(atResume);
    return {
        pipelineChangedOnResume: true,
        pipelineStepChangedOnResume: stepChanged,
        pipelineStep: original,
        ...(stepChanged ? { pipelineStepAtResume: atResume } : {}),
        // Shared inputs or other steps may also differ; keep both full definitions available.
        pipelineDefinitions: { original: run.pipeline, atResume: run.pipelineAtResume },
    };
}

/** Full, replayable data for one named step of one run (input, output, details, model calls). */
export function extractStep(run, stepName, file) {
    validateRun(run);
    const steps = run.steps.filter(step => step.name === stepName);
    if (!steps.length) {
        const available = [...new Set(run.steps.map(step => step.name))].join(", ") || "(none)";
        throw new Error("Step " + JSON.stringify(stepName) + " is not in this run. Available steps: " + available);
    }
    return {
        note: run.note,
        runId: run.runId,
        file,
        startedAt: run.startedAt,
        status: run.status,
        pluginVersion: run.pluginVersion,
        ...pipelineConfigFor(run, stepName),
        steps,
    };
}

const sameName = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

function parseJson(text) {
    try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Focused view of one entity in one link step: its mentions, suggestion, decision, paused choices,
 * its own selection call, and its row of the shared narrowing result. Omits the step's input,
 * output, tagged text and full candidate pools; other model calls are only indexed.
 * Matches the canonical name or any transcribed surface form, case-insensitively.
 */
export function extractEntityTrace(run, stepName, entityQuery, file) {
    const { steps, ...header } = extractStep(run, stepName, file);
    const traces = [];
    const available = new Set();
    steps.forEach(step => {
        const details = step.details ?? {};
        const decisions = decisionsOf(step) ?? [];
        const extracted = Array.isArray(details.extractedEntities) ? details.extractedEntities : [];
        const suggestions = Array.isArray(details.suggestions) ? details.suggestions : [];
        const calls = Array.isArray(step.modelCalls) ? step.modelCalls : [];

        // Entities as [name, type], from every place the log records them.
        const entities = new Map();
        const add = (name, type, forms = []) => {
            if (typeof name !== "string") return;
            available.add(name + " (" + type + ")");
            if ([name, ...forms].some(n => sameName(n, entityQuery))) entities.set(name + "|||" + type, [name, type]);
        };
        for (const e of extracted) add(e.canonicalName, e.type, (e.occurrences ?? []).map(o => o.displayName));
        for (const s of suggestions) add(s.entity?.canonicalName, s.entity?.type, (s.entity?.occurrences ?? []).map(o => o.displayName));
        for (const d of decisions) add(d.entity, d.type, d.surfaceForms);
        for (const pause of details.reviewPauses ?? []) {
            for (const choice of pause.choices ?? []) {
                add(choice.entity?.canonicalName, choice.entity?.type, (choice.entity?.occurrences ?? []).map(o => o.displayName));
            }
        }

        for (const [name, type] of entities.values()) {
            const is = (n, t) => n === name && t === type;
            const suggestion = suggestions.find(s => is(s.entity?.canonicalName, s.entity?.type));
            const decision = decisions.find(d => is(d.entity, d.type));
            const paths = new Set([
                ...(suggestion?.candidates ?? []).map(c => c.path),
                suggestion?.suggestedPath, decision?.chosenPath,
            ].filter(Boolean));
            const pools = details.candidatePools && typeof details.candidatePools === "object" ? details.candidatePools : {};
            const selectionCalls = [];
            const narrowing = [];
            calls.forEach((call, index) => {
                if (call.purpose === "candidate_selection:" + type + ":" + name) {
                    selectionCalls.push({ index, ...call, parsedResponse: parseJson(call.response) });
                } else if (call.purpose === "candidate_narrowing") {
                    const results = parseJson(call.response)?.results;
                    const row = Array.isArray(results) ? results.find(r => r?.canonicalName === name) : undefined;
                    if (row) narrowing.push({ index, durationMs: call.durationMs, matchingFilePaths: row.matchingFilePaths });
                }
            });
            traces.push({
                step: step.name,
                entity: name,
                type,
                occurrences: extracted.find(e => is(e.canonicalName, e.type))?.occurrences ?? suggestion?.entity?.occurrences,
                suggestion: suggestion && { ...suggestion, entity: undefined },
                decision,
                pausedChoices: (details.reviewPauses ?? []).flatMap(pause => (pause.choices ?? [])
                    .filter(c => is(c.entity?.canonicalName, c.entity?.type))
                    .map(c => ({ at: pause.at, ...c, entity: undefined }))),
                candidateFiles: Array.isArray(pools[type]) ? pools[type].filter(f => paths.has(f?.path)) : undefined,
                narrowing: narrowing.length ? narrowing : undefined,
                selectionCalls,
                selectionCallNote: selectionCalls.length ? undefined
                    : "No selection call: zero or one candidate needs none, or the log predates per-entity call names.",
                otherModelCalls: calls
                    .map((call, index) => ({ index, purpose: call.purpose, durationMs: call.durationMs, errorType: call.errorType }))
                    .filter(c => !selectionCalls.some(s => s.index === c.index)),
            });
        }
    });
    if (!traces.length) {
        throw new Error("Entity " + JSON.stringify(entityQuery) + " is not in step " + JSON.stringify(stepName) +
            ". Entities: " + ([...available].join(", ") || "(none recorded)"));
    }
    return { ...header, entities: traces };
}
