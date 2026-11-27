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
    const feedback = decisions
        .filter(d => typeof d.reviewNote === "string" && d.reviewNote.trim())
        .map(d => ({ entity: d.entity, type: d.type, note: d.reviewNote }));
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
                linkDecisions,
                pausedReviewFeedback: summarizePausedFeedback(step.details?.reviewPauses, linkDecisions?.feedback),
            };
        }),
    };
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
