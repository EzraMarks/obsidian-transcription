/**
 * Unclear-audio detection by cross-checking two independent transcripts.
 *
 * The primary transcript (timestamped Whisper segments) is what goes into the journal.
 * The alternate transcript is an independent plain-text pass over the same audio. Where
 * both agree, no disagreement was detected. That is not proof of clear audio, since both can make
 * the same mistake. Where they disagree in a sustained, substantive way, the primary text may be
 * invented or a guess, and a human should listen.
 *
 * Pure and synchronous: no I/O, no Obsidian, and it never rewrites text. It only reports
 * ranges and times. The alternate reading is returned for display, never for substitution.
 *
 * Pipeline: tokenize + normalize both sides → align (anchored, then exact DP in gaps) →
 * group non-agreeing runs into blocks → drop noise blocks (spelling, compounds,
 * contractions, stutters) → cluster blocks that are not separated by a clear island →
 * keep clusters that are sustained, not a lone substitution.
 */
import levenshtein from "js-levenshtein";

/** One Whisper `verbose_json` segment. Extra fields from the API are ignored. */
export interface TranscriptSegment {
    /** Seconds from start of audio. */
    start: number;
    /** Seconds from start of audio. */
    end: number;
    text: string;
}

/** Half-open character range `[start, end)`. Empty (`start === end`) marks an insertion point. */
export interface TextRange {
    start: number;
    end: number;
}

/**
 * - `conflict`: both transcripts hold words here, and the words differ.
 * - `unconfirmed`: only the primary has words here. Treat them as possibly invented (a hallucination).
 * - `missing`: only the alternate has words here. The primary may have skipped speech.
 */
export type UnclearSpanKind = "conflict" | "unconfirmed" | "missing";

export interface UnclearSpan {
    kind: UnclearSpanKind;
    /** Range in `UnclearAudioReport.primaryText`. Empty for `missing`. Spans never overlap and are sorted. */
    primary: TextRange;
    /** Estimated audio seconds. Interpolated inside segments by character position. */
    startTime: number;
    endTime: number;
    primaryText: string;
    /** What the independent pass heard here. For display only. */
    alternateText: string;
    /** Where `alternateText` sits in the second-pass transcript, from the alignment. Empty for `unconfirmed`. */
    alternateRange?: TextRange;
}

export interface UnclearAudioReport {
    /** Primary text built from the segments. All `primary` ranges index into this. */
    primaryText: string;
    /**
     * Very bad audio is not a special case. When the two passes disagree almost everywhere,
     * the spans simply cover almost everything.
     */
    spans: UnclearSpan[];
    /** Share of normalized tokens on both sides that agree, from 0 to 1. Logged for tuning. */
    agreement: number;
}

/** This many agreeing tokens in a row split two clusters (a clear island). */
const MIN_CLEAR_ISLAND = 4;
/** Smallest cluster weight that gets flagged (content word = 1, function word = 0.5). */
const MIN_WEIGHT = 2;
/** A cluster made only of lone substitutions must reach this weight. */
const MIN_SCATTERED_WEIGHT = 3;

// ─── Primary text assembly ──────────────────────────────────────────────────────────────

/**
 * Join segment texts the way Whisper's own `text` field does (segments carry leading spaces).
 * Inserts one space only where two segments would otherwise run together.
 */
export function joinSegmentText(segments: readonly TranscriptSegment[]): { text: string; offsets: number[] } {
    let text = "";
    const offsets: number[] = [];
    for (const seg of segments) {
        if (text && seg.text && !/\s$/.test(text) && !/^\s/.test(seg.text)) text += " ";
        offsets.push(text.length);
        text += seg.text;
    }
    return { text, offsets };
}

// ─── Tokenization & normalization ───────────────────────────────────────────────────────

interface SourceWord {
    start: number;
    end: number;
    startTime: number;
    endTime: number;
}

interface Token {
    norm: string;
    /** Index into the side's SourceWord array. */
    word: number;
    function: boolean;
}

const FILLERS = new Set([
    "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "ahh", "eh", "hmm", "hm", "mm", "mmm", "mhm",
    "uh-huh", "mm-hmm", "uh-uh",
]);

const FUNCTION_WORDS = new Set([
    "a", "an", "the", "and", "or", "but", "so", "of", "to", "in", "on", "at", "for", "with", "from",
    "by", "as", "if", "is", "are", "was", "were", "be", "been", "am", "it", "i", "you", "he", "she",
    "we", "they", "me", "him", "her", "us", "them", "my", "your", "his", "our", "their", "its",
    "that", "this", "these", "those", "there", "then", "than", "just", "like", "really", "very",
    "well", "yeah", "yes", "no", "oh", "okay", "ok", "not", "do", "does", "did", "have", "has", "had",
    "will", "would", "can", "could", "should", "all", "some", "what", "which", "who", "also", "too",
    "_s", "_d",
]);

/** Whole-word rewrites applied before splitting. Values are space-separated. */
const WORD_MAP: Record<string, string> = {
    "won't": "will not", "can't": "can not", "cannot": "can not", "shan't": "shall not",
    "ain't": "is not", "let's": "let us", "y'all": "you all",
    "gonna": "going to", "wanna": "want to", "gotta": "got to", "kinda": "kind of", "sorta": "sort of",
    "'cause": "because", "cause": "because", "cuz": "because", "okay": "ok", "alright": "all right",
    // Apostrophe-less forms that are not also real words.
    "dont": "do not", "doesnt": "does not", "didnt": "did not", "isnt": "is not", "wasnt": "was not",
    "arent": "are not", "werent": "were not", "havent": "have not", "hasnt": "has not",
    "hadnt": "had not", "couldnt": "could not", "wouldnt": "would not", "shouldnt": "should not",
    "cant": "can not", "im": "i am", "ive": "i have", "youre": "you are", "theyre": "they are",
    "youve": "you have", "theyve": "they have", "weve": "we have", "thats": "that _s", "whats": "what _s",
};

/** 's and 'd are ambiguous (is/has, would/had), so they become markers matched in `compare`. */
const CONTRACTION_SUFFIXES: Record<string, string> = {
    "n't": "not", "'re": "are", "'ve": "have", "'ll": "will", "'m": "am", "'s": "_s", "'d": "_d",
};

const SMALL = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function numberWords(n: number): string {
    if (n < 20) return SMALL[n];
    if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + SMALL[n % 10] : "");
    return SMALL[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + numberWords(n % 100) : "");
}

/** Lowercase, fold diacritics and curly quotes, trim edge punctuation. Keeps inner ' and -. */
function clean(raw: string): string {
    return raw
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[‘’ʼ`]/g, "'")
        .replace(/[‐-―]/g, "-")
        .toLowerCase()
        .replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, "")
        .replace(/^'+(?!cause)|'+$/g, "");
}

function expandWord(raw: string): string[] {
    const w = clean(raw);
    if (!w || FILLERS.has(w)) return [];
    if (WORD_MAP[w]) return WORD_MAP[w].split(" ");
    const out: string[] = [];
    for (let part of w.split(/[-/]+/)) {
        if (FILLERS.has(part)) continue;
        if (WORD_MAP[part]) { out.push(...WORD_MAP[part].split(" ")); continue; }
        // Generic contractions. 's and 'd are ambiguous, so they become markers that match any
        // of their expansions.
        const m = /^(.+?)(n't|'re|'ve|'ll|'m|'s|'d)$/.exec(part);
        let suffix: string | undefined;
        if (m) {
            part = m[1];
            suffix = CONTRACTION_SUFFIXES[m[2]];
        }
        part = part.replace(/[^a-z0-9]/g, "");
        if (/^\d+$/.test(part) && part.length <= 3) out.push(...numberWords(parseInt(part, 10)).split(" "));
        else if (part) out.push(part);
        if (suffix) out.push(suffix);
    }
    return out;
}

function tokenize(text: string, words: SourceWord[], tokens: Token[], wordInfo: (start: number, end: number) => SourceWord): void {
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        const expanded = expandWord(m[0]);
        if (!expanded.length) continue;
        const index = words.length;
        words.push(wordInfo(m.index, m.index + m[0].length));
        for (const norm of expanded) tokens.push({ norm, word: index, function: FUNCTION_WORDS.has(norm) });
    }
}

// ─── Token comparison ───────────────────────────────────────────────────────────────────

const MARKER_EXPANSIONS: Record<string, string[]> = { _s: ["is", "has", "was"], _d: ["would", "had", "did"] };

const enum Match { Same, Near, Different }

/**
 * `Same`: identical or a contraction equivalent. `Near`: a spelling-sized difference
 * ("colour"/"color", but also "spring"/"sprint"). A near-miss is not evidence of disagreement
 * by itself, but it is not evidence of clear audio either, so it never forms a clear island.
 */
function compare(x: string, y: string): Match {
    if (x === y) return Match.Same;
    if (MARKER_EXPANSIONS[x]?.includes(y) || MARKER_EXPANSIONS[y]?.includes(x)) return Match.Same;
    if (Math.min(x.length, y.length) < 4) return Match.Different;
    return levenshtein(x, y) / Math.max(x.length, y.length) <= 0.2 ? Match.Near : Match.Different;
}

/** Spelling a run without spaces, so "wellknown" vs "well known" and "johns" vs "john's" agree. */
function compact(tokens: Token[]): string {
    return tokens.map((t) => (t.norm === "_s" ? "s" : t.norm === "_d" ? "d" : t.norm)).join("");
}

// ─── Alignment ──────────────────────────────────────────────────────────────────────────

const enum Op { Agree, Near, Sub, PrimaryOnly, AlternateOnly }
interface Step { op: Op; p: number; a: number }

/** Largest DP table (cells) solved directly. Bigger gaps are split on unique anchors first. */
const MAX_DP_CELLS = 2_000_000;

function align(P: Token[], A: Token[]): Step[] {
    const steps: Step[] = [];
    alignRange(P, A, 0, P.length, 0, A.length, 0, steps);
    return steps;
}

function alignRange(P: Token[], A: Token[], p0: number, p1: number, a0: number, a1: number, depth: number, out: Step[]): void {
    const n = p1 - p0, m = a1 - a0;
    if (n === 0 || m === 0 || (n + 1) * (m + 1) <= MAX_DP_CELLS) return alignDP(P, A, p0, p1, a0, a1, out);

    const anchors = depth < 3 ? uniqueAnchors(P, A, p0, p1, a0, a1, depth === 0 ? 3 : depth === 1 ? 2 : 1) : [];
    if (!anchors.length) {
        // Nothing to anchor on and too large to solve exactly: report as one disagreement.
        for (let i = p0; i < p1; i++) out.push({ op: Op.PrimaryOnly, p: i, a: -1 });
        for (let j = a0; j < a1; j++) out.push({ op: Op.AlternateOnly, p: -1, a: j });
        return;
    }
    let pi = p0, aj = a0;
    for (const [i, j] of anchors) {
        alignRange(P, A, pi, i, aj, j, depth + 1, out);
        out.push({ op: Op.Agree, p: i, a: j });
        pi = i + 1;
        aj = j + 1;
    }
    alignRange(P, A, pi, p1, aj, a1, depth + 1, out);
}

/** Token pairs from n-grams that occur exactly once on each side, kept in order (patience diff). */
function uniqueAnchors(P: Token[], A: Token[], p0: number, p1: number, a0: number, a1: number, n: number): [number, number][] {
    const key = (T: Token[], i: number) => T.slice(i, i + n).map((t) => t.norm).join(" ");
    const count = (T: Token[], s: number, e: number) => {
        const map = new Map<string, number>();
        for (let i = s; i + n <= e; i++) {
            const k = key(T, i);
            map.set(k, map.has(k) ? -1 : i);
        }
        return map;
    };
    const inP = count(P, p0, p1), inA = count(A, a0, a1);
    const pairs: [number, number][] = [];
    for (const [k, i] of inP) {
        const j = inA.get(k);
        if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]);
    }
    pairs.sort((x, y) => x[0] - y[0]);

    // Longest increasing subsequence on the alternate index.
    const tails: number[] = [], prev: number[] = new Array(pairs.length).fill(-1);
    for (let k = 0; k < pairs.length; k++) {
        let lo = 0, hi = tails.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (pairs[tails[mid]][1] < pairs[k][1]) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0) prev[k] = tails[lo - 1];
        tails[lo] = k;
    }
    const chain: [number, number][] = [];
    for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) chain.push(pairs[k]);
    chain.reverse();

    // Expand each n-gram into token pairs, keeping both indices strictly increasing.
    const out: [number, number][] = [];
    for (const [i, j] of chain) {
        for (let d = 0; d < n; d++) {
            const last = out[out.length - 1];
            if (!last || (i + d > last[0] && j + d > last[1])) out.push([i + d, j + d]);
        }
    }
    return out;
}

/** Weighted edit-distance alignment. Substitution is cheaper than delete + insert. */
function alignDP(P: Token[], A: Token[], p0: number, p1: number, a0: number, a1: number, out: Step[]): void {
    const n = p1 - p0, m = a1 - a0, w = m + 1;
    const GAP = 2, SUB = 3, NEAR = 1;
    const pairCost = [0, NEAR, SUB];
    const cost = new Uint32Array((n + 1) * w);
    const back = new Uint8Array((n + 1) * w); // 0 diag, 1 up (primary only), 2 left (alternate only)
    for (let i = 1; i <= n; i++) { cost[i * w] = i * GAP; back[i * w] = 1; }
    for (let j = 1; j <= m; j++) { cost[j] = j * GAP; back[j] = 2; }
    for (let i = 1; i <= n; i++) {
        const pn = P[p0 + i - 1].norm;
        for (let j = 1; j <= m; j++) {
            const diag = cost[(i - 1) * w + j - 1] + pairCost[compare(pn, A[a0 + j - 1].norm)];
            const up = cost[(i - 1) * w + j] + GAP;
            const left = cost[i * w + j - 1] + GAP;
            let best = diag, dir = 0;
            if (up < best) { best = up; dir = 1; }
            if (left < best) { best = left; dir = 2; }
            cost[i * w + j] = best;
            back[i * w + j] = dir;
        }
    }
    const rev: Step[] = [];
    for (let i = n, j = m; i > 0 || j > 0;) {
        const dir = back[i * w + j];
        if (dir === 0) {
            const p = p0 + i - 1, a = a0 + j - 1;
            const c = compare(P[p].norm, A[a].norm);
            rev.push({ op: c === Match.Same ? Op.Agree : c === Match.Near ? Op.Near : Op.Sub, p, a });
            i--; j--;
        } else if (dir === 1) {
            rev.push({ op: Op.PrimaryOnly, p: p0 + i - 1, a: -1 });
            i--;
        } else {
            rev.push({ op: Op.AlternateOnly, p: -1, a: a0 + j - 1 });
            j--;
        }
    }
    for (let k = rev.length - 1; k >= 0; k--) out.push(rev[k]);
}

// ─── Blocks & clusters ──────────────────────────────────────────────────────────────────

interface Block {
    /** Step index range [from, to). */
    from: number;
    to: number;
    p: number[];
    a: number[];
    /** Tokens from near-miss pairs: inside the range, but carrying no weight. */
    near: Set<number>;
    weight: number;
    /** Largest count of substantive tokens on either side. 1 means a lone substitution. */
    size: number;
}

function tokenWeight(t: Token): number {
    return t.function ? 0.5 : 1;
}

/** A one-sided token repeating its neighbour on the same side ("I I went") is a stutter, not content. */
function isStutter(T: Token[], i: number): boolean {
    return (i > 0 && T[i - 1].norm === T[i].norm) || (i + 1 < T.length && T[i + 1].norm === T[i].norm);
}

function scoreBlock(P: Token[], A: Token[], block: Block): void {
    const pt = block.p.map((i) => P[i]), at = block.a.map((j) => A[j]);
    if (pt.length && at.length) {
        // Same letters, different spacing or spelling: "wellknown" / "well known", "johns" / "john's".
        const x = compact(pt), y = compact(at);
        if (x === y || (Math.min(x.length, y.length) >= 4 && levenshtein(x, y) / Math.max(x.length, y.length) <= 0.2)) return;
    }
    const side = (T: Token[], idx: number[], key: "p" | "a", oneSided: boolean) => {
        let weight = 0, size = 0;
        for (const i of idx) {
            if (block.near.has(key === "p" ? i : -1 - i) || (oneSided && isStutter(T, i))) continue;
            weight += tokenWeight(T[i]);
            size++;
        }
        return { weight, size };
    };
    const p = side(P, block.p, "p", !at.length), a = side(A, block.a, "a", !pt.length);
    block.weight = Math.max(p.weight, a.weight);
    block.size = Math.max(p.size, a.size);
}

function findBlocks(steps: Step[], P: Token[], A: Token[]): Block[] {
    const blocks: Block[] = [];
    for (let k = 0; k < steps.length;) {
        if (steps[k].op === Op.Agree) { k++; continue; }
        // Primary indices stored as-is, alternate as -1 - j, so one set serves both sides.
        const block: Block = { from: k, to: k, p: [], a: [], near: new Set(), weight: 0, size: 0 };
        for (; k < steps.length && steps[k].op !== Op.Agree; k++) {
            const { op, p, a } = steps[k];
            if (p >= 0) block.p.push(p);
            if (a >= 0) block.a.push(a);
            if (op === Op.Near) { block.near.add(p); block.near.add(-1 - a); }
        }
        block.to = k;
        scoreBlock(P, A, block);
        if (block.weight > 0) blocks.push(block);
    }
    return blocks;
}

/** Steps between two blocks that count as clear agreement (suppressed noise blocks count too). */
function islandBetween(steps: Step[], from: number, to: number): number {
    let n = 0;
    for (let k = from; k < to; k++) if (steps[k].p >= 0 || steps[k].a >= 0) n++;
    return n;
}

// ─── Public entry point ─────────────────────────────────────────────────────────────────

export function detectUnclearAudio(segments: readonly TranscriptSegment[], alternateTranscript: string): UnclearAudioReport {
    const { text: primaryText, offsets } = joinSegmentText(segments);

    const pWords: SourceWord[] = [], pTokens: Token[] = [];
    segments.forEach((seg, s) => {
        // Time by position within the trimmed text, so Whisper's leading space does not skew it.
        const lead = seg.text.length - seg.text.trimStart().length;
        const base = offsets[s], len = Math.max(seg.text.trim().length, 1), dur = Math.max(seg.end - seg.start, 0);
        const at = (c: number) => seg.start + (dur * Math.min(Math.max(c - lead, 0), len)) / len;
        tokenize(seg.text, pWords, pTokens, (st, en) => ({ start: base + st, end: base + en, startTime: at(st), endTime: at(en) }));
    });
    const aWords: SourceWord[] = [], aTokens: Token[] = [];
    tokenize(alternateTranscript, aWords, aTokens, (st, en) => ({ start: st, end: en, startTime: 0, endTime: 0 }));

    const steps = align(pTokens, aTokens);
    const agreed = steps.filter((s) => s.op === Op.Agree).length;
    const total = pTokens.length + aTokens.length;
    const agreement = total ? (2 * agreed) / total : 1;

    // Cluster blocks: a clear island of at least MIN_CLEAR_ISLAND agreeing tokens splits them.
    const clusters: Block[][] = [];
    for (const block of findBlocks(steps, pTokens, aTokens)) {
        const current = clusters[clusters.length - 1];
        const lastBlock = current?.[current.length - 1];
        if (lastBlock && islandBetween(steps, lastBlock.to, block.from) < MIN_CLEAR_ISLAND) current.push(block);
        else clusters.push([block]);
    }

    const found: Found[] = [];
    for (const cluster of clusters) {
        const weight = cluster.reduce((s, b) => s + b.weight, 0);
        const scattered = cluster.every((b) => b.size <= 1);
        if (weight < MIN_WEIGHT || (scattered && weight < MIN_SCATTERED_WEIGHT)) continue;
        const next = locate(cluster, steps, pWords, pTokens, aWords, aTokens, segments);
        // One source word can expand to several tokens ("123", "a-b-c-d"), so two clusters can
        // land on the same word. Merge them so ranges stay disjoint and edits apply safely.
        const prev = found[found.length - 1];
        if (prev && (next.primary.start < prev.primary.end || next.primary.start === prev.primary.start)) {
            prev.primary.end = Math.max(prev.primary.end, next.primary.end);
            prev.alternate.start = Math.min(prev.alternate.start, next.alternate.start);
            prev.alternate.end = Math.max(prev.alternate.end, next.alternate.end);
            prev.endTime = Math.max(prev.endTime, next.endTime);
        } else {
            found.push(next);
        }
    }

    const spans = found.map(({ primary, alternate, startTime, endTime }): UnclearSpan => ({
        kind: primary.start === primary.end ? "missing" : alternate.start === alternate.end ? "unconfirmed" : "conflict",
        primary,
        startTime,
        endTime: Math.max(endTime, startTime),
        primaryText: primaryText.slice(primary.start, primary.end),
        alternateText: alternateTranscript.slice(alternate.start, alternate.end),
        alternateRange: alternate,
    }));
    return { primaryText, spans, agreement };
}

interface Found {
    primary: TextRange;
    alternate: TextRange;
    startTime: number;
    endTime: number;
}

function locate(
    cluster: Block[], steps: Step[],
    pWords: SourceWord[], pTokens: Token[], aWords: SourceWord[], aTokens: Token[],
    segments: readonly TranscriptSegment[],
): Found {
    const from = cluster[0].from, to = cluster[cluster.length - 1].to;
    const pIdx = cluster.flatMap((b) => b.p), aIdx = cluster.flatMap((b) => b.a);
    /** Nearest token on one side before (-1) or after (1) the cluster, or -1. */
    const neighbour = (side: "p" | "a", dir: -1 | 1): number => {
        for (let k = dir < 0 ? from - 1 : to; k >= 0 && k < steps.length; k += dir) if (steps[k][side] >= 0) return steps[k][side];
        return -1;
    };
    const rangeOf = (words: SourceWord[], tokens: Token[], idx: number[], side: "p" | "a"): TextRange => {
        if (idx.length) return { start: words[tokens[Math.min(...idx)].word].start, end: words[tokens[Math.max(...idx)].word].end };
        // Insertion point: just after the previous word on this side, else before the next one.
        const before = neighbour(side, -1), after = neighbour(side, 1);
        const at = before >= 0 ? words[tokens[before].word].end : after >= 0 ? words[tokens[after].word].start : 0;
        return { start: at, end: at };
    };

    let startTime: number, endTime: number;
    if (pIdx.length) {
        startTime = pWords[pTokens[Math.min(...pIdx)].word].startTime;
        endTime = pWords[pTokens[Math.max(...pIdx)].word].endTime;
    } else {
        // Missing speech: the gap between the neighbouring primary words.
        const before = neighbour("p", -1), after = neighbour("p", 1);
        startTime = before >= 0 ? pWords[pTokens[before].word].endTime : segments[0]?.start ?? 0;
        endTime = after >= 0 ? pWords[pTokens[after].word].startTime : segments[segments.length - 1]?.end ?? startTime;
    }
    return {
        primary: rangeOf(pWords, pTokens, pIdx, "p"),
        alternate: rangeOf(aWords, aTokens, aIdx, "a"),
        startTime,
        endTime,
    };
}
