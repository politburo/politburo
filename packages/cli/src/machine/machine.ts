import { readFileSync } from "node:fs";
import { hostname } from "node:os";

/**
 * The machine this CLI runs on, as the hooks need it to tell whether a
 * listener still runs (23 Dec 2026, #255): its name, this process's id, and
 * whether a process of a given id exists. A process that exists may be
 * another program that took a gone listener's id, so `running` says only that
 * an id is in use, never that the listener is. A zombie, a process that has
 * ended and that its parent has not reaped, reads as not running (23 Dec 2026,
 * #287): an orphaned listener under a first process that never reaps stays one.
 */
export type Machine = {
  readonly name: string;
  readonly process: number;
  readonly running: (process: number) => "running" | "not_running";
};

/** This machine, asked of the operating system. */
export function thisMachine(): Machine {
  return {
    name: hostname(),
    process: process.pid,
    running: (id) => {
      try {
        // Signal 0 sends nothing: it only asks whether the process exists.
        process.kill(id, 0);
      } catch (error) {
        // EPERM: it exists, and belongs to another user.
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return "not_running";
      }
      return stateOf(id) === "Z" ? "not_running" : "running";
    },
  };
}

/**
 * The state Linux gives a process in `/proc/<id>/stat`, or undefined where
 * there is no such file, as on macOS, or it cannot be read; signal 0's answer
 * then stands.
 */
function stateOf(id: number): string | undefined {
  try {
    // Latin-1 reads every byte as one character, so a name that is not UTF-8 changes nothing after it.
    return stateIn(readFileSync(`/proc/${id}/stat`, "latin1"));
  } catch {
    return undefined;
  }
}

/**
 * The state in a line of `/proc/<id>/stat`: the field after the process's
 * name, which is in brackets and may hold spaces and brackets of its own, so
 * it ends at the last closing bracket.
 */
export function stateIn(stat: string): string | undefined {
  const end = stat.lastIndexOf(")");
  if (end === -1) return undefined;
  const state = /^ (\S)/.exec(stat.slice(end + 1))?.[1];
  return state;
}
