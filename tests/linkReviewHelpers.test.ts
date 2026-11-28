/**
 * Offline tests for the link review helpers: transcript context, matched-name trace and
 * saved-misspelling removal. Synthetic text only.
 */
import { describe, expect, it } from "vitest";
import { cleanMarkup, excerptSegments, fullContextRadius, surroundingContext } from "src/reviewContext";
import { matchedNameKind, removeSavedMisspelling, restoredPathAndName, uniqueRemovals } from "src/linkReview";
import { suggestionMatchFor } from "src/engines/autoWikilinkEngine";

const sam = { canonicalName: "Sam", type: "person" };
const tag = (id: string, text = id, type = "person") => `<entity id="${id}" type="${type}">${text}</entity>`;
const text = (blocks: ReturnType<typeof surroundingContext>) =>
    blocks.map((b) => b.map((p) => (p.heading ? "# " : "") + p.segments.map((s) => (s.mention ? `[${s.text}]` : s.text)).join("")));

const TRANSCRIPT = [
    "# Morning",
    `Woke up early. ${tag("Ana")} was already out.`,
    "",
    `Called ${tag("Sam")} about the trip, and ${tag("Sam", "Sammy")} said yes.`,
    "Packed the car.",
    `Drove past the <audio-gap id="1-abcde" /> mill.`,
    "",
    "# Evening",
    `${tag("Sam")} came for dinner.`,
    "Read a book.",
].join("\n");

describe("review context", () => {
    it("turns excerpts into plain text with the mention highlighted and no tag markup", () => {
        expect(excerptSegments(`Met <entity/> and ${tag("Bo")} at the <audio-gap id="2-x" /> <entity id="Mr.`, "Sam")).toEqual([
            { text: "…" }, { text: "Met " }, { text: "Sam", mention: true }, { text: " and Bo at the [inaudible] " }, { text: "…" },
        ]);
        expect(cleanMarkup(`a ${tag("X", "x")} b </entity> c <entity id="Y`)).toBe("a x b  c ");
    });

    it("shows whole paragraphs around each mention and merges overlapping passages", () => {
        expect(text(surroundingContext(TRANSCRIPT, sam, 0))).toEqual([
            ["Called [Sam] about the trip, and [Sammy] said yes."],
            ["[Sam] came for dinner."],
        ]);
        expect(text(surroundingContext(TRANSCRIPT, sam, 1))).toEqual([[
            "Woke up early. Ana was already out.",
            "Called [Sam] about the trip, and [Sammy] said yes.",
            "Packed the car.",
        ], [
            "# Evening",
            "[Sam] came for dinner.",
            "Read a book.",
        ]]);
        // Radius 2 joins the two passages because their ranges touch.
        const merged = text(surroundingContext(TRANSCRIPT, sam, 2));
        expect(merged).toHaveLength(1);
        expect(merged[0].join("\n")).toContain("Drove past the [inaudible] mill.");
        expect(merged[0].filter((p) => p.includes("[Sam] came"))).toHaveLength(1);
    });

    it("knows when everything is shown, and only matches the reviewed entity and type", () => {
        expect(fullContextRadius(TRANSCRIPT, sam)).toBe(2);
        expect(fullContextRadius(TRANSCRIPT, { canonicalName: "Sam", type: "places" })).toBe(-1);
        expect(surroundingContext(TRANSCRIPT, { canonicalName: "Nobody", type: "person" }, 3)).toEqual([]);
        expect(text(surroundingContext(`${tag("Sam", "Sam", "places")} and ${tag("Sam")}`, sam, 0))).toEqual([["Sam and [Sam]"]]);
    });
});

describe("matched name trace", () => {
    const note = { basename: "Maddy Hill", aliases: ["Maddy"], misspellings: ["Madie", "maddy"] };

    it("classifies the matched name on the note as it is now", () => {
        expect(matchedNameKind("maddy hill", note)).toBe("title");
        // Also saved as a misspelling, but an alias wins: only a misspelling on its own counts.
        expect(matchedNameKind("Maddy", note)).toBe("alias");
        expect(matchedNameKind("MADIE", note)).toBe("misspelling");
        expect(matchedNameKind("Mattie", note)).toBeUndefined();
    });

    it("takes the trace from the phonetic match of the suggested candidate only", () => {
        const enriched = (path: string) => ({ file: { path } as any, aliases: [], misspellings: [], phoneticEncodings: [] });
        const encoding = (displayName: string) => ({ candidateEncoding: { displayName } }) as any;
        const candidates = [
            { enrichedFile: enriched("A.md"), matchedPhoneticEncoding: encoding("Madie") },
            { enrichedFile: enriched("B.md") },
        ];
        expect(suggestionMatchFor(enriched("A.md"), candidates)).toEqual({ path: "A.md", name: "Madie" });
        expect(suggestionMatchFor(enriched("B.md"), candidates)).toBeUndefined();
        expect(suggestionMatchFor(undefined, candidates)).toBeUndefined();
    });
});

describe("saved misspelling removal", () => {
    it("removes only that misspelling, case-insensitively, and is a no-op when already gone", () => {
        const fm: Record<string, unknown> = { aliases: ["Madie"], misspellings: ["MADIE", "Maddee"], created: "2026-01-01" };
        expect(removeSavedMisspelling(fm, "madie")).toBe(true);
        expect(fm).toEqual({ aliases: ["Madie"], misspellings: ["Maddee"], created: "2026-01-01" });
        expect(removeSavedMisspelling(fm, "madie")).toBe(false);
        expect(fm.misspellings).toEqual(["Maddee"]);
    });

    it("handles a single-string value and removes an emptied key", () => {
        const fm: Record<string, unknown> = { misspellings: "Madie" };
        expect(removeSavedMisspelling(fm, "Madie")).toBe(true);
        expect(fm).toEqual({});
        expect(removeSavedMisspelling({}, "Madie")).toBe(false);
    });

    it("applies each note and name once across a batch", () => {
        expect(uniqueRemovals([
            { path: "A.md", name: "Madie" }, undefined, { path: "A.md", name: " madie " },
            { path: "B.md", name: "Madie" }, { path: "A.md", name: " " },
        ])).toEqual([{ path: "A.md", name: "Madie" }, { path: "B.md", name: "Madie" }]);
    });

    it("ignores missing or malformed values from older saved reviews", () => {
        expect(restoredPathAndName(undefined)).toBeUndefined();
        expect(restoredPathAndName({ path: 3, name: "x" })).toBeUndefined();
        expect(restoredPathAndName({ path: "A.md", name: "" })).toBeUndefined();
        expect(restoredPathAndName({ path: "A.md", name: "Madie" })).toEqual({ path: "A.md", name: "Madie" });
    });
});
