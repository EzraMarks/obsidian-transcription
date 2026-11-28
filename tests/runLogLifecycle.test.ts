/**
 * Offline lifecycle test: a pipeline run is paused during wikilink review and resumed,
 * and must produce ONE run log with the same note, the tagger data, candidates, initial
 * suggestion and final human choice. Also checks the run-log reader on that output.
 *
 * No network: global fetch is stubbed (the Obsidian mock's requestUrl uses fetch), and any
 * unexpected URL fails the test. No API key, vault or Obsidian instance needed.
 *   npx vitest run tests/runLogLifecycle.test.ts
 *
 * The plugin glue in main.ts (pausing → SuspendedPipelineState → resume) is mirrored here
 * rather than exercised directly, because main.ts needs a real Obsidian Plugin.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, TFolder } from "obsidian";
import { memoryAdapter } from "./helpers/memoryVault";

const { modalScript } = vi.hoisted(() => ({ modalScript: [] as Array<(args: any[]) => void> }));

vi.mock("src/resolveEntityModal", () => ({
    ResolveEntityModal: class {
        private readonly args: any[];
        constructor(...args: any[]) { this.args = args; }
        open() {
            const next = modalScript.shift();
            if (!next) throw new Error("Unexpected review dialog");
            next(this.args);
        }
    },
}));

import Transcription from "src/main";
import { TranscriptionModal } from "src/transcriptionModal";
import { PipelineEngine } from "src/pipelineEngine";
import { RunLog } from "src/runLog";
import { DEFAULT_SETTINGS } from "src/settings";
import { AutoWikilinkEngine, SuspendedPipelineState, UserCancelledError, UserSuspendedError, type LinkDisplayChoice } from "src/engines/autoWikilinkEngine";
import { SelectionConfidence } from "src/engines/selectionConfidence";
// @ts-ignore -- plain ESM helper without type declarations
import { extractStep, summarizeRun } from "../scripts/lib/runLogReport.mjs";

const PIPELINE = "```yaml\n" + `
steps:
  - name: draft
    type: templating
    description: Draft text
    template: "I met a person named Jon today."
  - name: links
    type: auto_wikilink
    description: Link names
    entity_types:
      - type: person
        match_strategy: phonetic
        files:
          - People/*
    input: "{{ draft }}"
  - name: final
    type: templating
    description: Final text
    template: "Entry: {{ links }}"
`.trim() + "\n```";

const TAGGED = 'I met a <entity id="person" type="person">person</entity> named <entity id="Jon" type="person">Jon</entity> today.';

// The Obsidian mock's classes take constructor arguments; the real typings do not declare them.
const file = (path: string): TFile => new (TFile as any)(path);
const folder = (path: string, children: unknown[]): TFolder => {
    const f = new (TFolder as any)(path, path.split("/").pop() ?? "");
    f.children = children;
    return f;
};

function buildEnv() {
    const pipelineFile = file("Pipelines/Journal.md");
    const journal = file("Journal/2026-W48.md");
    const audio = file("Audio/rec.m4a");
    const jon = file("People/Jon.md");
    // Phonetically far from "Jon", so display-name correction keeps "Jon" as the link text.
    const mike = file("People/Bartholomew.md");
    const people = folder("People", [jon, mike]);
    const root = folder("/", [people]);
    const byPath = new Map<string, TFile>([pipelineFile, journal, audio, jon, mike].map((f) => [f.path, f]));
    const memory = memoryAdapter();

    const vault = {
        adapter: memory.adapter,
        getFileByPath: (p: string) => byPath.get(p) ?? null,
        getAbstractFileByPath: (p: string) => (p === "People" ? people : byPath.get(p) ?? null),
        getRoot: () => root,
        getFolderByPath: () => null,
        getMarkdownFiles: () => [jon, mike],
        read: async (f: TFile) => {
            if (f.path === pipelineFile.path) return PIPELINE;
            throw new Error("Unexpected read: " + f.path);
        },
        cachedRead: async () => "",
        create: async () => { throw new Error("No notes should be created in this test"); },
    };
    const app = {
        vault,
        metadataCache: { getFileCache: () => null, getBacklinksForFile: () => ({ data: new Map() }) },
        fileManager: { processFrontMatter: vi.fn(async () => {}) },
    };
    return { vault, app, memory, pipelineFile, journal, audio };
}

let fetchCalls: string[] = [];

beforeEach(() => {
    fetchCalls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        fetchCalls.push(url);
        if (url !== "https://api.openai.com/v1/chat/completions") throw new Error("Unexpected network call: " + url);
        return new Response(JSON.stringify({ choices: [{ message: { content: TAGGED } }] }), {
            status: 200, headers: { "content-type": "application/json" },
        });
    }));
});

afterEach(() => {
    vi.unstubAllGlobals();
    modalScript.length = 0;
});

describe("recording headings", () => {
    it("groups recordings in note order under the heading above their first link or embed", () => {
        const journal = file("Journal/2026-W48.md");
        const intro = file("Audio/intro.m4a");
        const first = file("Audio/first.m4a");
        const second = file("Audio/second.m4a");
        const third = file("Audio/third.m4a");
        const position = (offset: number) => ({ start: { offset } });
        const getFirstLinkpathDest = vi.fn((link: string) => [intro, first, second, third].find(
            (recording) => recording.name === link,
        ));
        const app = {
            metadataCache: {
                getFileCache: () => ({
                    headings: [
                        { heading: "Tuesday", position: position(40) },
                        { heading: "Monday", position: position(10) },
                        { heading: "Evening", position: position(20) },
                    ],
                    links: [
                        { link: intro.name, position: position(1) },
                        { link: first.name, position: position(50) },
                        { link: second.name, position: position(55) },
                        { link: third.name, position: position(60) },
                    ],
                    embeds: [{ link: first.name, position: position(30) }],
                }),
                getFirstLinkpathDest,
            },
        };
        const modal = Object.assign(
            new TranscriptionModal(app as any, journal, [third, second, intro, first], [], () => {}),
            { app },
        );

        expect(modal["getRecordingGroups"]()).toEqual([
            { files: [intro] },
            { heading: "Evening", files: [first] },
            { heading: "Tuesday", files: [second, third] },
        ]);
        expect(getFirstLinkpathDest).toHaveBeenCalledWith(first.name, journal.path);
    });
});

describe("journal writes", () => {
    it("inserts after links and embeds even while their cached offsets are stale", async () => {
        const note = file("Journal/2026-W48.md");
        const first = file("Audio/first.m4a");
        const second = file("Audio/second.m4a");
        const firstLink = "![[first.m4a|Monday recording]]";
        const secondLink = "[Tuesday recording](Audio/second.m4a)";
        let contents = `## Monday\n${firstLink}\n\n## Tuesday\n${secondLink}\n`;
        const reference = (link: string, original: string) => ({
            link,
            original,
            position: { start: { offset: contents.indexOf(original) } },
        });
        const metadata = {
            embeds: [reference(first.name, firstLink)],
            links: [reference(second.path, secondLink)],
        };
        const plugin = Object.assign(new Transcription({} as any, {} as any), {
            app: {
                metadataCache: {
                    getFileCache: () => metadata,
                    getFirstLinkpathDest: (link: string) => link === first.name ? first : second,
                },
                vault: {
                    process: async (_note: TFile, update: (text: string) => string) => {
                        contents = update(contents);
                    },
                },
            },
        });

        await Promise.all([
            plugin["finishTranscription"](note, first, "First transcript"),
            plugin["finishTranscription"](note, second, "Second transcript"),
        ]);

        const expected = `## Monday\n${firstLink}\nFirst transcript\n\n## Tuesday\n${secondLink}\nSecond transcript\n`;
        expect(contents).toBe(expected);
        contents = contents.replace(secondLink, "");
        await expect(plugin["finishTranscription"](note, second, "Misplaced")).rejects.toThrow("Could not locate");
        expect(contents).toBe(expected.replace(secondLink, ""));
    });

    it("skips a cancelled write after the preceding write finishes", async () => {
        const note = file("Journal/2026-W48.md");
        const controller = new AbortController();
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => { release = resolve; });
        const process = vi.fn(async () => { await waiting; });
        const plugin = Object.assign(new Transcription({} as any, {} as any), { app: { vault: { process } } });

        const first = plugin["finishTranscription"](note, null, "First transcript");
        await Promise.resolve();
        expect(process).toHaveBeenCalledTimes(1);

        const second = plugin["finishTranscription"](note, null, "Cancelled transcript", undefined, controller.signal);
        const cancelled = expect(second).rejects.toBeInstanceOf(UserCancelledError);
        controller.abort();
        release();

        await Promise.all([first, cancelled]);
        expect(process).toHaveBeenCalledTimes(1);
    });
});

describe("batch transcription", () => {
    it("starts every recording in parallel and updates the activity count as each finishes", async () => {
        const plugin = new Transcription({} as any, {} as any);
        plugin.settings = { ...DEFAULT_SETTINGS };
        const activity = { textContent: "", hidden: true } as HTMLElement;
        plugin["transcriptionActivityEl"] = activity;
        const journal = file("Journal/2026-W48.md");
        const pipeline = file("Pipelines/Journal.md");
        const first = file("Audio/first.m4a");
        const second = file("Audio/second.m4a");
        let finishFirst!: () => void;
        const review = new Promise<void>((resolve) => { finishFirst = resolve; });
        const transcribe = vi.spyOn(plugin, "transcribeAndWrite")
            .mockImplementationOnce(() => review)
            .mockResolvedValueOnce(undefined);

        plugin["startRecordings"](journal, [first, second], pipeline);
        const [firstTask, secondTask] = plugin["ongoingTranscriptionTasks"].map(({ task }) => task);
        expect(activity).toMatchObject({ hidden: false, textContent: "Transcribing · 2" });
        await secondTask;
        expect(activity).toMatchObject({ hidden: false, textContent: "Transcribing" });

        expect(transcribe.mock.calls.map(([, recording]) => recording)).toEqual([first, second]);
        const [firstLabel, secondLabel] = transcribe.mock.calls.map((call) => call[4]);
        expect(secondLabel?.()).toBe("1 of 2");
        expect(firstLabel?.()).toBe("2 of 2");
        expect(secondLabel?.()).toBe("1 of 2");

        finishFirst();
        await firstTask;
        expect(activity).toMatchObject({ hidden: true, textContent: "" });

        expect(transcribe.mock.calls.map(([, recording]) => recording)).toEqual([first, second]);
        expect(plugin["ongoingTranscriptionTasks"]).toHaveLength(0);
    });

    it("prepares both recordings while presenting one review at a time", async () => {
        const env = buildEnv();
        const engine = new PipelineEngine({ ...DEFAULT_SETTINGS }, env.vault as any, null, env.app as any);
        let applyFirst: (() => void) | undefined;
        let firstClosed = false;
        modalScript.push(([, selections, , , , onComplete, , , label]) => {
            expect(label).toBe("1 of 2");
            applyFirst = () => {
                firstClosed = true;
                onComplete(selections);
            };
        });
        modalScript.push(([, selections, , , , onComplete, , , label]) => {
            expect(label).toBe("2 of 2");
            expect(firstClosed).toBe(true);
            onComplete(selections);
        });

        let reviewsOpened = 0;
        const batchReviewLabel = () => `${++reviewsOpened} of 2`;
        const first = engine.runPipeline(env.journal, env.audio, env.pipelineFile, undefined, undefined, batchReviewLabel);
        const second = engine.runPipeline(env.journal, file("Audio/another.m4a"), env.pipelineFile, undefined, undefined, batchReviewLabel);

        await vi.waitFor(() => {
            expect(fetchCalls).toHaveLength(2);
            expect(applyFirst).toBeDefined();
        });
        expect(modalScript).toHaveLength(1);
        applyFirst!();
        await Promise.all([first, second]);
        expect(modalScript).toHaveLength(0);
    });
});

describe("run log lifecycle through pause and resume", () => {
    it("keeps one log and one note, and records tagging vs matching corrections", async () => {
        const env = buildEnv();
        const engine = new PipelineEngine({ ...DEFAULT_SETTINGS, openaiKey: "test-key" }, env.vault as any, null, env.app as any);
        const runLog = new RunLog(env.vault as any, "Logs/Journal Transcription", {
            pluginVersion: "test", pipelinePath: env.pipelineFile.path, audioPath: env.audio.path,
        });
        await runLog.save();

        // First review: the user makes choices, then closes the dialog (pause).
        modalScript.push(([, selections, , , , , onSuspend, note, , , taggedText]) => {
            expect(note.value).toBe("");
            expect(taggedText).toBe(TAGGED);
            // The note's title "Jon" is what matched the transcript.
            expect(selections.find((s: any) => s.entityWithFileCandidates.entity.canonicalName === "Jon").suggestionMatch)
                .toEqual({ path: "People/Jon.md", name: "Jon" });
            note.value = "Draft feedback";
            onSuspend(selections.map((s: any) => {
                const isJon = s.entityWithFileCandidates.entity.canonicalName === "Jon";
                return {
                    entity: s.entityWithFileCandidates.entity,
                    candidatePaths: s.entityWithFileCandidates.candidates.map((c: any) => c.enrichedFile.file.path),
                    confidence: s.confidence,
                    userChoice: isJon ? "link" : "ignore",
                    reviewNote: isJon ? "I rarely talk about that Jon." : "Generic word, not a name.",
                    chosenFilePath: isJon ? "People/Bartholomew.md" : undefined,
                };
            }));
        });

        let suspended: UserSuspendedError | undefined;
        try {
            await engine.runPipeline(env.journal, env.audio, env.pipelineFile, runLog);
        } catch (error) {
            if (!(error instanceof UserSuspendedError)) throw error;
            suspended = error;
        }
        expect(suspended).toBeDefined();
        await runLog.setStatus("paused");

        // Mirrors main.ts transcribeAndWrite → SuspendedPipelineState.
        const state: SuspendedPipelineState = {
            parentFilePath: env.journal.path,
            pipelineFilePath: env.pipelineFile.path,
            autoWikilinkStepName: suspended!.stepName ?? "auto_wikilink",
            taggedText: suspended!.taggedText,
            selections: suspended!.selections,
            fileTypeTags: suspended!.fileTypeTags ?? {},
            scopedContext: suspended!.scopedContext ?? {},
            suspendedAt: Date.now(),
            runLog,
        };

        // Second review after resume: paused choices are restored; the user applies them.
        modalScript.push(([, selections, , , , onComplete, , note]) => {
            expect(note.value).toBe("Draft feedback");
            note.value = "\"person\" is a generic word; Jon should link to Bartholomew";
            const byName = Object.fromEntries(selections.map((s: any) => [s.entityWithFileCandidates.entity.canonicalName, s]));
            expect(byName.person.reviewChoice).toBe("ignore");
            expect(byName.person.reviewNote).toBe("Generic word, not a name.");
            expect(byName.Jon.reviewNote).toBe("I rarely talk about that Jon.");
            expect(byName.Jon.reviewChoice).toBe("link");
            expect(byName.Jon.selectedFile.file.path).toBe("People/Bartholomew.md");
            onComplete(selections);
        });

        await runLog.setStatus("running");
        const output = await engine.resumeFromSuspended(state);
        await runLog.writeJournal(async () => {});
        await runLog.setStatus("completed");

        expect(output).toBe("Entry: I met a person named [[Bartholomew|Jon]] today.");
        expect(fetchCalls).toHaveLength(1); // the tagger only; no replays, no extra calls
        expect(modalScript).toHaveLength(0);

        // Exactly one run log file, written repeatedly at the same path.
        expect([...env.memory.files.keys()]).toEqual([runLog.filePath]);
        const run = JSON.parse(env.memory.files.get(runLog.filePath)!);

        expect(Object.keys(run)[0]).toBe("note");
        expect(run.note).toBe("\"person\" is a generic word; Jon should link to Bartholomew");
        expect(run.status).toBe("completed");
        expect(run.journalWrite).toBe("completed");
        expect(run.events.map((e: any) => e.status)).toEqual(["running", "paused", "running", "completed"]);
        expect(run.pipelineAtResume).toBeUndefined();
        expect(run.steps.map((s: any) => [s.name, s.status])).toEqual([
            ["draft", "completed"], ["links", "completed"], ["final", "completed"],
        ]);

        // Replayable inputs and outputs.
        const [draft, links, final] = run.steps;
        expect(draft.input.template).toBe("I met a person named Jon today.");
        expect(draft.output).toBe("I met a person named Jon today.");
        expect(final.input.context.links).toBe("I met a person named [[Bartholomew|Jon]] today.");
        expect(links.input.text).toBe("I met a person named Jon today.");
        expect(links.input.entityTypes[0]).toMatchObject({ type: "person", matchStrategy: "phonetic", filePaths: ["People/Jon.md", "People/Bartholomew.md"] });
        expect(links.output).toBe("I met a person named [[Bartholomew|Jon]] today.");

        // Tagger data: exact request (no credentials) and raw response.
        expect(links.modelCalls).toHaveLength(1);
        expect(links.modelCalls[0].purpose).toBe("entity_tagging");
        expect(links.modelCalls[0].response).toBe(TAGGED);
        expect(JSON.stringify(links.modelCalls[0].request)).toContain("I met a person named Jon today.");
        expect(JSON.stringify(run)).not.toContain("test-key");
        expect(links.details.taggedText).toBe(TAGGED);
        expect(links.details.extractedEntities.map((e: any) => e.canonicalName)).toEqual(["person", "Jon"]);
        expect(Object.keys(links.details.candidatePools)).toEqual(["person"]);

        // Initial suggestion is preserved across the pause; final choice is classified.
        const suggestion = links.details.suggestions.find((s: any) => s.entity.canonicalName === "Jon");
        expect(suggestion).toMatchObject({ suggestedPath: "People/Jon.md", confidence: "likely" });
        expect(links.details.reviewPauses).toHaveLength(1);
        expect(typeof links.details.reviewDurationMs).toBe("number");

        const decisions = Object.fromEntries(links.details.decisions.map((d: any) => [d.entity, d]));
        expect(decisions.person).toMatchObject({
            choice: "ignore", outcome: "left_unlinked", candidatePaths: [], reviewNote: "Generic word, not a name.",
        });
        expect(decisions.person.suggestedPath).toBeUndefined();
        expect(decisions.Jon).toMatchObject({
            choice: "link", outcome: "wrong_note_corrected", issue: "wrong_note_suggested",
            suggestedPath: "People/Jon.md", chosenPath: "People/Bartholomew.md", candidatePaths: ["People/Jon.md"],
            surfaceForms: ["Jon"], reviewNote: "I rarely talk about that Jon.",
        });

        // Reader: metadata view leads with the note and summarizes decisions compactly.
        const summary = summarizeRun(run, "run.json");
        expect(Object.keys(summary)[0]).toBe("note");
        const linkSummary = summary.steps.find((s: any) => s.name === "links").linkDecisions;
        expect(linkSummary.counts).toEqual({ left_unlinked: 1, wrong_note_corrected: 1 });
        expect(linkSummary.feedback).toMatchObject([
            { entity: "person", type: "person", note: "Generic word, not a name." },
            { entity: "Jon", type: "person", note: "I rarely talk about that Jon." },
        ]);
        expect(linkSummary.corrections).toEqual([
            "\"Jon\" (person): wrong note; suggested People/Jon.md, chose People/Bartholomew.md",
            "\"person\" (person): left unlinked",
        ]);
        expect(JSON.stringify(summary)).not.toContain("I met a person");

        // Reader: full step extraction from this single run.
        const extracted = extractStep(run, "links", "run.json");
        expect(extracted.note).toBe(run.note);
        expect(extracted.steps[0]).toEqual(links);
        expect(extracted.pipelineStep.type).toBe("auto_wikilink");
        expect(extracted.pipelineChangedOnResume).toBe(false);
        expect(extracted).not.toHaveProperty("pipelineStepAtResume");
    });

    it.each([
        {
            choice: "transcript text",
            displayChoice: { kind: "transcript" } satisfies LinkDisplayChoice,
            expected: "### jon and Jon\n[[Jon|jon]] called.\nLater, [[Jon|my friend]] emailed.",
            aliasWrites: 0,
        },
        {
            choice: "an explicitly chosen new alias",
            displayChoice: { kind: "new-alias", name: "Jon from work $&" } satisfies LinkDisplayChoice,
            expected: "### Jon from work $& and Jon from work $&\n[[Jon|Jon from work $&]] called.\nLater, [[Jon|Jon from work $&]] emailed.",
            aliasWrites: 1,
        },
    ])("uses $choice for each mention after resuming", async ({ displayChoice, expected, aliasWrites }) => {
        const env = buildEnv();
        const engine = new AutoWikilinkEngine({ ...DEFAULT_SETTINGS }, env.vault as any, null, env.app as any);
        const state: SuspendedPipelineState = {
            parentFilePath: env.journal.path,
            pipelineFilePath: env.pipelineFile.path,
            autoWikilinkStepName: "links",
            taggedText: [
                '### <entity id="Jon" type="person">jon</entity> and Jon',
                '<entity id="Jon" type="person">jon</entity> called.',
                'Later, <entity id="Jon" type="person">my friend</entity> emailed.',
            ].join("\n"),
            selections: [{
                entity: { canonicalName: "Jon", type: "person", occurrences: [] },
                candidatePaths: ["People/Jon.md"],
                confidence: SelectionConfidence.Likely,
                userChoice: "link",
                chosenFilePath: "People/Jon.md",
                displayChoice,
            }],
            fileTypeTags: {},
            scopedContext: {},
            suspendedAt: Date.now(),
        };
        modalScript.push(([, selections, , , , onComplete]) => {
            expect(selections[0].displayChoice).toEqual(displayChoice);
            onComplete(selections);
        });

        const output = await engine.resumeAutoWikilink(state);

        expect(output).toBe(expected);
        expect(env.app.fileManager.processFrontMatter).toHaveBeenCalledTimes(aliasWrites);
        expect(fetchCalls).toHaveLength(0);
    });

    it("removes a confirmed saved misspelling once, after resume, from the note's current frontmatter", async () => {
        const env = buildEnv();
        // The note's frontmatter as it is when the review is applied, including an edit made while paused.
        const frontmatter: Record<string, Record<string, unknown>> = {
            "People/Jon.md": { aliases: ["Jonathan"], misspellings: ["Jahn", "Jhon (added while paused)", "Jonny"] },
        };
        env.app.metadataCache.getFileCache = ((f: TFile) => ({ frontmatter: frontmatter[f.path] })) as any;
        env.app.fileManager.processFrontMatter = vi.fn(async (f: TFile, fn: (fm: Record<string, unknown>) => void) => {
            fn(frontmatter[f.path] ??= {});
        }) as any;
        const engine = new AutoWikilinkEngine({ ...DEFAULT_SETTINGS }, env.vault as any, null, env.app as any);
        const saved = (canonicalName: string, extra: object) => ({
            entity: { canonicalName, type: "person", occurrences: [] },
            candidatePaths: ["People/Jon.md"],
            confidence: SelectionConfidence.Likely,
            userChoice: "ignore" as const,
            ...extra,
        });
        const state: SuspendedPipelineState = {
            parentFilePath: env.journal.path,
            pipelineFilePath: env.pipelineFile.path,
            autoWikilinkStepName: "links",
            taggedText: '<entity id="Jahn" type="person">Jahn</entity> and <entity id="jahn" type="person">jahn</entity> and <entity id="Old" type="person">Old</entity>.',
            selections: [
                saved("Jahn", { suggestionMatch: { path: "People/Jon.md", name: "Jahn" }, removeMisspelling: { path: "People/Jon.md", name: "Jahn" } }),
                // A second entity marking the same misspelling (different case) applies once.
                saved("jahn", { removeMisspelling: { path: "People/Jon.md", name: "jahn" } }),
                // Saved by an older version: no new fields; a malformed value is ignored.
                saved("Old", { removeMisspelling: { path: 7 } as any }),
            ],
            fileTypeTags: {},
            scopedContext: {},
            suspendedAt: Date.now(),
        };
        modalScript.push(([, selections, , , , onComplete, , , , , taggedText]) => {
            expect(taggedText).toBe(state.taggedText);
            expect(selections[0].suggestionMatch).toEqual({ path: "People/Jon.md", name: "Jahn" });
            expect(selections[0].removeMisspelling).toEqual({ path: "People/Jon.md", name: "Jahn" });
            expect(selections[2].suggestionMatch).toBeUndefined();
            expect(selections[2].removeMisspelling).toBeUndefined();
            onComplete(selections);
        });

        const loggedStep = { details: {} } as any;
        const output = await engine.resumeAutoWikilink(state, loggedStep);

        expect(output).toBe("Jahn and jahn and Old.");
        expect(env.app.fileManager.processFrontMatter).toHaveBeenCalledTimes(1);
        expect(frontmatter["People/Jon.md"]).toEqual({ aliases: ["Jonathan"], misspellings: ["Jhon (added while paused)", "Jonny"] });
        expect(loggedStep.details.decisions[0].removedMisspelling).toEqual({ path: "People/Jon.md", name: "Jahn" });
        expect(loggedStep.details.decisions[2]).not.toHaveProperty("removedMisspelling");
    });

    it("leaves saved misspellings alone when the review is paused or cancelled", async () => {
        const env = buildEnv();
        const engine = new AutoWikilinkEngine({ ...DEFAULT_SETTINGS }, env.vault as any, null, env.app as any);
        const state: SuspendedPipelineState = {
            parentFilePath: env.journal.path,
            pipelineFilePath: env.pipelineFile.path,
            autoWikilinkStepName: "links",
            taggedText: '<entity id="Jahn" type="person">Jahn</entity>.',
            selections: [{
                entity: { canonicalName: "Jahn", type: "person", occurrences: [] },
                candidatePaths: ["People/Jon.md"],
                confidence: SelectionConfidence.Likely,
                userChoice: "ignore",
                removeMisspelling: { path: "People/Jon.md", name: "Jahn" },
            }],
            fileTypeTags: {},
            scopedContext: {},
            suspendedAt: Date.now(),
        };
        modalScript.push(([, selections, , , , , onSuspend]) => onSuspend(selections.map((s: any) => ({
            entity: s.entityWithFileCandidates.entity, candidatePaths: [], confidence: s.confidence,
            userChoice: "ignore", removeMisspelling: s.removeMisspelling,
        }))));
        const paused = await engine.resumeAutoWikilink(state).catch((e) => e);
        expect(paused).toBeInstanceOf(UserSuspendedError);
        expect(paused.selections[0].removeMisspelling).toEqual({ path: "People/Jon.md", name: "Jahn" });

        modalScript.push(([, , , , , onComplete]) => onComplete(null));
        await expect(engine.resumeAutoWikilink(state)).rejects.toBeInstanceOf(UserCancelledError);
        expect(env.app.fileManager.processFrontMatter).not.toHaveBeenCalled();
    });

    it("keeps only safe error classes when a provider call fails", async () => {
        const env = buildEnv();
        vi.stubGlobal("fetch", vi.fn(async () => {
            throw new Error("upstream 401: Authorization Bearer test-key; body I met a person named Jon today.");
        }));
        const engine = new PipelineEngine({ ...DEFAULT_SETTINGS, openaiKey: "test-key" }, env.vault as any, null, env.app as any);
        const runLog = new RunLog(env.vault as any, "Logs", {
            pluginVersion: "test", pipelinePath: env.pipelineFile.path, audioPath: env.audio.path,
        });
        const failure = await engine.runPipeline(env.journal, env.audio, env.pipelineFile, runLog).catch((e) => e);
        expect(failure).toBeInstanceOf(Error);
        await runLog.setStatus("failed", failure);

        const raw = env.memory.files.get(runLog.filePath)!;
        const run = JSON.parse(raw);
        expect(run).toMatchObject({ status: "failed", errorType: "Error" });
        const links = run.steps.find((s: any) => s.name === "links");
        expect(links).toMatchObject({ status: "failed", errorType: "Error" });
        expect(links.modelCalls).toHaveLength(1);
        expect(links.modelCalls[0]).toMatchObject({ purpose: "entity_tagging", errorType: "Error" });
        expect(links.modelCalls[0]).not.toHaveProperty("response");
        expect(raw).not.toContain("upstream 401");
        expect(raw).not.toContain("test-key");
        expect(raw).not.toContain("errorMessage");
    });

    it("does not hang when the tagger finds no entities", async () => {
        const env = buildEnv();
        vi.stubGlobal("fetch", vi.fn(async () => new Response(
            JSON.stringify({ choices: [{ message: { content: "I met a person named Jon today." } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
        )));
        const engine = new PipelineEngine({ ...DEFAULT_SETTINGS, openaiKey: "test-key" }, env.vault as any, null, env.app as any);
        const runLog = new RunLog(env.vault as any, "Logs", {
            pluginVersion: "test", pipelinePath: env.pipelineFile.path, audioPath: env.audio.path,
        });
        const output = await engine.runPipeline(env.journal, env.audio, env.pipelineFile, runLog);
        expect(output).toBe("Entry: I met a person named Jon today.");
        const run = JSON.parse(env.memory.files.get(runLog.filePath)!);
        expect(run.steps.find((s: any) => s.name === "links").details.decisions).toEqual([]);
    });
});
