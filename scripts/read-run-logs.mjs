import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { extractStep, sortReports, summarizeRun, validateRun } from "./lib/runLogReport.mjs";

const USAGE = `Usage:
  node scripts/read-run-logs.mjs <run.json | logs-folder>
      Feedback-first view: handwritten run notes, completed and paused review
      feedback, step status and timing, and compact link decisions.
      Contains private feedback and entity names, but omits full transcripts.

  node scripts/read-run-logs.mjs <run.json> --step <name>
      Full step view for ONE explicitly selected run file: replayable input, output,
      details, and model calls. If the pipeline changed between pause and resume, it
      also shows the step definition used after resuming and both full definitions.
      Contains private journal text and candidate data.`;

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
}

const [target, option, stepName, ...extra] = args;
if (extra.length || (option !== undefined && (option !== "--step" || !stepName))) {
    console.error("Expected a run file or a folder, optionally followed by --step <name>.\n\n" + USAGE);
    process.exit(1);
}

async function readRun(source) {
    return validateRun(JSON.parse(await readFile(source, "utf8")));
}

try {
    const isDirectory = (await stat(target)).isDirectory();

    if (stepName) {
        if (isDirectory) {
            throw new Error("--step needs one explicitly selected run file, not a folder. " +
                "List the folder first, then pass the chosen run's .json path.");
        }
        console.log(JSON.stringify(extractStep(await readRun(target), stepName, target), null, 2));
    } else {
        const sources = isDirectory
            ? (await readdir(target, { withFileTypes: true }))
                .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
                .map(entry => join(target, entry.name))
            : [target];
        const reports = [];
        let skipped = 0;
        for (const source of sources) {
            try {
                reports.push(summarizeRun(await readRun(source), source));
            } catch (error) {
                if (!isDirectory) throw error;
                skipped++;
            }
        }
        if (skipped) console.error("Skipped " + skipped + " unreadable or unrelated JSON file(s).");
        console.log(JSON.stringify(sortReports(reports), null, 2));
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
