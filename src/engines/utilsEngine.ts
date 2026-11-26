import { App, requestUrl, TFile, Vault } from "obsidian";
import { TranscriptionSettings } from "src/settings";
import { getPhoneticEncoding, PhoneticEncoding, toArray } from "src/utils";
import { z } from "zod";
import { errorType, ModelCallRecorder } from "src/runLog";

/** Enriched Obsidian file */
export interface EnrichedFile {
    file: TFile;
    aliases: string[];
    misspellings: string[];
    // Array of all phonetic encodings of the file's name or aliases
    phoneticEncodings: PhoneticEncoding[];
}

function toOpenAIResponseFormat(name: string, schema: z.ZodObject<z.ZodRawShape>) {
    const { $schema, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
    return { type: "json_schema" as const, json_schema: { name, strict: true, schema: jsonSchema } };
}

export class UtilsEngine {
    constructor(
        private readonly settings: TranscriptionSettings,
        private readonly vault: Vault,
        private readonly app: App,
    ) {}

    /**
     * For a given sourcePath, returns the timestamp (ms since epoch)
     * using the configured lastModifiedFrontmatterField if present, otherwise file.stat.mtime.
     */
    getSourceFileTime(sourcePath: string): number {
        const sourceFile = this.getFileOrThrow(sourcePath);
        const field = this.settings.lastModifiedFrontmatterField;
        if (field) {
            const value = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter?.[field];
            if (value) {
                const parsed = new Date(value).getTime();
                if (!isNaN(parsed)) return parsed;
            }
        }
        return sourceFile.stat.mtime;
    }

    getFileOrThrow(sourcePath: string): TFile {
        const sourceFile = this.vault.getFileByPath(sourcePath);
        if (!sourceFile) throw new Error(`Source file not found for path: ${sourcePath}`);
        return sourceFile;
    }

    enrichFile(file: TFile): EnrichedFile {
        const aliases = toArray(this.app.metadataCache.getFileCache(file)?.frontmatter?.["aliases"]);
        const misspellings = toArray(this.app.metadataCache.getFileCache(file)?.frontmatter?.["misspellings"]);
        const phoneticEncodings = [file.basename, ...aliases, ...misspellings].flatMap((name) =>
            getPhoneticEncoding(name),
        );

        return {
            file,
            aliases,
            misspellings,
            phoneticEncodings,
        };
    }

    readonly defaultOpenAiModel = "gpt-4.1"; // TODO: Put in settings

    /** Calls OpenAI chat completions with given input JSON */
    async callOpenAI(params: {
        systemPrompt?: string;
        userPrompt: string;
        temperature?: number;
        responseFormat?: object;
        model?: string;
        reasoningEffort?: "none";
        maxCompletionTokens?: number;
        /** Optional run-log recorder. Receives the exact request payload (no credentials) and the response text. */
        record?: ModelCallRecorder;
        purpose?: string;
    }): Promise<string> {
        const { systemPrompt, userPrompt, temperature, responseFormat, model, maxCompletionTokens, reasoningEffort, record, purpose } = params;

        const messages = [
            ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
            { role: "user", content: userPrompt },
        ];
        const payload = {
            model: model ?? this.defaultOpenAiModel,
            messages,
            temperature,
            response_format: responseFormat,
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            max_completion_tokens: maxCompletionTokens ?? 16384,
        };
        const started = Date.now();
        try {
            const response = await requestUrl({
                url: "https://api.openai.com/v1/chat/completions",
                method: "POST",
                headers: {
                    Authorization: `Bearer ${this.settings.openaiKey}`,
                    "Content-Type": "application/json",
                },
                contentType: "application/json",
                body: JSON.stringify(payload),
            });

            const content: string = response.json.choices[0].message.content.trim();
            record?.({ purpose: purpose ?? "openai_chat", request: payload, response: content, durationMs: Date.now() - started });
            return content;
        } catch (error) {
            record?.({ purpose: purpose ?? "openai_chat", request: payload, durationMs: Date.now() - started, errorType: errorType(error) });
            throw error;
        }
    }

    async callOpenAIStructured<T extends z.ZodObject<z.ZodRawShape>>(params: {
        systemPrompt?: string;
        userPrompt: string;
        temperature?: number;
        model?: string;
        reasoningEffort?: "none";
        schemaName: string;
        schema: T;
        record?: ModelCallRecorder;
        purpose?: string;
    }): Promise<z.infer<T>> {
        const { schemaName, schema, ...rest } = params;
        const response = await this.callOpenAI({ ...rest, responseFormat: toOpenAIResponseFormat(schemaName, schema) });
        return schema.parse(JSON.parse(response));
    }
}
