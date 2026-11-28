/**
 * Offline tests for the shared candidate-selection prompt. Synthetic data only.
 */
import { describe, expect, it } from "vitest";
import {
    activityLine, candidateDetails, candidateSelectionSystemPrompt, candidateSelectionUserPrompt, clearlyMoreActive, describeMatchedName,
} from "../src/engines/candidateSelectionPrompt";

const candidate = (id: string, mentions?: number, daysSinceActive?: number) => ({
    id, title: id, aliases: [], misspellings: [], details: "Body preview:\n> (empty)", mentions, daysSinceActive,
});

describe("clearly more active", () => {
    it("needs a large mention gap with recency in the same direction", () => {
        expect(clearlyMoreActive({ mentions: 781, daysSinceActive: 1 }, { mentions: 2, daysSinceActive: 311 })).toBe(true);
        // Modest gap: 23 vs 14 is not enough even though recency agrees.
        expect(clearlyMoreActive({ mentions: 23, daysSinceActive: 2 }, { mentions: 14, daysSinceActive: 21 })).toBe(false);
        // Large gap but the busier one is less recent.
        expect(clearlyMoreActive({ mentions: 90, daysSinceActive: 40 }, { mentions: 5, daysSinceActive: 3 })).toBe(false);
        expect(clearlyMoreActive({ mentions: 90, daysSinceActive: 3 }, { mentions: 5, daysSinceActive: 3 })).toBe(false);
        // Ratio alone on tiny counts is not enough.
        expect(clearlyMoreActive({ mentions: 3, daysSinceActive: 1 }, { mentions: 1, daysSinceActive: 9 })).toBe(false);
        expect(clearlyMoreActive({ mentions: 6, daysSinceActive: 1 }, { mentions: 0, daysSinceActive: Infinity })).toBe(true);
        expect(clearlyMoreActive({ mentions: 6, daysSinceActive: Infinity }, { mentions: 0, daysSinceActive: Infinity })).toBe(false);
        expect(clearlyMoreActive({ mentions: 50 }, { mentions: 1, daysSinceActive: 9 })).toBe(false);
    });

    it("prints absolute activity and the candidates a candidate clearly beats", () => {
        const all = [candidate("candidate_1", 2, 311), candidate("candidate_2", 781, 1), candidate("candidate_3", 577, 1)];
        expect(activityLine(all[1], all)).toBe("Activity: 781 mentions, last active 1 day ago. Clearly more active than: candidate_1.");
        expect(activityLine(all[0], all)).toBe("Activity: 2 mentions, last active 311 days ago.");
        expect(activityLine(candidate("c", 1, Infinity), [])).toBe("Activity: 1 mention, never active.");
        expect(activityLine(candidate("c"), [])).toBe("Activity: unknown");
    });
});

describe("candidate selection prompt", () => {
    it("keeps context ahead of activity and makes a modest gap uncertain", () => {
        const prompt = candidateSelectionSystemPrompt("phonetic");
        expect(prompt).toContain("If the passages clearly identify one candidate, choose it even if it is far less active.");
        expect(prompt).toContain("Otherwise activity does not settle it: choose the best fit, and answer \"uncertain\" unless the passages lean toward it.");
        expect(prompt).toContain("- \"uncertain\": the passages are thin or neutral and no candidate is clearly more active");
        expect(prompt).toContain("could sound like the mention");
        expect(prompt).not.toMatch(/rank \d/);
    });

    it("compares meaning, not sound, for descriptive titles", () => {
        const prompt = candidateSelectionSystemPrompt("semantic");
        expect(prompt).toContain("could mean the same as the mention");
        expect(prompt).not.toContain("sound");
        expect(prompt).not.toContain("different person");
        expect(prompt).not.toContain("who the person is");
    });

    it("formats body preview and past mentions", () => {
        expect(candidateDetails("line 1\nline 2", [{ header: "Day", sentence: "Saw <entity/>." }, { sentence: "Hi <entity/>" }]))
            .toBe("Body preview:\n> line 1\n> line 2\n\nSample occurrences:\n  1. [Day] Saw <entity/>.\n  2. Hi <entity/>");
        expect(candidateDetails("", [])).toBe("Body preview:\n> (empty)\n\nSample occurrences:\n  (none)");
    });

    it("shows the mention, cleaned passages and candidate blocks", () => {
        const user = candidateSelectionUserPrompt({
            type: "person",
            occurrences: [{ header: "Dinner", displayName: "Ana", sentence: "Bo and <entity/> came. <entity id=\"Mr.…" }],
            candidates: [
                { ...candidate("candidate_1", 30, 2), title: "Ana Ruiz", aliases: ["Ana"], misspellings: ["Anah"], matchedBy: "alias \"Ana\"" },
                candidate("candidate_2", 3, 90),
            ],
        });
        expect(user).toContain("Transcribed as: \"Ana\" (type: person)");
        expect(user).toContain("1. [Heading: Dinner] Bo and ⟦Ana⟧ came.");
        expect(user).not.toContain("<entity");
        expect(user).toContain([
            "### candidate_1", "Title: Ana Ruiz", "Aliases: Ana", "Learned misspellings: Anah", "Matched the mention by: alias \"Ana\"",
            "Activity: 30 mentions, last active 2 days ago. Clearly more active than: candidate_2.", "", "Body preview:",
        ].join("\n"));
        expect(user).toContain("### candidate_2\nTitle: candidate_2\nAliases: (none)\nLearned misspellings: (none)\nActivity: 3 mentions");
    });

    it("describes which kind of name matched", () => {
        const file = { basename: "Maddy Hill", aliases: ["Maddy"], misspellings: ["Maddie"] };
        expect(describeMatchedName("maddie", file)).toBe("learned misspelling \"maddie\"");
        expect(describeMatchedName("Maddy", file)).toBe("alias \"Maddy\"");
        expect(describeMatchedName(undefined, file)).toBeUndefined();
    });
});
