// --- Pipeline Definition ---

export interface PipelineDefinition {
    inputs: PipelineInputSource[];
    steps: PipelineStep[];
}

// --- Pipeline Step Types ---

export type PipelineStep =
    | AudioTranscriptionPipelineStep
    | LlmPipelineStep
    | HumanPipelineStep
    | TemplatingPipelineStep
    | AutoWikilinkPipelineStep
    | AddHeadersPipelineStep;

export interface AudioTranscriptionPipelineStep extends BasePipelineStep {
    type: "audio_transcription";
    file: string;
    /**
     * Opt-in (the name is kept for existing pipelines; there is no review dialog). Also runs an
     * independent second transcription (an extra paid call on the same key). Passages where the
     * two disagree in content become `(inaudible …)` markers before any later step, and a
     * one-line summary is shown in the entity review, or as a notice if there is none.
     */
    unclear_audio_review?: boolean;
    /**
     * With `unclear_audio_review`, on unless set to false. A filter on the detector's flags: small
     * ones (short snippets with a few words of context, never the whole entry) go in one OpenAI
     * Responses request per recording, and those judged to carry the same content keep Whisper's text.
     */
    unclear_audio_semantic_check?: boolean;
}

export interface LlmPipelineStep extends BasePipelineStep {
    type: "llm";
    model: LlmModel;
    prompt: LlmPromptPart[];
}

export interface LlmPromptPart {
    role: "system" | "user" | "assistant";
    content: string;
}

export interface LlmModel {
    name: string;
    temperature: number;
}

export interface HumanPipelineStep extends BasePipelineStep {
    type: "human";
    prompt: string;
}

export interface TemplatingPipelineStep extends BasePipelineStep {
    type: "templating";
    template: string;
}

/** How candidate files are pre-filtered before LLM narrowing */
export type MatchStrategy = "phonetic" | "semantic";

export interface AutoWikilinkEntityType {
    type: string;
    description?: string;
    match_strategy: MatchStrategy;
    files: string[];
}

export interface AddHeadersPipelineStep extends BasePipelineStep {
    type: "add_headers";
    input: string;
    model: LlmModel;
    system_prompt: string;
}

export interface AutoWikilinkPipelineStep extends BasePipelineStep {
    type: "auto_wikilink";
    entity_types: AutoWikilinkEntityType[];
    input: string;
    /** Optional OpenAI model for entity tagging. Omitted: the plugin default (currently gpt-6-luna). */
    tagging_model?: string;
}

export interface BasePipelineStep {
    type: string;
    name: string;
    if?: string;
    description: string;
}

// --- Input Sources ---

export type PipelineInputSource = FileContentInputSource | FileListInputSource;

export interface FileContentInputSource {
    name: string;
    type: "file_content";
    file: string;
}

// TODO: Haven't thought about this interface as much - should folder support globs?
export interface FileListInputSource {
    name: string;
    type: "file_list";
    folder: string;
    frontmatterProperties: string[];
}
