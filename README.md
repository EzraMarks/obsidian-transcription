# Obsidian Transcription

Automatically transcribe audio files and run customizable AI-powered steps—cleanup, formatting, summarization, and auto-linking—to generate clean, structured Markdown notes.

## Contact

Contact me by [email](mailto:ezra@ezramarks.com) if you have any comments, issues, or suggestions.

## Configuration

Create a YAML spec (e.g. `transcription.yaml`) in your vault:

```yaml
additional_inputs:
    - name: folder_files
      type: file_list
      folder: /
      frontmatterProperties:
          - aliases

    - name: readme_text
      type: file_content
      file: Other File.md

steps:
    - name: summarize
      type: llm
      description: Summarize user text
      model:
          name: gpt-4o
          temperature: 0.3
      prompt:
          - role: system
            content: >
                You are a helpful assistant that summarizes text.
          - role: user
            content: >
                Summarize the following: {{ input }}

    - name: identify_gaps
      type: llm
      description: Determine missing information
      model:
          name: gpt-4o
          temperature: 0.2
      prompt:
          - role: system
            content: >
                Ask one meaningful question
          - role: user
            content: >
                Given the summary: "{{ summarize }}", ask one meaningful question.

    - name: needs_clarification
      type: llm
      description: Decide whether clarification is needed
      model:
          name: gpt-4o
          temperature: 0
      prompt:
          - role: system
            content: >
                You decide if any questions identified are meaningful. You must either respond 'Yes' or 'No'.
          - role: user
            content: >
                Just say "Yes"

    - name: request_clarification
      type: human
      description: Ask user for clarification
      if: "{{ needs_clarification == 'Yes' }}"
      prompt: >
          Please answer these clarifying questions: {{ identify_gaps }}

    - name: generate_response
      type: llm
      description: Generate final reply
      model:
          name: gpt-4o
          temperature: 0.7
      prompt:
          - role: system
            content: >
                You are a terse chatbot.
          - role: user
            content: >
                Write a short reply using: Summary: {{ summarize }} Clarification: {{ request_clarification | default("N/A") }}

    - name: manual_string_template
      type: templating
      description: Apply string template to generate a final formatted output
      template: |
          Final output:
          - Summary: {{ summarize }}
          - Gaps: {{ folder_files }}
          - Clarification: {{ request_clarification | default("No clarification needed") }}
          - ... okay then! {{ identify_gaps }}
          - This: {{ needs_clarification }}
```

### Example Step: Auto-Wikilink

The auto_wikilink is one of many step types you can use, but it is specialized to create Obsidian wikilinks to known entities in the input text.

```yaml
steps:
    - name: make_links
      type: auto_wikilink
      description: Link entities in text
      entity_types:
          - type: person
            match_strategy: phonetic
            files:
                - Tags/People/*
          - type: project
            match_strategy: semantic
            files:
                - General/Projects/*
      input: "{{ cleaned_text }}"
```

This will scan your `Tags/` and `General/Projects/` folders and convert recognized terms into Obsidian links.

Entity tagging uses `gpt-6-luna` by default. Set `tagging_model: <model>` on the `auto_wikilink` step to use another OpenAI chat model. The pipeline bypasses entity linking and logs a notice if tagging changes the transcript after tags are removed.

This step makes use of both the "aliases" frontmatter property, as well as the "misspellings" frontmatter property. Populating the "misspellings" list in frontmatter is a great way to improve accuracy for linking to entities that are often misspelled with automatic transcription, such as people's names.

In the link review, **Context** shows short excerpts around each mention; **More context** reveals whole surrounding paragraphs (repeated mentions are shown once), and **Less context** steps back. When a suggestion came from a saved misspelling, the review says so and offers **Remove**. The removal is only a pending choice: **Keep** undoes it, pausing the review keeps it, and it is written to the note's frontmatter only when you apply the review. Next to the linked note, **as …** sets the link text (a note name, an alias, a new alias, or the transcript text).

### Optional: Check Unclear Audio

Off by default. To turn it on, add `unclear_audio_review: true` to an `audio_transcription` step. Pipelines without it work exactly as before. In the reference pipeline (`referenceConfiguration/journalTranscription.yaml`), the line is already there, commented out.

```yaml
steps:
    - name: transcription
      type: audio_transcription
      description: Transcribe an audio file into text
      file: "{{ input_file }}"
      unclear_audio_review: true # extra paid calls per recording
      # unclear_audio_semantic_check: false  # optional: turn off the wording check
```

**Cost:** each recording is uploaded twice with your OpenAI key, both times to `whisper-1`. The first request is the usual timestamped transcript and stays the journal text. The second is a comparison pass at a small fixed temperature (0.2, provisional), billed as a second Whisper call. Both run in parallel from one read of the file, so the step waits for whichever finishes last. The second transcription never goes into the note or the run log. When there are small flags, the wording check adds one small OpenAI text request per recording.

Two passes of the same model share its habits, so words both passes invent agree with each other and are not flagged. No flag means no disagreement was found, not that the audio was clear.

There is no unclear-audio dialog: nothing to listen to or decide. Where the two transcriptions disagree in a sustained way, the check settles what it can and marks the rest:

- Spelling, punctuation, filler words and single-word differences don't count as disagreements.
- The **wording check** (below) clears disagreements that carry the same content, such as a time written two ways (`1.30am` vs `1:30 a.m.`), a filler phrase only one transcription kept, or a clause one pass repeated. Whisper's text is kept there.
- Every other disagreement is replaced in the transcript by a marker such as `(inaudible 5:00–5:09)`, before cleanup or any later step runs. No model chooses between the two wordings: without the audio, that would only be a guess. The marker means the recognizers could not agree; the words may still be recoverable from the recording. Text between flagged passages is never changed.
- Where the second pass is itself unreliable, it can't confirm or contradict anything, so that stretch is left as Whisper wrote it and reported as not checked. That covers a repetition loop (by Whisper's own compression test) and an apparent early stop (a long stretch at the end with almost nothing from it, and its own timestamps don't reach it). This describes the symptom, not a known cause.

One short line summarizes each recording, for example `rec.m4a: 39 s of 2:37 inaudible (25%), 8 passages.`, so noisy microphones or backgrounds are easy to notice over time. It appears at the top of the link review (`auto_wikilink`) if that opens. Otherwise it is a notice when the transcription finishes. Recordings with nothing to report show nothing. It is carried along if the link review is paused and resumed. The run log keeps the counts (seconds, passages, unchecked seconds) and no text.

Later steps see a tag such as `<audio-gap id="1-qzxkt" />`. Prompts that rewrite text containing these tags instruct the model to copy them exactly, so a cleanup prompt can't rewrite the times or build on the replaced words. The real marker is put back in the final text. If a later step loses the tag, the marker is added at the end of the entry with its time range, and a notice says so. Run log summaries include audio-gap counts when cleanup, entity tagging or linking, or the final output loses, reformats, duplicates, or returns an unrecognized tag. The counts contain no transcript text or tag IDs.

#### Wording check

On by default whenever `unclear_audio_review` is on; set `unclear_audio_semantic_check: false` to turn it off. With it off, every flagged disagreement becomes a marker, including formatting-only ones. It only ever clears flags: detection is unchanged, and it never adds a marker.

Small flags (up to 6 words a side and 8 seconds) are eligible. So is a flag where Whisper's wording is that short but the second pass has up to 28 words (200 characters), for example where it may restate nearby speech. Those are sent with up to 16 surrounding words a side (160 characters), so the check can see whether the extra wording adds anything new. A long wording only in Whisper's transcript is never eligible. Eligible flags go in one OpenAI Responses request per recording (model `gpt-6-luna`, low reasoning effort, `store: false`, strict JSON schema output, at most 20 items, 20-second timeout). Each item sends a short excerpt of each transcription: its wording at the flag and up to 8 of its own surrounding words a side (located by the alignment), never the whole entry. The request only asks whether the two excerpts differ in content, with three answers: no content difference, different, or inconclusive. It never picks or writes wording, and Whisper's wording stays in the journal. Wordings over 80 characters are never sent, and context is capped at 80 characters per side. A flag is cleared only on exactly one `no_content_difference` answer for it. A flag judged `different` or `inconclusive` becomes a marker. A flag with no usable verdict keeps Whisper's text and is counted in the summary line as "could not be checked": a failed check says nothing about the audio. No usable verdict means a missing, repeated or invalid answer, a refusal, an incomplete or malformed reply, an error or a timeout. If the request itself failed, the line also says "wording check unavailable". Larger disagreements are always marked without a request. If there are no small flags, no request is made. The run log records counts only.

If the second transcription fails or comes back empty, Whisper returns no usable timestamps, or the comparison itself fails, the Whisper transcript is used unchanged and the summary line says it wasn't checked. When the two transcriptions agree, nothing is marked. That means no disagreement was found, not that the audio is guaranteed clear.

## License

This project is released under the MIT License. See [LICENSE](LICENSE) for details.

## Journal transcription run logs

Set **Settings → Transcription → Run log folder** to a vault folder such as `Logs/Journal Transcription`
to write one JSON file per recording. The same file is updated if link review is paused and resumed.
Use **Link**, **New file**, or **Ignore** to resolve a suggestion. Tap its feedback icon to explain
a choice, even when accepting the suggested match. The icon beside **Apply** records a note for
the whole run. Applying or pausing the review saves both kinds of feedback.

Logs sync with the vault. They contain journal text, candidate names and paths, and model inputs
and outputs. Audio is referenced by path. The logger does not save credentials or raw provider
errors. A review paused when Obsidian exits stays marked paused in the log.

**Start with handwritten feedback.** It is the primary evidence for what the reviewer wants improved.
Run the compact reader locally. It puts any run with written feedback first, including runs whose
top-level note is empty.

    node scripts/read-run-logs.mjs "<vault>/Logs/Journal Transcription"

1. Read the run-level `note`, each step's `linkDecisions.feedback`, and `pausedReviewFeedback`.
   Read the comments themselves, including comments on accepted or ignored links. If reading raw
   JSON, per-suggestion notes are stored in `details.decisions[].reviewNote` (or legacy
   `details.reviewChoices[]`) and `details.reviewPauses[].choices[].reviewNote`.
   An empty run note does not tell you whether the reviewer left feedback elsewhere.
2. For each substantive comment, record the behavior requested and trace it to the earliest relevant
   step. Use that run's exact step name from the compact report. Compare raw transcription and
   cleanup for wording changes. For a link, compare the tagged mention, candidate pool, selected
   suggestion, and final choice to distinguish tagging, lookup, and selection.

       node scripts/read-run-logs.mjs "<run.json>" --step journal_cleanup

   Each feedback entry shows the decision it is about (outcome, suggested and chosen note,
   confidence) and `traceArgs` for the focused reader. The trace prints one entity's mentions, candidates,
   decision, paused choices and its own selection call with the model's reasoning. It also lists
   the step's other model calls by index, without the step's transcripts:

       node scripts/read-run-logs.mjs "<run.json>" --step make_links --entity "<name>"

   No selection call means the entity had zero or one candidate (one is suggested without asking a
   model), or the log predates per-entity call names.

3. Use timings, outcome counts, and audio-gap diagnostics to check how often a reported behavior
   occurs. An ignored match can be intentional. A disagreement between transcription passes does
   not establish what the audio says. Keep reviewer requests distinct from hypotheses and verified
   regressions.

The compact report includes private feedback and entity names. The full step view can include
private transcript and prompt data. Read both locally and share only approved, sanitized excerpts.

Keep raw logs out of Git and sanitize selected fixtures before sharing. Use `tests/scratch/` for
private local fixtures. Run `npm run test:offline` for the logging and reader tests.
