/**
 * Offline: entity tagging model choice, request options, and the transcript-preservation check.
 * fetch is stubbed, so no request leaves the machine.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoWikilinkEngine, DEFAULT_TAGGING_MODEL, taggingPreservedText, taggingRequestOptions } from "src/engines/autoWikilinkEngine";
import { DEFAULT_SETTINGS } from "src/settings";

const types = [{ type: "person", matchStrategy: "phonetic" as const, files: [] }];

function stubFetch(content = "tagged") {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        const json = { choices: [{ message: { content } }] };
        return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    return bodies;
}

const engine = () => new AutoWikilinkEngine({ ...DEFAULT_SETTINGS, openaiKey: "test" }, {} as any, null, {} as any);

describe("entity tagging model", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("defaults to GPT-6 Luna with reasoning off and no temperature", async () => {
        const bodies = stubFetch();
        const calls: any[] = [];
        await engine().generateTaggedText("Saw Sam.", types, (call) => calls.push(call));
        expect(DEFAULT_TAGGING_MODEL).toBe("gpt-6-luna");
        expect(bodies[0]).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none" });
        expect(bodies[0]).not.toHaveProperty("temperature");
        expect(calls[0]).toMatchObject({ purpose: "entity_tagging", request: { model: "gpt-6-luna" } });
    });

    it("keeps temperature 0 for an older chat model override", async () => {
        const bodies = stubFetch();
        await engine().generateTaggedText("Saw Sam.", types, undefined, "gpt-4.1");
        expect(bodies[0]).toMatchObject({ model: "gpt-4.1", temperature: 0 });
        expect(bodies[0]).not.toHaveProperty("reasoning_effort");
        expect(taggingRequestOptions("gpt-6.1-sol")).toEqual({ model: "gpt-6.1-sol" });
    });
});

describe("transcript preservation check", () => {
    const input = "Saw Sam and Ana. <audio-gap id=\"1-bcdfg\" />\n";

    it("accepts output that only adds linkable tags", () => {
        const tagged = "Saw <entity id=\"Sam\" type=\"person\">Sam</entity> and <entity id=\"Ana\" type=\"person\">Ana</entity>. <audio-gap id=\"1-bcdfg\" />";
        expect(taggingPreservedText(input, tagged)).toBe(true);
    });

    it("rejects changed words, dropped audio-gap tags, and markup the linker would leave behind", () => {
        expect(taggingPreservedText(input, "Saw Sam and Anna. <audio-gap id=\"1-bcdfg\" />")).toBe(false);
        expect(taggingPreservedText(input, "Saw Sam and Ana.")).toBe(false);
        expect(taggingPreservedText(input, "Saw <entity type=\"person\" id=\"Sam\">Sam</entity> and Ana. <audio-gap id=\"1-bcdfg\" />")).toBe(false);
        expect(taggingPreservedText(input, "```\nSaw Sam and Ana. <audio-gap id=\"1-bcdfg\" />\n```")).toBe(false);
    });

    it("falls back to the untouched input when the tagger rewrites text", async () => {
        stubFetch("Saw Sam and Anna.");
        const step: any = { name: "make_links", type: "auto_wikilink", status: "running", durationMs: 0 };
        const output = await engine().applyAutoWikilink("Saw Sam and Ana.", types, undefined, step);
        expect(output).toBe("Saw Sam and Ana.");
        expect(step.details).toMatchObject({ taggingRejected: "text_changed" });
    });
});
