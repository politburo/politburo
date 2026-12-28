#!/usr/bin/env node
// The `check` job says how long the check took (#530), whose aim is 6 minutes:
// said, and warned past, never failed on. The clock starts at the static
// job's first step. A re-run of failed jobs runs static again only when static
// failed, which starts the clock again in that attempt; otherwise the clock is
// an earlier attempt's, so the time counts the wait between attempts and is
// not warned on.
import { appendFileSync } from "node:fs";

/** The aim, in seconds: a time past it is warned on. */
export const AIM_SECONDS = 360;

/** The line the job prints for a check that started and ended at these times, in seconds, and whether it warns. */
export function took(asked: {
  readonly started: number;
  readonly startedIn: number;
  readonly ended: number;
  readonly attempt: number;
}): { readonly line: string; readonly warns: boolean } {
  const seconds = asked.ended - asked.started;
  const time = `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  if (asked.startedIn < asked.attempt) {
    return {
      line: `Attempt ${asked.attempt} of the check ended ${time} after the first step of attempt ${asked.startedIn}, a time that counts the wait between attempts.`,
      warns: false,
    };
  }
  const which = asked.attempt > 1 ? `Attempt ${asked.attempt} of the check` : "The check";
  return { line: `${which} took ${time} from its first step.`, warns: seconds > AIM_SECONDS };
}

// node tools/check/took.ts <started> <started-in> <attempt>: the time the clock
// started, in seconds since the epoch, the attempt it started in, and this attempt.
if (process.argv[1] === import.meta.filename) {
  const [started, startedIn, attempt] = process.argv.slice(2).map(Number);
  if (
    started === undefined ||
    startedIn === undefined ||
    attempt === undefined ||
    ![started, startedIn, attempt].every(Number.isInteger)
  ) {
    process.stderr.write("usage: node tools/check/took.ts <started> <started-in> <attempt>\n");
    process.exit(2);
  }
  const { line, warns } = took({ started, startedIn, ended: Math.floor(Date.now() / 1000), attempt });
  process.stdout.write(`${line}\n`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary !== undefined) appendFileSync(summary, `${line}\n`);
  if (warns) process.stdout.write(`::warning title=check took over 6 minutes::${line} The aim is 6 minutes (#530).\n`);
}
