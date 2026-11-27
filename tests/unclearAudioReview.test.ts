/**
 * Offline tests for the opt-in unclear-audio check: request concurrency, opt-in, fallbacks,
 * cancellation, automatic markers, the wording check, the summary shown in the entity review (or
 * as a notice), and safe text application. Synthetic text and bytes only; fetch is stubbed and
 * fails on any unexpected URL.
 *   npx vitest run tests/unclearAudioReview.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";

const { detectorFault } = vi.hoisted(() => ({ detectorFault: { mode: "none" as "none" | "throw" | "bad_range" } }));

vi.mock("src/engines/unclearAudioDetector", async (importOriginal) => {
    const actual = await importOriginal<typeof import("src/engines/unclearAudioDetector")>();
    return {
        ...actual,
        detectUnclearAudio: (...args: Parameters<typeof actual.detectUnclearAudio>) => {
            if (detectorFault.mode === "throw") throw new Error("alignment exploded");
            const report = actual.detectUnclearAudio(...args);
            if (detectorFault.mode === "bad_range") report.spans.forEach((s) => { s.primary = { start: 3, end: 1 }; });
            return report;
        },
    };
});

import { PipelineEngine } from "src/pipelineEngine";
import { DEFAULT_SETTINGS } from "src/settings";
import { UserCancelledError, UserSuspendedError } from "src/engines/autoWikilinkEngine";
import { applyAudioDecisions, audioNotice, formatRange, markedSeconds, restoreAudioMarkers } from "src/unclearAudioReview";
import type { UnclearSpan } from "src/engines/unclearAudioDetector";
import { buildRequest, isSmallDifference, triageSmallDifferences } from "src/engines/semanticTriage";
import { splitIncompleteTail } from "src/engines/audioTranscriptionEngine";
import { RunLog } from "src/runLog";
import { memoryAdapter } from "./helpers/memoryVault";

const TRANSCRIBE = "https://api.openai.com/v1/audio/transcriptions";
const CHAT = "https://api.openai.com/v1/chat/completions";
const RESPONSES = "https://api.openai.com/v1/responses";

const SEGMENTS = [
    { start: 0, end: 5, text: " I walked down to the harbour with Marta this morning." },
    { start: 5, end: 10, text: " We talked about the garden plans for next spring." },
    { start: 10, end: 15, text: " Later I called my brother about the cabin trip." },
];
const PRIMARY = SEGMENTS.map((s) => s.text).join("").trim();
const VERBOSE = { text: PRIMARY, segments: SEGMENTS };
const SECOND = PRIMARY.replace("garden plans for next spring", "guard and planks for the sprint");
const MARKED = /the \(not transcribed 0:07–0:10\) Later/;

/** Review on, wording check off: the tests that are not about the wording check make no Responses call. */
const ON = "    unclear_audio_review: true\n    unclear_audio_semantic_check: false\n";

function pipeline(audioStep: string, rest = CLEANUP) {
    return "```yaml\nsteps:\n  - name: transcription\n    type: audio_transcription\n    description: t\n" +
        `    file: "{{ input_file }}"\n${audioStep}${rest}` + "```";
}
const CLEANUP = `  - name: cleanup
    type: llm
    description: c
    model: { name: test-model, temperature: 0 }
    prompt:
      - role: user
        content: "{{ transcription }}"
`;
const LINKS = "  - name: links\n    type: auto_wikilink\n    description: l\n    entity_types: []\n    input: \"{{ cleanup }}\"\n" +
    "  - name: final\n    type: templating\n    description: f\n    template: \"{{ links }}\"\n";

/** Both passes use whisper-1, so requests are told apart by body: timestamps vs. explicit temperature. */
type Role = "primary" | "second" | "plain";
interface AudioCall { role: Role; model: string; form: FormData; signal?: AbortSignal; auth: string; respond: (body: unknown, status?: number) => void }
interface SemanticCall { body: any; signal?: AbortSignal; respond: (body: unknown, status?: number) => void }
let audioCalls: AudioCall[];
let semanticCalls: SemanticCall[];
const call = (role: Role, from = 0) => audioCalls.slice(from).find((c) => c.role === role)!;
let chatPrompts: string[];
let chatInstructions: string[];
let rewriteCleanup: (content: string) => string;
let readBinary: ReturnType<typeof vi.fn>;

function env(pipelineText: string) {
    const files = new Map(["Pipelines/P.md", "Journal/J.md", "Audio/rec.m4a"].map((p) => [p, new (TFile as any)(p)]));
    readBinary = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
    const vault = {
        getFileByPath: (p: string) => files.get(p) ?? null,
        read: async () => pipelineText,
        readBinary,
    };
    const app = { vault, metadataCache: { getFileCache: () => null } };
    const engine = new PipelineEngine({ ...DEFAULT_SETTINGS, openaiKey: "test-key" }, vault as any, null, app as any);
    const notify = vi.spyOn(engine as any, "notify").mockImplementation(() => undefined);
    const run = (signal?: AbortSignal, runLog?: RunLog) =>
        engine.runPipeline(files.get("Journal/J.md"), files.get("Audio/rec.m4a"), files.get("Pipelines/P.md"), runLog, signal);
    return { engine, run, notify };
}
const notices = (notify: ReturnType<typeof vi.fn>) => notify.mock.calls.map(([message]) => message as string);

/** Wait for both requests of one recording, then answer them. */
async function answer(primary: unknown, second: unknown, from = 0, primaryStatus = 200, secondStatus = 200) {
    await vi.waitFor(() => expect(audioCalls.length).toBeGreaterThanOrEqual(from + 2));
    call("second", from).respond(second, secondStatus);
    call("primary", from).respond(primary, primaryStatus);
}

const newRunLog = (memory = memoryAdapter()) =>
    new RunLog({ adapter: memory.adapter } as any, "Logs", { pluginVersion: "t", pipelinePath: "p", audioPath: "a" });

beforeEach(() => {
    audioCalls = [];
    semanticCalls = [];
    chatPrompts = [];
    chatInstructions = [];
    rewriteCleanup = (content) => "Clean: " + content;
    vi.stubGlobal("fetch", vi.fn((url: string, init: any) => {
        if (url === CHAT) {
            const messages = JSON.parse(init.body).messages as { role: string; content: string }[];
            chatInstructions.push(...messages.filter(({ role }) => role === "system").map(({ content }) => content));
            const content = messages.at(-1)!.content;
            chatPrompts.push(content);
            return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: rewriteCleanup(content) } }] })));
        }
        const pending = (record: (respond: (body: unknown, status?: number) => void) => void) =>
            new Promise((resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                record((body, status = 200) => resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
            });
        if (url === RESPONSES) return pending((respond) => semanticCalls.push({ body: JSON.parse(init.body), signal: init.signal, respond }));
        if (url !== TRANSCRIBE) return Promise.reject(new Error("Unexpected network call: " + url));
        const form = init.body as FormData;
        const role: Role = form.has("temperature") ? "second" : form.get("response_format") === "verbose_json" ? "primary" : "plain";
        return pending((respond) => audioCalls.push({
            role, model: String(form.get("model")), form, signal: init.signal, auth: init.headers.Authorization, respond,
        }));
    }));
});

afterEach(() => {
    vi.unstubAllGlobals();
    detectorFault.mode = "none";
});

describe("opt-in", () => {
    it("leaves existing pipelines on the single, unchanged whisper-1 request", async () => {
        const { run, notify } = env(pipeline("", ""));
        const result = run();
        await vi.waitFor(() => expect(audioCalls).toHaveLength(1));
        expect(audioCalls[0].model).toBe("whisper-1");
        expect(audioCalls[0].role).toBe("plain");
        expect(["response_format", "timestamp_granularities[]", "temperature"].some((k) => audioCalls[0].form.has(k))).toBe(false);
        audioCalls[0].respond({ text: PRIMARY });
        expect(await result).toBe(PRIMARY);
        expect(notify).not.toHaveBeenCalled();
    });

    it("rejects a non-boolean setting, or the wording check without the check itself", async () => {
        await expect(env(pipeline("    unclear_audio_review: yes\n")).run()).rejects.toThrow(/unclear_audio_review must be true or false/);
        await expect(env(pipeline("    unclear_audio_semantic_check: true\n", "")).run()).rejects.toThrow(/needs unclear_audio_review/);
        expect(audioCalls).toHaveLength(0);
    });
});

describe("transcription with check", () => {
    it("reads the file once and sends both requests in parallel with the same key", async () => {
        const { run } = env(pipeline(ON));
        const result = run();
        await vi.waitFor(() => expect(audioCalls).toHaveLength(2));
        expect(readBinary).toHaveBeenCalledTimes(1);
        const primary = call("primary"), second = call("second");
        // Same model; the primary keeps Whisper's default temperature, the second pass sets one.
        expect([primary.model, second.model]).toEqual(["whisper-1", "whisper-1"]);
        expect(primary.form.has("temperature")).toBe(false);
        expect(second.form.get("temperature")).toBe("0.2");
        for (const c of [primary, second]) {
            expect(c.form.get("response_format")).toBe("verbose_json");
            expect(c.form.get("timestamp_granularities[]")).toBe("segment");
        }
        expect(audioCalls.map((c) => c.auth)).toEqual(["Bearer test-key", "Bearer test-key"]);
        await answer(VERBOSE, { text: PRIMARY });
        expect(await result).toBe("Clean: " + PRIMARY);
    });

    it("keeps the primary unchecked, and says so, when the second pass fails, is empty or is not JSON", async () => {
        for (const [second, status, reason] of [
            [{ error: "x" }, 500, "the second transcription failed"],
            [{ text: "  " }, 200, "the second transcription was empty"],
            ["not json", 200, "the second transcription failed"],
        ] as const) {
            const { run, notify } = env(pipeline(ON));
            const result = run();
            await answer(VERBOSE, second, audioCalls.length, 200, status);
            expect(await result).toBe("Clean: " + PRIMARY);
            expect(notices(notify)).toEqual([`rec.m4a: not checked for unclear audio (${reason}).`]);
        }
    });

    it("keeps the primary and stops the second pass when timestamps are unusable", async () => {
        const { run, notify } = env(pipeline(ON));
        const result = run();
        await vi.waitFor(() => expect(audioCalls).toHaveLength(2));
        call("primary").respond({ text: PRIMARY, segments: [] });
        expect(await result).toBe("Clean: " + PRIMARY);
        expect(call("second").signal?.aborted).toBe(true);
        expect(notices(notify)).toEqual(["rec.m4a: not checked for unclear audio (no timestamps)."]);
    });

    it("keeps the exact primary when the comparison throws or yields unusable ranges", async () => {
        for (const mode of ["throw", "bad_range"] as const) {
            detectorFault.mode = mode;
            const { run, notify } = env(pipeline(ON));
            const result = run();
            await answer(VERBOSE, { text: SECOND }, audioCalls.length);
            expect(await result).toBe("Clean: " + PRIMARY);
            expect(notices(notify)).toEqual(["rec.m4a: not checked for unclear audio (the comparison failed)."]);
        }
    });

    it("fails the step on a primary failure and stops the second pass", async () => {
        const { run } = env(pipeline(ON));
        const result = run();
        await vi.waitFor(() => expect(audioCalls).toHaveLength(2));
        call("primary").respond({}, 500);
        await expect(result).rejects.toThrow("Transcription API error: 500");
        expect(audioCalls.every((c) => c.signal?.aborted)).toBe(true);
    });

    it("aborts both requests on cancellation", async () => {
        const { run } = env(pipeline(ON));
        const controller = new AbortController();
        const result = run(controller.signal);
        await vi.waitFor(() => expect(audioCalls).toHaveLength(2));
        controller.abort();
        await expect(result).rejects.toBeInstanceOf(UserCancelledError);
        expect(audioCalls.every((c) => c.signal?.aborted)).toBe(true);
    });
});

describe("automatic markers", () => {
    it("logs a mangled ID at the cleanup step and in the run summary without leaking it into the journal", async () => {
        rewriteCleanup = (text) => text.replace(/id="1-[a-z]{5}"/, 'id="1-00000"');
        const memory = memoryAdapter();
        const runLog = newRunLog(memory);
        const { run } = env(pipeline(ON));
        const result = run(undefined, runLog);
        await answer(VERBOSE, { text: SECOND });
        const output = await result;
        expect(output).not.toContain("<audio-gap");
        expect(output).toContain("(not transcribed 0:07–0:10)");
        await runLog.save();
        const saved = JSON.parse([...memory.files.values()][0]);
        const counts = { missing: 1, reformatted: 0, duplicated: 0, unrecognized: 1 };
        expect(saved.steps[1].details.audioGapChanges).toEqual(counts);
        expect(saved.audioGapChanges).toEqual(counts);
    });

    it("marks an unresolved disagreement without any dialog, keeps the guess out of later steps, and reports it once", async () => {
        const memory = memoryAdapter();
        const runLog = newRunLog(memory);
        const { run, notify } = env(pipeline(ON));
        const result = run(undefined, runLog);
        await answer(VERBOSE, { text: SECOND });
        const output = await result;
        expect(chatPrompts).toHaveLength(1);
        expect(chatPrompts[0]).toMatch(/^I walked .* about the <audio-gap id="1-[a-z]{5}" \/> Later I called .*trip\.$/);
        expect(chatInstructions).toEqual([expect.stringContaining("Copy every <audio-gap ... /> tag exactly as written.")]);
        expect(output).toMatch(MARKED);
        expect(output).not.toMatch(/garden|guard/);
        expect(notices(notify)).toEqual(["rec.m4a: 3 s of 0:15 not transcribed (20%), 1 passage."]);
        await runLog.save();
        const saved = [...memory.files.values()].join("\n");
        expect(JSON.parse(saved).steps[0].details.unclearAudio).toEqual({
            status: "marked", agreement: expect.any(Number), durationSeconds: 15, flagged: 1, marked: 1, markedSeconds: 3,
            unchecked: 0, uncheckedSeconds: 0,
        });
        expect(saved).not.toMatch(/guard|planks|sprint/); // nothing from the second pass
    });

    it("writes the marker even when the audio step is the last step", async () => {
        const { run } = env(pipeline(ON, ""));
        const result = run();
        await answer(VERBOSE, { text: SECOND });
        expect(await result).toMatch(/^I walked .* the \(not transcribed 0:07–0:10\) Later .*trip\.$/);
    });

    it("leaves agreeing transcripts exactly as returned, with nothing to report", async () => {
        const raw = PRIMARY.replace("morning. We", "morning.  We") + "\n";
        const { run, notify } = env(pipeline(ON, ""));
        const result = run();
        await answer({ ...VERBOSE, text: raw }, { text: PRIMARY.replace("Marta", "Martha") });
        expect(await result).toBe(raw);
        expect(notify).not.toHaveBeenCalled();
    });

    it("marks wholly different transcripts as one passage rather than keeping either guess", async () => {
        const { run, notify } = env(pipeline(ON, ""));
        const result = run();
        await answer(VERBOSE, { text: "Quarterly earnings guidance improved across every regional segment." });
        expect(await result).toBe("(not transcribed 0:00–0:15)");
        expect(notices(notify)).toEqual(["rec.m4a: 15 s of 0:15 not transcribed (100%), 1 passage."]);
    });

    it("leaves a disagreement unmarked, and says it could not be checked, where the second pass was degenerate", async () => {
        const second = {
            text: SECOND,
            segments: [
                { ...SEGMENTS[0], compression_ratio: 1.4 },
                { start: 5, end: 10, text: " We talked about the guard and planks for the sprint.", compression_ratio: 3.1 },
                { ...SEGMENTS[2], compression_ratio: 1.4 },
            ],
        };
        const { run, notify } = env(pipeline(ON, ""));
        const result = run();
        await answer(VERBOSE, second);
        expect(await result).toBe(PRIMARY);
        expect(notices(notify)).toEqual(["rec.m4a: 3 s could not be checked."]);
    });

    it("shows the summary in the entity review instead of a notice", async () => {
        const { engine, run, notify } = env(pipeline(ON, CLEANUP + LINKS));
        let shownText: string | undefined;
        vi.spyOn(engine["autoWikilinkEngine"], "applyAutoWikilink").mockImplementation(async (input: string, ...rest: any[]) => {
            const notice = rest[5];
            shownText = notice?.text;
            notice.shown = true; // what the review does when it renders
            return input;
        });
        const result = run();
        await answer(VERBOSE, { text: SECOND });
        expect(await result).toMatch(MARKED);
        expect(shownText).toBe("rec.m4a: 3 s of 0:15 not transcribed (20%), 1 passage.");
        expect(notify).not.toHaveBeenCalled();
    });

    it("falls back to a notice when the entity review never opens (nothing to link)", async () => {
        const { engine, run, notify } = env(pipeline(ON, CLEANUP + LINKS));
        vi.spyOn(engine["autoWikilinkEngine"], "applyAutoWikilink").mockImplementation(async (input: string) => input);
        const result = run();
        await answer(VERBOSE, { text: SECOND });
        expect(await result).toMatch(MARKED);
        expect(notices(notify)).toEqual(["rec.m4a: 3 s of 0:15 not transcribed (20%), 1 passage."]);
    });

    it("carries markers and the summary through an entity pause, and shows it again on resume without re-uploading", async () => {
        const { engine, run, notify } = env(pipeline(ON, CLEANUP + LINKS));
        const linker = engine["autoWikilinkEngine"];
        vi.spyOn(linker, "applyAutoWikilink").mockImplementation(async (_input: string, ...rest: any[]) => {
            rest[5].shown = true;
            throw new UserSuspendedError("tagged", []);
        });
        const result = run();
        await answer(VERBOSE, { text: SECOND });
        const paused = await result.catch((e) => e);
        expect(paused).toBeInstanceOf(UserSuspendedError);
        expect(Object.keys(paused.audioMarkers)).toEqual([expect.stringMatching(/^<audio-gap id="1-[a-z]{5}" \/>$/)]);
        expect(paused.audioNotes).toEqual(["rec.m4a: 3 s of 0:15 not transcribed (20%), 1 passage."]);

        let resumedNotice: any;
        vi.spyOn(linker, "resumeAutoWikilink").mockImplementation(async (state: any, _step: any, _signal: any, notice: any) => {
            resumedNotice = notice;
            notice.shown = true;
            return `Linked: ${state.scopedContext.cleanup}`;
        });
        const resumed = await engine.resumeFromSuspended({
            parentFilePath: "Journal/J.md", pipelineFilePath: "Pipelines/P.md", autoWikilinkStepName: "links",
            taggedText: "tagged", selections: [], fileTypeTags: {}, scopedContext: paused.scopedContext,
            audioMarkers: paused.audioMarkers, audioNotes: paused.audioNotes, suspendedAt: 0,
        });
        expect(resumedNotice.text).toBe(paused.audioNotes[0]);
        expect(resumed).toMatch(/^Linked: Clean: .*the \(not transcribed 0:07–0:10\) Later/);
        expect(audioCalls).toHaveLength(2);
        expect(notify).not.toHaveBeenCalled();
    });

    it("resumes an older paused link review that has no audio summary", async () => {
        const { engine, notify } = env(pipeline(ON, CLEANUP + LINKS));
        let resumedNotice: unknown = "unset";
        vi.spyOn(engine["autoWikilinkEngine"], "resumeAutoWikilink").mockImplementation(async (_s: any, _l: any, _g: any, notice: any) => {
            resumedNotice = notice;
            return "Linked";
        });
        const resumed = await engine.resumeFromSuspended({
            parentFilePath: "Journal/J.md", pipelineFilePath: "Pipelines/P.md", autoWikilinkStepName: "links",
            taggedText: "tagged", selections: [], fileTypeTags: {}, scopedContext: {}, suspendedAt: 0,
        });
        expect(resumed).toBe("Linked");
        expect(resumedNotice).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
    });
});

describe("coverage", () => {
    // 80 s recording; the second pass covers only the first 20 s or so.
    const LONG = [
        { start: 0, end: 20, text: " I walked down to the harbour with Marta and we watched the old ferry come in slowly." },
        { start: 20, end: 40, text: " Afterwards we bought bread at the corner bakery and talked about her new job in town." },
        { start: 40, end: 60, text: " In the afternoon I repainted the fence behind the shed and fixed the gate latch too." },
        { start: 60, end: 80, text: " Then I cooked a big pot of soup and read on the porch until it got dark outside." },
    ];
    const LONG_TEXT = LONG.map((s) => s.text).join("").trim();

    it("marks early disagreements but leaves an apparently missing tail unmarked and reports it", async () => {
        const memory = memoryAdapter();
        const runLog = newRunLog(memory);
        const { run, notify } = env(pipeline(ON, ""));
        const result = run(undefined, runLog);
        const early = "I walked down to the harbour with Marta and we watched the grey cargo boat come in slowly. Afterwards we bought bread";
        await answer({ text: LONG_TEXT, segments: LONG }, { text: early });
        const output = await result;
        expect(output).toMatch(/watched the \(not transcribed 0:\d\d–0:\d\d\) come in slowly\. Afterwards/);
        expect(output).toContain("Then I cooked a big pot of soup and read on the porch until it got dark outside.");
        expect(notices(notify)).toEqual([expect.stringMatching(/^rec\.m4a: \d s of 1:20 not transcribed \(\d%\), 1 passage; not checked after 0:2\d\.$/)]);
        await runLog.save();
        const details = JSON.parse([...memory.files.values()].join("\n")).steps[0].details.unclearAudio;
        expect(details.incompleteFrom).toBeGreaterThan(20);
        expect(details.incompleteFrom).toBeLessThan(30);
    });

    it("also treats a tail where the second pass has only a few stray words as incomplete", () => {
        const span = (kind: string, primaryText: string, alternateText: string, startTime: number, endTime: number) =>
            ({ kind, primary: { start: 0, end: 1 }, primaryText, alternateText, startTime, endTime }) as UnclearSpan;
        const long = Array(60).fill("word").join(" ");
        const early = span("conflict", "old ferry", "grey cargo boat", 5, 7);
        expect(splitIncompleteTail([early, span("conflict", long, "boat drift", 30, 80)], 80)).toEqual({ spans: [early], incompleteFrom: 30 });
        // The second pass's own timestamps reaching the end overrule the guess: it is a real disagreement.
        expect(splitIncompleteTail([early, span("conflict", long, "boat drift", 30, 80)], 80, 79).incompleteFrom).toBeUndefined();
        expect(splitIncompleteTail([early, span("conflict", long, "boat drift", 30, 80)], 80, 31).incompleteFrom).toBe(30);
        // A short or mid-recording range, or a real sustained conflict, is left as a disagreement.
        for (const tail of [span("unconfirmed", "thank you", "", 75, 80), span("conflict", long, long, 30, 80), span("unconfirmed", long, "", 10, 50)]) {
            expect(splitIncompleteTail([early, tail], 80).incompleteFrom).toBeUndefined();
        }
    });
});

describe("wording check (Responses)", () => {
    // Only the check itself is configured: the wording check is on by default.
    const SEM = "    unclear_audio_review: true\n";
    const SEGS = [
        { start: 0, end: 5, text: " I woke at 1.30am, and walked down to the harbour." },
        { start: 5, end: 10, text: " We talked about the garden plans for next spring." },
        { start: 10, end: 15, text: " Later I called my brother about the cabin trip." },
    ];
    const TEXT = SEGS.map((s) => s.text).join("").trim();
    const VERB = { text: TEXT, segments: SEGS };
    // Three flags the unchanged detector raises: a time written differently (a false flag seen on
    // real audio), a one-sided filler phrase (likewise), and a real two-word change.
    const ALT = "I woke at 1:30 a.m. and walked down to the harbour. Like a, what is it, we talked about the garden plans " +
        "for next spring. Later I called my brother about the garage sale.";

    /** A completed Responses reply whose single output_text is `text` (or JSON of `{ items }`). */
    const reply = (items: unknown, overrides: Record<string, unknown> = {}) => ({
        status: "completed",
        output: [
            { type: "reasoning", summary: [] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: typeof items === "string" ? items : JSON.stringify({ items }) }] },
        ],
        ...overrides,
    });
    // d1: 1.30am, vs 1:30 a.m. (formatting), d2: one-sided filler, d3: cabin trip vs garage sale (meaning).
    const verdicts = (...v: string[]) => reply(v.map((verdict, i) => ({ id: `d${i + 1}`, verdict })));
    const markerCount = (text: string) => (text.match(/\(not transcribed /g) ?? []).length;

    async function semanticRun(body: unknown, status = 200, runLog?: RunLog, alt = ALT, verbose = VERB) {
        const { run, notify } = env(pipeline(SEM, ""));
        semanticCalls = [];
        const result = run(undefined, runLog);
        await answer(verbose, { text: alt }, audioCalls.length);
        await vi.waitFor(() => expect(semanticCalls).toHaveLength(1));
        semanticCalls[0].respond(body, status);
        const output = await result;
        return { output, request: semanticCalls[0].body, notes: notices(notify) };
    }

    it("is on by default, sends one bounded uncached strict-schema request, and keeps Whisper's text only where content matches", async () => {
        const { output, request, notes } = await semanticRun(verdicts("no_content_difference", "no_content_difference", "different"));
        expect(output).toMatch(/^I woke at 1\.30am, and walked down to the harbour\. We talked .* about the \(not transcribed 0:1\d–0:15\)$/);
        expect(markerCount(output)).toBe(1);
        expect(notes).toEqual([expect.stringMatching(/^rec\.m4a: \d s of 0:15 not transcribed \(\d+%\), 1 passage\.$/)]);
        expect(request).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "low" }, store: false });
        const format = request.text.format;
        expect(format).toMatchObject({ type: "json_schema", strict: true });
        expect(format.schema.properties.items.items.properties.id.enum).toEqual(["d1", "d2", "d3"]);
        expect(format.schema.properties.items.items.properties.verdict.enum).toEqual(["no_content_difference", "different", "inconclusive"]);
        const items = JSON.parse(request.input);
        expect(items[0]).toMatchObject({ id: "d1", first: { flagged: "1.30am," }, second: { flagged: "1:30 a.m." } });
        for (const item of items) {
            for (const side of [item.first.before, item.first.after, item.second.before, item.second.after]) {
                expect(side.split(" ").length).toBeLessThanOrEqual(8);
            }
        }
    });

    it("marks only flags actually judged unresolved; with no verdict, keeps Whisper's text and says it was not checked", async () => {
        const cases: [string, unknown, number, number, boolean][] = [
            // A judged "inconclusive" or "different" is evidence: marked.
            ["all inconclusive", verdicts("inconclusive", "inconclusive", "inconclusive"), 200, 3, false],
            ["one different, rest missing", reply([{ id: "d1", verdict: "different" }]), 200, 1, false],
            // No usable verdict for an id: duplicate, conflicting, unknown id, invalid value, or missing.
            ["duplicates and missing", reply([{ id: "d1", verdict: "different" }, { id: "d1", verdict: "different" },
                { id: "d2", verdict: "no_content_difference" }, { id: "d2", verdict: "different" }]), 200, 0, false],
            ["unknown id and invalid verdict", reply([{ id: "d9", verdict: "different" }, { id: "d1", verdict: "same" }]), 200, 0, false],
            // The check itself failed: nothing about the audio is known.
            ["refusal", { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] }, 200, 0, true],
            ["incomplete", { ...verdicts("different", "different", "different"), status: "incomplete" }, 200, 0, true],
            ["malformed", reply("not json"), 200, 0, true],
            ["HTTP error", { error: "x" }, 500, 0, true],
        ];
        for (const [label, body, status, markers, unavailable] of cases) {
            const { output, notes } = await semanticRun(body, status);
            expect(markerCount(output), label).toBe(markers);
            if (markers === 0) expect(output, label).toBe(TEXT);
            expect(notes[0].includes("wording check unavailable"), label).toBe(unavailable);
            if (markers < 3) expect(notes[0], label).toMatch(/\d s could not be checked/);
        }
    });

    it("keeps a restated clause as transcribed when both pieces are judged to add nothing", async () => {
        const segs = [
            { start: 0, end: 6, text: " I cooked dinner for Sam, then Ana came over, and we ate outside." },
            { start: 6, end: 12, text: " Afterwards we washed up and sat talking until late." },
        ];
        const text = segs.map((s) => s.text).join("").trim();
        const alt = "I cooked dinner for Sam, then Ana came over, then Ana came over to join us, and we ate outside. " +
            "Afterwards we washed up and sat talking until late.";
        const both = reply([{ id: "d1", verdict: "no_content_difference" }, { id: "d2", verdict: "no_content_difference" }]);
        const { output, request, notes } = await semanticRun(both, 200, undefined, alt, { text, segments: segs });
        expect(output).toBe(text);
        expect(notes).toEqual([]);
        const joined = (e: any) => [e.before, e.flagged, e.after].filter(Boolean).join(" ");
        for (const item of JSON.parse(request.input)) {
            expect(text).toContain(joined(item.first));
            expect(alt).toContain(joined(item.second));
        }
    });

    it("marks a long disagreement without a request", async () => {
        const { run } = env(pipeline(SEM, ""));
        const result = run();
        await answer(VERB, { text: TEXT.replace("We talked about the garden plans for next spring.", "The weather turned cold and everyone stayed inside all day long.") });
        expect(markerCount(await result)).toBe(1);
        expect(semanticCalls).toHaveLength(0);
    });

    it("can be turned off: no request, and every flag is marked", async () => {
        const { run } = env(pipeline(ON, ""));
        const result = run();
        await answer(VERB, { text: ALT });
        expect(markerCount(await result)).toBe(3);
        expect(semanticCalls).toHaveLength(0);
    });

    it("logs counts only: no excerpts, no second-pass words, no prompt", async () => {
        const memory = memoryAdapter();
        await semanticRun(verdicts("no_content_difference", "no_content_difference", "different"), 200, newRunLog(memory));
        const saved = [...memory.files.values()].join("\n");
        const details = JSON.parse(saved).steps[0].details.unclearAudio;
        expect(details.semanticCheck).toEqual({ status: "ok", candidates: 3, sent: 3, sameMeaning: 2, unanswered: 0, kept: 1 });
        expect(details).toMatchObject({ status: "marked", flagged: 3, marked: 1 });
        for (const secret of ["garage", "what is it", "strictly as data", "1:30 a.m."]) expect(saved).not.toContain(secret);
    });

    it("makes no request when the detector raises no flags", async () => {
        const { run } = env(pipeline(SEM, ""));
        const result = run();
        await answer(VERB, { text: TEXT.replace("cabin", "garage") }); // a lone substitution is not a flag
        expect(await result).toBe(TEXT);
        expect(semanticCalls).toHaveLength(0);
    });

    it("cancels the request with the pipeline", async () => {
        const { run } = env(pipeline(SEM, ""));
        const controller = new AbortController();
        const result = run(controller.signal);
        await answer(VERB, { text: ALT });
        await vi.waitFor(() => expect(semanticCalls).toHaveLength(1));
        controller.abort();
        await expect(result).rejects.toBeInstanceOf(UserCancelledError);
        expect(semanticCalls[0].signal?.aborted).toBe(true);
    });

    it("judges a brief primary against a longer second pass, with wider capped context", () => {
        const w = (n: number, word = "word") => Array(n).fill(word).join(" ");
        const at = (primaryText: string, alternateText: string, startTime = 330, endTime = 330.2) =>
            ({ kind: "conflict", primary: { start: 100, end: 100 + primaryText.length }, primaryText, alternateText, startTime, endTime }) as UnclearSpan;
        expect(isSmallDifference(at("and", w(20)))).toBe(true);
        expect(isSmallDifference(at("and", w(29)))).toBe(false); // over 28 words
        expect(isSmallDifference(at("and", w(25, "longerword")))).toBe(false); // over 200 characters
        expect(isSmallDifference(at(w(20), "and"))).toBe(false); // long primary-only wording: always marked
        expect(isSmallDifference(at("and", w(20), 330, 339))).toBe(false); // over 8 s

        const text = w(40, "before") + " and " + w(40, "after");
        const start = text.indexOf(" and ") + 1;
        const extended = { ...at("and", w(20)), primary: { start, end: start + 3 } };
        const small = { ...at("and", "but"), primary: { start, end: start + 3 } };
        const [d1, d2] = JSON.parse(buildRequest(text, "", [extended, small]).input as string);
        expect([d1.first.before.split(" ").length, d1.first.after.split(" ").length]).toEqual([16, 16]);
        expect([d2.first.before.split(" ").length, d2.first.after.split(" ").length]).toEqual([8, 8]);
        expect(d1.first.before.length).toBeLessThanOrEqual(160);
        expect(d1.second).toEqual({ before: "", flagged: w(20), after: "" });
    });

    it("never sends a wording longer than the character cap", async () => {
        const long = "x".repeat(90);
        const span = { kind: "conflict", primary: { start: 0, end: 90 }, primaryText: long, alternateText: "short", startTime: 1, endTime: 2 } as UnclearSpan;
        const triage = await triageSmallDifferences(long, "short", [span], "k");
        expect(triage.log).toMatchObject({ status: "not_needed", sent: 0, kept: 1 });
        expect(semanticCalls).toHaveLength(0);
    });

    it("treats a timed-out request as unanswered, not as unresolved", async () => {
        const span = { kind: "conflict", primary: { start: 0, end: 5 }, primaryText: "cabin", alternateText: "garage", startTime: 1, endTime: 2 } as UnclearSpan;
        const triage = await triageSmallDifferences("cabin trip", "garage trip", [span], "k", undefined, 20);
        expect(triage).toEqual({
            spans: [], unanswered: [span], log: { status: "timeout", candidates: 1, sent: 1, sameMeaning: 0, unanswered: 1, kept: 0 },
        });
        expect(semanticCalls[0].signal?.aborted).toBe(true);
    });
});

describe("summary line", () => {
    const base = { recording: "rec.m4a", duration: 157, passages: 0, seconds: 0, uncheckedSeconds: 0 };

    it("says nothing when there is nothing to report", () => {
        expect(audioNotice(base)).toBeUndefined();
        expect(audioNotice({ ...base, uncheckedSeconds: 2, wordingCheckFailed: true }))
            .toBe("rec.m4a: 2 s could not be checked; wording check unavailable.");
    });

    it("reports seconds, share and passages, plus anything left unchecked, in one short line", () => {
        expect(audioNotice({ ...base, passages: 8, seconds: 39 })).toBe("rec.m4a: 39 s of 2:37 not transcribed (25%), 8 passages.");
        expect(audioNotice({ ...base, passages: 1, seconds: 75, uncheckedSeconds: 4, incompleteFrom: 98.4, wordingCheckFailed: true }))
            .toBe("rec.m4a: 1:15 of 2:37 not transcribed (48%), 1 passage; 4 s could not be checked; not checked after 1:38; wording check unavailable.");
        expect(audioNotice({ ...base, incompleteFrom: 98 })).toBe("rec.m4a: not checked after 1:38.");
        expect(audioNotice({ ...base, skipped: "no timestamps" })).toBe("rec.m4a: not checked for unclear audio (no timestamps).");
    });

    it("counts each marker the way it is written: whole seconds, at least one", () => {
        expect(markedSeconds([{ startTime: 7.04, endTime: 10 }, { startTime: 71.4, endTime: 71.5 }])).toBe(3 + 1);
        expect(formatRange(71.4, 71.5)).toBe("1:11–1:12");
    });
});

describe("text application", () => {
    const span = (start: number, end: number, primaryText: string, startTime = 300, endTime = 309): UnclearSpan =>
        ({ kind: start === end ? "missing" : "conflict", primary: { start, end }, primaryText, alternateText: "", startTime, endTime });
    const TEXT = "one two three four five six";

    it("changes only flagged ranges and tells the two gap markers apart", () => {
        const markers = {};
        const spans = [span(4, 13, "two three"), span(14, 14, ""), span(19, 27, "five six", 600, 610.2)];
        const out = applyAudioDecisions(TEXT, spans, [{ action: "not_transcribed" }, { action: "edit", text: "and a half " }, { action: "inaudible" }], markers, "qzxkt");
        expect(out).toBe('one <audio-gap id="1-qzxkt" /> and a half four <audio-gap id="2-qzxkt" />');
        expect(restoreAudioMarkers(out, markers)).toEqual({ text: "one (not transcribed 5:00–5:09) and a half four (inaudible 10:00–10:11)", missing: 0 });
    });

    it("keeps text by default, drops a cleared guess cleanly, and refuses ranges that do not match", () => {
        const markers = {};
        expect(applyAudioDecisions(TEXT, [span(4, 13, "two three")], [], markers)).toBe(TEXT);
        expect(applyAudioDecisions(TEXT, [span(4, 13, "two three")], [{ action: "edit", text: " " }], markers)).toBe("one four five six");
        const overlapping = [span(4, 13, "two three"), span(8, 18, "three four")];
        expect(() => applyAudioDecisions(TEXT, overlapping, [{ action: "inaudible" }, { action: "keep" }], markers)).toThrow();
        expect(() => applyAudioDecisions(TEXT, [span(4, 13, "two tree")], [{ action: "inaudible" }], markers)).toThrow();
        expect(markers).toEqual({});
    });

    it("restores common renderings, removes duplicates and unknown gap tags, and keeps dictated words", () => {
        const markers = {};
        applyAudioDecisions(TEXT, [span(4, 13, "two three"), span(19, 27, "five six", 600, 610)], [{ action: "inaudible" }, { action: "not_transcribed" }], markers, "qzxkt");
        const rendered = 'A <AUDIO-GAP ID = "1-QZXKT"/> b `&lt;audio-gap id=&quot;2-qzxkt&quot; /&gt;` c <audio-gap id="1-qzxkt" /> d <audio-gap id="1-bbbbb" /> e [inaudible #1] f';
        expect(restoreAudioMarkers(rendered, markers)).toEqual({
            text: 'A (inaudible 5:00–5:09) b (not transcribed 10:00–10:10) c d e [inaudible #1] f',
            missing: 0,
        });
    });

    it("strips a damaged tag and writes its marker with the original times", () => {
        const markers = {};
        applyAudioDecisions(TEXT, [span(4, 13, "two three"), span(19, 27, "five six", 600, 610)], [{ action: "inaudible" }, { action: "not_transcribed" }], markers, "qzxkt");
        expect(restoreAudioMarkers('Cleaned: one <audio-gap id="1-qzxkt" /> four.\n', markers)).toEqual({
            text: "Cleaned: one (inaudible 5:00–5:09) four.\n\nUnclear audio (position lost in processing): (not transcribed 10:00–10:10)",
            missing: 1,
        });
        expect(formatRange(3725.4, 3725.6)).toBe("1:02:05–1:02:06");
    });
});
