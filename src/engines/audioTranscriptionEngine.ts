import { TranscriptionSettings } from "src/settings";
import { TFile, Vault, App } from "obsidian";
import { StatusBar } from "../status";
import type { DiarizedSegment, TimedWord } from "./speakerAttribution";
import { AutoWikilinkEngine, UserCancelledError } from "./autoWikilinkEngine";
import { detectUnclearAudio, joinSegmentText, TranscriptSegment, UnclearSpan } from "./unclearAudioDetector";

/**
 * Second pass used only for comparison: the same model as the primary, sampled at a modest fixed
 * temperature so it can diverge where the audio is uncertain. Its text never reaches the journal.
 * The primary request sends no temperature, so it keeps Whisper's default (0, which the API
 * documents as raising temperature automatically on weak decodes). An explicit value has no such
 * fallback. 0.2 is provisional and needs measuring on real recordings.
 * Limitation: two passes of one model share its biases, so words both passes invent agree.
 */
export const VERIFIER = { model: "whisper-1", temperature: "0.2" } as const;

/** Why the unclear-audio check could not run. The primary transcript is still used, unchanged. */
export type CheckUnavailable = "second_pass_failed" | "second_pass_empty" | "no_timing" | "check_failed";

export interface CheckedTranscription {
    /** Whisper's own `text`, exactly as returned. Span ranges index into it. */
    text: string;
    /**
     * Present when the comparison ran. No spans means no disagreement was found, not that the audio
     * is proven clear. `incompleteFrom` (seconds) means the second pass appears to stop there:
     * nothing after it was checked, and flags before it are still usable.
     */
    check?: {
        spans: UnclearSpan[]; agreement: number; incompleteFrom?: number;
        /** Seconds of audio the transcript covers (end of Whisper's last segment). */
        duration: number;
        /**
         * Disagreements where the second pass was itself degenerate (a repetition loop, by Whisper's own
         * compression test). They say nothing about the audio, so they are neither marked nor trusted.
         */
        unchecked: UnclearSpan[];
        /** Second-pass transcript, in memory only, for the semantic check's local context. Never logged. */
        alternateText: string;
    };
    unavailable?: CheckUnavailable;
    speakerTiming?: { words: TimedWord[]; segments: DiarizedSegment[] };
}

export const DIARIZATION_MODEL = "gpt-4o-transcribe-diarize";

const TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";

export class AudioTranscriptionEngine {
    private readonly autoWikilinkEngine: AutoWikilinkEngine;

    constructor(
        private readonly settings: TranscriptionSettings,
        private readonly vault: Vault,
        private readonly statusBar: StatusBar | null,
        private readonly app: App,
    ) {
        this.autoWikilinkEngine = new AutoWikilinkEngine(settings, vault, statusBar, app);
    }

    async transcribe(file: TFile): Promise<string> {
        const fileContent = await this.vault.readBinary(file);
        const formData = new FormData();
        formData.append("file", new Blob([fileContent]), file.name);
        formData.append("model", "whisper-1");

        const response = await fetch(TRANSCRIPTIONS_URL, {
            method: "POST",
            headers: { Authorization: `Bearer ${this.settings.openaiKey}` },
            body: formData,
        });

        if (!response.ok) throw new Error(`Transcription API error: ${response.status}`);
        const { text } = await response.json();
        return text ?? "";
    }

    /**
     * Timestamped whisper-1 and an independent second pass, in parallel, from one file read.
     * A primary failure fails the step. A second-pass failure, an empty second pass or unusable
     * timing only skips the check. Cancelling aborts both requests.
     */
    async transcribeWithCheck(file: TFile, signal?: AbortSignal): Promise<CheckedTranscription> {
        return this.transcribeDetailed(file, true, false, signal);
    }

    async transcribeWithSpeakers(file: TFile, check: boolean, signal?: AbortSignal): Promise<CheckedTranscription> {
        return this.transcribeDetailed(file, check, true, signal);
    }

    private async transcribeDetailed(file: TFile, check: boolean, speakers: boolean, signal?: AbortSignal): Promise<CheckedTranscription> {
        const audio = await this.vault.readBinary(file);
        if (signal?.aborted) throw new UserCancelledError();
        const blob = new Blob([audio]);
        const requests = new AbortController();
        const abort = () => requests.abort();
        signal?.addEventListener("abort", abort);
        try {
            // Settles to text or a failure reason. It never rejects, so it cannot become unhandled.
            // Same request shape as the primary (tested on the real API), plus the fixed temperature.
            // Its segment end time is extra coverage evidence; if absent, the check works without it.
            const secondPass = check ? this.post(blob, file.name, {
                model: VERIFIER.model, response_format: "verbose_json", "timestamp_granularities[]": "segment",
                temperature: VERIFIER.temperature,
            }, requests.signal)
                .then(
                    (json): { text: string; end?: number; degenerate: TimeRange[] } | { failed: CheckUnavailable } =>
                        typeof json?.text === "string" && json.text.trim()
                            ? { text: json.text, end: lastSegmentEnd(json.segments, json.text), degenerate: degenerateSegments(json.segments) }
                            : { failed: "second_pass_empty" },
                    () => ({ failed: "second_pass_failed" as const }),
                ) : undefined;
            const diarization = speakers ? this.post(blob, file.name, {
                model: DIARIZATION_MODEL, response_format: "diarized_json", chunking_strategy: "auto",
            }, requests.signal).then(
                json => Array.isArray(json?.segments) ? json.segments as DiarizedSegment[] : [],
                () => [],
            ) : undefined;

            let primary: any;
            try {
                primary = await this.post(blob, file.name, {
                    model: "whisper-1", response_format: "verbose_json", "timestamp_granularities[]": "segment",
                }, requests.signal, speakers);
            } catch (error) {
                requests.abort();
                throw signal?.aborted ? new UserCancelledError() : error;
            }

            const text: string = typeof primary?.text === "string" ? primary.text : "";
            if (!text.trim()) {
                requests.abort();
                return { text };
            }
            const speakerSegments = await diarization;
            if (signal?.aborted) throw new UserCancelledError();
            const speakerTiming = speakerSegments?.length && Array.isArray(primary.words)
                ? { words: primary.words as TimedWord[], segments: speakerSegments } : undefined;
            const base = { text, speakerTiming };
            if (!secondPass) return base;
            const segments = usableSegments(primary.segments, text);
            if (!segments) {
                requests.abort();
                return { ...base, unavailable: "no_timing" };
            }

            const alternate = await secondPass;
            if (signal?.aborted) throw new UserCancelledError();
            if ("failed" in alternate) return { ...base, unavailable: alternate.failed };
            try {
                const report = detectUnclearAudio(segments, alternate.text);
                const mapped = mapSpansOnto(report.primaryText, text, report.spans);
                if (!mapped) return { ...base, unavailable: "check_failed" };
                const duration = segments[segments.length - 1].end;
                const { spans: covered, incompleteFrom } = splitIncompleteTail(mapped, duration, alternate.end);
                const overlaps = (s: UnclearSpan) => alternate.degenerate.some((d) => s.startTime < d.end && s.endTime > d.start);
                const spans = covered.filter((s) => !overlaps(s));
                const unchecked = covered.filter(overlaps);
                return { ...base, check: { spans, unchecked, agreement: report.agreement, duration, incompleteFrom, alternateText: alternate.text } };
            } catch (error) {
                console.error("Unclear-audio check failed:", error);
                return { ...base, unavailable: "check_failed" };
            }
        } finally {
            signal?.removeEventListener("abort", abort);
        }
    }

    private async post(file: Blob, name: string, fields: Record<string, string>, signal: AbortSignal, wordTimings = false): Promise<any> {
        const formData = new FormData();
        formData.append("file", file, name);
        for (const [key, value] of Object.entries(fields)) formData.append(key, value);
        if (wordTimings) formData.append("timestamp_granularities[]", "word");
        const response = await fetch(TRANSCRIPTIONS_URL, {
            method: "POST",
            headers: { Authorization: `Bearer ${this.settings.openaiKey}` },
            body: formData,
            signal,
        });
        if (!response.ok) throw new Error(`Transcription API error: ${response.status}`);
        return response.json();
    }
}

interface TimeRange { start: number; end: number }

/**
 * Whisper treats a decode with compression ratio above 2.4 as failed (heavy repetition) and retries
 * at a higher temperature. The second pass runs at a fixed temperature with no such retry, so its
 * failed segments are kept here as time ranges where it is no evidence either way.
 */
const DEGENERATE_COMPRESSION_RATIO = 2.4;

function degenerateSegments(raw: unknown): TimeRange[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && Number.isFinite(s.compression_ratio)
            && s.compression_ratio > DEGENERATE_COMPRESSION_RATIO)
        .map((s) => ({ start: s.start, end: s.end }));
}

/**
 * Segments are usable only if their times are sane and their text is the transcript itself.
 * Otherwise ranges and times could point at the wrong words.
 */
function usableSegments(raw: unknown, text: string): TranscriptSegment[] | null {
    if (!Array.isArray(raw) || !raw.length) return null;
    const segments: TranscriptSegment[] = [];
    let previousStart = 0;
    for (const s of raw) {
        const { start, end, text: segmentText } = s ?? {};
        if (typeof segmentText !== "string" || !Number.isFinite(start) || !Number.isFinite(end)) return null;
        if (start < previousStart - 0.5 || end < start) return null;
        previousStart = start;
        segments.push({ start, end, text: segmentText });
    }
    if (!(segments[segments.length - 1].end > 0)) return null;
    return squash(joinSegmentText(segments).text) === squash(text) ? segments : null;
}

const squash = (t: string) => t.replace(/\s+/g, " ").trim();

/** End time of the last usable segment, or undefined if timing is absent or inconsistent. */
function lastSegmentEnd(raw: unknown, text: string): number | undefined {
    const segments = usableSegments(raw, text);
    return segments ? segments[segments.length - 1].end : undefined;
}

/**
 * Coverage guard. A long range at the end with (almost) nothing from the second pass looks like
 * the second pass stopped early (seen once with a different verifier model; the cause is unknown).
 * It is reported as an apparently incomplete check, not as unclear audio, and is not offered for
 * review. If the second pass's own timestamps show it covered most of that range, it is a real
 * disagreement and stays for review. The primary text is never touched; earlier flags are kept.
 */
export function splitIncompleteTail(
    spans: UnclearSpan[], duration: number, alternateEnd?: number,
): { spans: UnclearSpan[]; incompleteFrom?: number } {
    const tail = spans[spans.length - 1];
    if (!tail) return { spans };
    if (alternateEnd !== undefined && alternateEnd >= (tail.startTime + tail.endTime) / 2) return { spans };
    // The second pass's last few words can merge into the tail, so "almost nothing" counts too.
    const count = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;
    const alternateWords = count(tail.alternateText), primaryWords = count(tail.primaryText);
    if (tail.kind === "missing" || alternateWords > Math.max(3, 0.1 * primaryWords)) return { spans };
    const length = tail.endTime - tail.startTime;
    const reachesEnd = tail.endTime >= duration - 5;
    if (!reachesEnd || length < Math.max(30, 0.25 * duration)) return { spans };
    return { spans: spans.slice(0, -1), incompleteFrom: tail.startTime };
}

/**
 * Move span ranges from the joined segment text onto Whisper's own `text`. The two differ only in
 * whitespace, so non-space characters correspond one to one. Returns null if anything does not line
 * up, or if spans would be out of order or overlap.
 */
function mapSpansOnto(joined: string, raw: string, spans: UnclearSpan[]): UnclearSpan[] | null {
    const toRaw: number[] = [];
    for (let j = 0, r = 0; j < joined.length; j++) {
        if (/\s/.test(joined[j])) continue;
        while (r < raw.length && /\s/.test(raw[r])) r++;
        if (raw[r] !== joined[j]) return null;
        toRaw[j] = r++;
    }
    let previousEnd = 0;
    const mapped: UnclearSpan[] = [];
    for (const span of spans) {
        const { start, end } = span.primary;
        let rawStart: number | undefined, rawEnd: number | undefined;
        if (start === end) {
            // Insertion point: after the previous word, else before the next one.
            rawStart = rawEnd = start > 0 && toRaw[start - 1] !== undefined ? toRaw[start - 1] + 1 : toRaw[start];
        } else {
            rawStart = toRaw[start];
            rawEnd = toRaw[end - 1] === undefined ? undefined : toRaw[end - 1] + 1;
        }
        if (rawStart === undefined || rawEnd === undefined || rawStart < previousEnd) return null;
        const primaryText = raw.slice(rawStart, rawEnd);
        if (squash(primaryText) !== squash(span.primaryText)) return null;
        mapped.push({ ...span, primary: { start: rawStart, end: rawEnd }, primaryText });
        previousEnd = rawEnd;
    }
    return mapped;
}
