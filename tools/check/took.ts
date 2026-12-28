#!/usr/bin/env node
// The `check` job says how long the check took (#530), whose aim is 6 minutes:
// said, and warned past, never failed on. The clock starts at the static
// job's first step, which a re-run of failed jobs does not run again, so a
// later attempt's time counts the wait between attempts and is not warned on.
import { appendFileSync } from "node:fs";

/** The aim, in seconds: a time past it is warned on. */
export const AIM_SECONDS = 360;

/** The line the job prints for a check that started and ended at these times, in seconds, and whether it warns. */
export function took(asked: { readonly started: number; readonly ended: number; readonly attempt: number }): {
  readonly line: string;
  readonly warns: boolean;
} {
  const seconds = asked.ended - asked.started;
  const time = `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  if (asked.attempt > 1) {
    return {
      line: `Attempt ${asked.attempt} of the check ended ${time} after the first attempt's first step, a time that counts the wait between attempts.`,
      warns: false,
    };
  }
  return { line: `The check took ${time} from its first step.`, warns: seconds > AIM_SECONDS };
}

// node tools/check/took.ts <started> <attempt>, with the time it started in seconds since the epoch.
if (process.argv[1] === import.meta.filename) {
  const [started, attempt] = process.argv.slice(2).map(Number);
  if (started === undefined || attempt === undefined || !Number.isInteger(started) || !Number.isInteger(attempt)) {
    process.stderr.write("usage: node tools/check/took.ts <started> <attempt>\n");
    process.exit(2);
  }
  const { line, warns } = took({ started, ended: Math.floor(Date.now() / 1000), attempt });
  process.stdout.write(`${line}\n`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined) appendFileSync(summary, `${line}\n`);
  if (warns) process.stdout.write(`::warning title=check took over 6 minutes::${line} The aim is 6 minutes (#530).\n`);
}
