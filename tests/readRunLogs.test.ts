/**
 * Offline tests for the run-log reader (scripts/lib/runLogReport.mjs). Synthetic fixtures only.
 *   npx vitest run tests/readRunLogs.test.ts
 */
import { describe, expect, it } from "vitest";
// @ts-ignore -- plain ESM helper without type declarations
import { extractEntityTrace, extractStep, sortReports, summarizeLinkDecisions, summarizeRun, validateRun } from "../scripts/lib/runLogReport.mjs";

const PIPELINE = {
    steps: [
        { name: "cleanup", type: "llm", model: { name: "m", temperature: 0 }, prompt: [] },
        { name: "links", type: "auto_wikilink", input: "{{ cleanup }}", entity_types: [] },
        { name: "final", type: "templating", template: "A: {{ links }}" },
    ],
};

function makeRun(overrides: Record<string, unknown> = {}) {
    return {
        note: "",
        schemaVersion: 1,
        runId: "r1",
        status: "completed",
        startedAt: "2026-11-01T10:00:00.000Z",
        pluginVersion: "test",
        audioPath: "Audio/a.m4a",
        journalWrite: "completed",
        events: [{ status: "running" }, { status: "paused" }, { status: "running" }, { status: "completed" }],
        pipeline: PIPELINE,
        steps: [
            { name: "cleanup", type: "llm", status: "completed", durationMs: 5, input: { messages: [] }, output: "PRIVATE JOURNAL TEXT" },
            {
                name: "links", type: "auto_wikilink", status: "completed", durationMs: 9,
                input: { text: "PRIVATE JOURNAL TEXT" }, output: "PRIVATE LINKED TEXT",
                modelCalls: [{ purpose: "entity_tagging", request: {}, response: "tagged", durationMs: 1 }],
                details: {
                    reviewDurationMs: 1200,
                    reviewPauses: [{ at: "t", choices: [] }],
                    decisions: [
                        { entity: "Sam", type: "person", suggestedPath: "People/Sam.md", choice: "link", chosenPath: "People/Sam.md", outcome: "accepted_suggestion" },
                        { entity: "Jon", type: "person", suggestedPath: "People/Jon A.md", choice: "link", chosenPath: "People/Jon B.md", outcome: "wrong_note_corrected", issue: "wrong_note_suggested" },
                        { entity: "person", type: "person", choice: "not_entity", outcome: "not_an_entity", issue: "tagged_non_entity" },
                        { entity: "Ana", type: "person", suggestedPath: "People/Ana.md", choice: "ignore", outcome: "left_unlinked" },
                        { entity: "Kit", type: "person", choice: "new", newFile: { baseName: "Kit" }, outcome: "new_note" },
                    ],
                },
            },
            { name: "final", type: "templating", status: "completed", durationMs: 1, input: { template: "A: {{ links }}", context: {} }, output: "x" },
        ],
        ...overrides,
    };
}

describe("validateRun", () => {
    it("rejects unrelated JSON", () => {
        expect(() => validateRun({ hello: 1 })).toThrow(/version 1/);
        expect(() => validateRun(makeRun({ schemaVersion: 2 }))).toThrow(/version 1/);
        expect(validateRun(makeRun())).toBeTruthy();
    });
});

describe("summarizeRun (metadata view)", () => {
    it("puts the note first and excludes journal text", () => {
        const summary = summarizeRun(makeRun({ note: "names were off" }), "a.json");
        expect(Object.keys(summary)[0]).toBe("note");
        expect(summary.note).toBe("names were off");
        expect(summary.events).toBe("running → paused → running → completed");
        expect(JSON.stringify(summary)).not.toContain("PRIVATE");
        const links = summary.steps.find((s: any) => s.name === "links");
        expect(links).toMatchObject({ modelCalls: 1, reviewDurationMs: 1200, reviewPauses: 1 });
    });

    it("compactly summarizes link decisions, tagging errors before matching errors", () => {
        const links = summarizeRun(makeRun(), "a.json").steps.find((s: any) => s.name === "links");
        expect(links.linkDecisions.counts).toEqual({
            accepted_suggestion: 1, wrong_note_corrected: 1, not_an_entity: 1, left_unlinked: 1, new_note: 1,
        });
        expect(links.linkDecisions.corrections).toEqual([
            "\"person\" (person): not a name, wrongly tagged",
            "\"Jon\" (person): wrong note; suggested People/Jon A.md, chose People/Jon B.md",
            "\"Kit\" (person): new note \"Kit\"",
            "\"Ana\" (person): left unlinked (suggestion People/Ana.md not used)",
        ]);
    });

    it("preserves handwritten feedback from completed and paused reviews without repeating it", () => {
        const run = makeRun();
        const details = (run.steps[1] as any).details;
        details.decisions[0].reviewNote = "Accepted, but the display text was off.";
        const choices = [
            { entity: { canonicalName: "Sam", type: "person" }, reviewNote: details.decisions[0].reviewNote },
            { entity: { canonicalName: "Jo", type: "person" }, reviewNote: "Check this match before linking." },
        ];
        details.reviewPauses = [{ at: "first", choices }, { at: "second", choices }];
        const summary = summarizeRun(run, "feedback.json");
        const links = summary.steps[1];
        expect(links.linkDecisions.feedback).toEqual([{
            entity: "Sam", type: "person", note: details.decisions[0].reviewNote, outcome: "accepted_suggestion",
            suggestedPath: "People/Sam.md", chosenPath: "People/Sam.md",
            traceArgs: ["feedback.json", "--step", "links", "--entity", "Sam"],
        }]);
        expect(links.pausedReviewFeedback).toEqual([{
            entity: "Jo", type: "person", note: "Check this match before linking.", at: "first",
            traceArgs: ["feedback.json", "--step", "links", "--entity", "Jo"],
        }]);
        expect(sortReports([{ note: "", startedAt: "2026-11-30" }, summary])[0]).toBe(summary);
        details.decisions = undefined;
        const paused = summarizeRun(run, "paused.json");
        expect(paused.steps[1].pausedReviewFeedback).toHaveLength(2);
        expect(sortReports([{ note: "", startedAt: "2026-11-30" }, paused])[0]).toBe(paused);
    });

    it("does not call an ignored suggestion wrong", () => {
        const { corrections } = summarizeLinkDecisions([
            { entity: "Ana", type: "person", suggestedPath: "People/Ana.md", choice: "ignore", outcome: "left_unlinked" },
        ]);
        expect(corrections[0]).not.toMatch(/wrong|rejected/);
    });

    it("derives decisions from older draft logs with reviewChoices", () => {
        const run = makeRun();
        (run.steps[1] as any).details = {
            suggestions: [{ entity: { canonicalName: "Jon", type: "person" }, suggestedPath: "People/Jon A.md" }],
            reviewChoices: [{ entity: "Jon", type: "person", choice: "link", chosenPath: "People/Jon B.md" }],
        };
        const links = summarizeRun(run, "a.json").steps.find((s: any) => s.name === "links");
        expect(links.linkDecisions.counts).toEqual({ wrong_note_corrected: 1 });
    });
});

describe("sortReports", () => {
    it("lists runs with notes first, then newest first", () => {
        const reports = [
            { note: "", startedAt: "2026-11-03" },
            { note: "check", startedAt: "2026-11-01" },
            { note: "", startedAt: "2026-11-02" },
            { note: "later note", startedAt: "2026-11-02" },
        ];
        expect(sortReports(reports).map((r: any) => r.startedAt + ":" + r.note)).toEqual([
            "2026-11-02:later note", "2026-11-01:check", "2026-11-03:", "2026-11-02:",
        ]);
    });
});

describe("extractStep (single selected run)", () => {
    it("returns the full step with input, output, details and model calls", () => {
        const run = makeRun({ note: "n" });
        const extracted = extractStep(run, "links", "a.json");
        expect(extracted.note).toBe("n");
        expect(extracted.steps).toEqual([run.steps[1]]);
        expect(extracted.steps[0].input.text).toBe("PRIVATE JOURNAL TEXT");
        expect(extracted.pipelineStep).toEqual(PIPELINE.steps[1]);
        expect(extracted.pipelineChangedOnResume).toBe(false);
    });

    it("names the available steps when the requested one is missing", () => {
        expect(() => extractStep(makeRun(), "nope", "a.json")).toThrow(/Available steps: cleanup, links, final/);
    });

    it("surfaces both step definitions when the pipeline changed on resume", () => {
        const atResume = { steps: [PIPELINE.steps[0], PIPELINE.steps[1], { ...PIPELINE.steps[2], template: "B: {{ links }}" }] };
        const run = makeRun({ pipelineAtResume: atResume });

        const changed = extractStep(run, "final", "a.json");
        expect(changed).toMatchObject({
            pipelineChangedOnResume: true,
            pipelineStepChangedOnResume: true,
            pipelineStep: PIPELINE.steps[2],
            pipelineStepAtResume: atResume.steps[2],
            pipelineDefinitions: { original: PIPELINE, atResume },
        });

        const unchanged = extractStep(run, "links", "a.json");
        expect(unchanged.pipelineChangedOnResume).toBe(true);
        expect(unchanged).toHaveProperty("pipelineDefinitions");
        // extractStep returns a union; narrow to the changed-on-resume branch for type checking.
        if (!("pipelineDefinitions" in unchanged)) throw new Error("expected the changed-on-resume shape");
        expect(unchanged.pipelineStepChangedOnResume).toBe(false);
        expect(unchanged).not.toHaveProperty("pipelineStepAtResume");
        expect(unchanged.pipelineDefinitions.atResume).toBe(atResume);

        expect(summarizeRun(run, "a.json").pipelineChangedOnResume).toBe(true);
    });
});

describe("extractEntityTrace (one entity in one link step)", () => {
    function traceRun() {
        const run = makeRun({ note: "n" });
        const links = run.steps[1] as any;
        links.details.taggedText = "PRIVATE TAGGED TEXT";
        links.details.extractedEntities = [
            { canonicalName: "Jon", type: "person", occurrences: [{ header: null, displayName: "John", sentence: "Saw <entity/> today." }] },
            { canonicalName: "Sam", type: "person", occurrences: [{ header: null, displayName: "Sam", sentence: "PRIVATE OTHER SENTENCE" }] },
        ];
        links.details.suggestions = [{
            entity: links.details.extractedEntities[0],
            candidates: [{ path: "People/Jon A.md" }, { path: "People/Jon B.md" }],
            suggestedPath: "People/Jon A.md", confidence: "likely",
        }];
        links.details.candidatePools = { person: [{ path: "People/Jon A.md" }, { path: "People/Jon B.md" }, { path: "People/PRIVATE.md" }] };
        links.details.reviewPauses = [{ at: "t", choices: [{ entity: { canonicalName: "Jon", type: "person" }, userChoice: "link", reviewNote: "hm" }] }];
        const narrowed = { results: [
            { canonicalName: "Jon", matchingFilePaths: ["People/Jon A.md"] },
            { canonicalName: "Sam", matchingFilePaths: ["PRIVATE"] },
        ] };
        links.modelCalls = [
            { purpose: "entity_tagging", request: { text: "PRIVATE TAGGED TEXT" }, response: "PRIVATE", durationMs: 1 },
            { purpose: "candidate_narrowing", request: { all: "PRIVATE POOL" }, response: JSON.stringify(narrowed), durationMs: 2 },
            {
                purpose: "candidate_selection:person:Jon", request: { prompt: "p" },
                response: JSON.stringify({ reasoning: "context", selectedCandidateId: "candidate_1", confidence: "likely" }), durationMs: 3,
            },
            { purpose: "candidate_selection:person:Sam", request: { prompt: "PRIVATE" }, response: "{}", durationMs: 4 },
        ];
        return run;
    }

    it("returns only that entity's evidence, matched by surface form, and indexes other calls", () => {
        const trace = extractEntityTrace(traceRun(), "links", "john", "a.json");
        expect(JSON.stringify(trace)).not.toContain("PRIVATE");
        expect(trace.entities).toHaveLength(1);
        const [jon] = trace.entities;
        expect(jon).toMatchObject({ entity: "Jon", type: "person", decision: { outcome: "wrong_note_corrected" } });
        expect(jon.occurrences[0].sentence).toBe("Saw <entity/> today.");
        expect(jon.candidateFiles.map((f: any) => f.path)).toEqual(["People/Jon A.md", "People/Jon B.md"]);
        expect(jon.narrowing).toEqual([{ index: 1, durationMs: 2, matchingFilePaths: ["People/Jon A.md"] }]);
        expect(jon.selectionCalls).toHaveLength(1);
        expect(jon.selectionCalls[0]).toMatchObject({ index: 2, parsedResponse: { reasoning: "context" } });
        expect(jon.pausedChoices).toEqual([{ at: "t", userChoice: "link", reviewNote: "hm" }]);
        expect(jon.otherModelCalls.map((c: any) => c.purpose))
            .toEqual(["entity_tagging", "candidate_narrowing", "candidate_selection:person:Sam"]);
    });

    it("explains a missing selection call and lists entities when the name is unknown", () => {
        const run = traceRun();
        (run.steps[1] as any).modelCalls = [];
        expect(extractEntityTrace(run, "links", "Jon", "a.json").entities[0].selectionCallNote).toMatch(/one candidate/);
        expect(() => extractEntityTrace(run, "links", "Nobody", "a.json")).toThrow(/Entities: Jon \(person\), Sam \(person\)/);
    });
});
