/**
 * Offline tests for the unclear-audio detector. Synthetic text only.
 *   npx vitest run tests/unclearAudioDetector.test.ts
 */
import { describe, expect, it } from "vitest";
import { detectUnclearAudio, joinSegmentText, TranscriptSegment } from "src/engines/unclearAudioDetector";

/** One Whisper-style segment per string (leading space), each lasting `secs` seconds. */
function segs(texts: string[], secs = 5): TranscriptSegment[] {
    return texts.map((t, i) => ({ start: i * secs, end: (i + 1) * secs, text: " " + t }));
}

const BASE = [
    "This morning I walked down to the harbour with Marta.",
    "We talked about the garden plans for next spring.",
    "Later I called my brother about the cabin trip.",
    "In the evening I read for an hour and slept early.",
];

describe("detectUnclearAudio", () => {
    it("reports nothing when the transcripts agree", () => {
        const r = detectUnclearAudio(segs(BASE), BASE.join(" "));
        expect(r.spans).toEqual([]);
        expect(r.agreement).toBe(1);
        expect(r.primaryText).toBe(" " + BASE.join(" "));
    });

    it("ignores spelling, punctuation, case, hyphens, compounds, contractions, fillers, numbers and stutters", () => {
        const primary = segs([
            "I'm not sure, um, that it's a well-known color in the U.S.",
            "We didn't get 2 of them, so we're gonna try the weekend market.",
            "I I think the notebook's cover was grey.",
        ]);
        const alternate =
            "im NOT sure that it is a well known colour in the US. " +
            "We did not get two of them -- uh, so we are going to try the week-end market " +
            "I think the note-book's cover was gray";
        const r = detectUnclearAudio(primary, alternate);
        expect(r.spans).toEqual([]);
    });

    it("suppresses isolated substitutions, even two of them", () => {
        const alt = BASE.join(" ").replace("Marta", "Martha").replace("cabin", "camping").replace("read", "rested");
        expect(detectUnclearAudio(segs(BASE), alt).spans).toEqual([]);
    });

    it("flags clustered substantive disagreement with source ranges and times", () => {
        const alt = BASE.join(" ").replace("garden plans for next spring", "guard and planks for the sprint");
        const r = detectUnclearAudio(segs(BASE), alt);
        expect(r.spans).toHaveLength(1);
        const [s] = r.spans;
        expect(s.kind).toBe("conflict");
        expect(r.primaryText.slice(s.primary.start, s.primary.end)).toBe(s.primaryText);
        expect(s.primaryText).toMatch(/^garden plans for next spring/);
        expect(s.alternateText).toMatch(/^guard and planks for the sprint/);
        expect(s.startTime).toBeGreaterThan(6);
        expect(s.endTime).toBeLessThanOrEqual(10);
        expect(s.endTime).toBeGreaterThan(s.startTime);
    });

    it("keeps a clear island between two clusters and merges across a short one", () => {
        const primary = segs(["red fox jumped high over seven tall brown fences near the old mill today"]);
        const islandAlt = "bed box bumped high over seven tall brown fences near the cold bill play";
        const split = detectUnclearAudio(primary, islandAlt).spans;
        expect(split.map((s) => s.primaryText)).toEqual(["red fox jumped", "old mill today"]);

        const shortIslandAlt = "bed box bumped high over seven tall brown fences near the old mill today"
            .replace("over seven tall", "over heaven fall");
        const merged = detectUnclearAudio(primary, shortIslandAlt).spans;
        expect(merged.map((s) => s.primaryText)).toEqual(["red fox jumped high over seven tall"]);
    });

    it("marks primary-only text as unconfirmed (possible invented text)", () => {
        const primary = segs([...BASE, "Thank you for watching and please subscribe."]);
        const r = detectUnclearAudio(primary, BASE.join(" "));
        expect(r.spans).toHaveLength(1);
        expect(r.spans[0]).toMatchObject({
            kind: "unconfirmed",
            primaryText: "Thank you for watching and please subscribe.",
            alternateText: "",
        });
        expect(r.spans[0].startTime).toBeCloseTo(20, 0);
    });

    it("marks alternate-only speech as missing, with an empty primary range at the gap", () => {
        const alt = BASE.join(" ").replace("cabin trip.", "cabin trip. He said the roof needs fixing before winter.");
        const r = detectUnclearAudio(segs(BASE), alt);
        expect(r.spans).toHaveLength(1);
        const [s] = r.spans;
        expect(s.kind).toBe("missing");
        expect(s.primary.start).toBe(s.primary.end);
        expect(r.primaryText.slice(0, s.primary.start).endsWith("cabin trip.")).toBe(true);
        expect(s.alternateText).toBe("He said the roof needs fixing before winter.");
        expect(s.startTime).toBeCloseTo(15, 0);
        expect(s.endTime).toBeCloseTo(15, 0);
    });

    it("surfaces very bad audio as one broad span instead of giving up", () => {
        const r = detectUnclearAudio(segs(BASE), "Completely unrelated words about stock prices and quarterly earnings guidance.");
        expect(r.agreement).toBeLessThan(0.2);
        expect(r.spans).toHaveLength(1);
        expect(r.spans[0]).toMatchObject({ kind: "conflict", startTime: 0 });
        expect(r.spans[0].endTime).toBeCloseTo(20, 0);
        expect(r.spans[0].primaryText).toBe(r.primaryText.trim());
    });

    it("keeps ranges disjoint when one source word expands into several tokens", () => {
        // One hyphenated word holds both disagreements, with a clear island between them.
        const r = detectUnclearAudio(segs(["start red-fox-over-seven-tall-brown-cold-mill end"]), "start bed box over seven tall brown bold bill end");
        expect(r.spans).toHaveLength(1);
        expect(r.spans[0].primaryText).toBe("red-fox-over-seven-tall-brown-cold-mill");
        // Across many spans, every range ends before the next starts.
        const bad = detectUnclearAudio(segs(BASE), BASE.join(" ").replace(/\b(\w)(\w+)/g, "$2$1ay"));
        bad.spans.forEach((s, i) => i && expect(s.primary.start).toBeGreaterThanOrEqual(bad.spans[i - 1].primary.end));
    });

    it("handles long recordings quickly via anchoring", () => {
        const words = Array.from({ length: 6000 }, (_, i) => `w${i % 997}x${Math.floor(i / 997)}`);
        const lines: string[] = [];
        for (let i = 0; i < words.length; i += 20) lines.push(words.slice(i, i + 20).join(" "));
        const alt = [...words];
        alt.splice(3000, 4, "garbled", "nonsense", "here", "entirely");
        const t0 = Date.now();
        const r = detectUnclearAudio(segs(lines), alt.join(" "));
        expect(Date.now() - t0).toBeLessThan(3000);
        expect(r.spans).toHaveLength(1);
        expect(r.spans[0].primaryText).toBe(words.slice(3000, 3004).join(" "));
    });

    it("does not mutate its input", () => {
        const input = segs(BASE);
        const copy = JSON.parse(JSON.stringify(input));
        detectUnclearAudio(input, "something else");
        expect(input).toEqual(copy);
    });
});

describe("joinSegmentText", () => {
    it("adds a space only where segments would run together", () => {
        expect(joinSegmentText([{ start: 0, end: 1, text: "a." }, { start: 1, end: 2, text: "b" }, { start: 2, end: 3, text: " c" }]))
            .toEqual({ text: "a. b c", offsets: [0, 3, 4] });
    });
});
