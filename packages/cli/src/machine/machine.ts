import { readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isFileSystemError } from "../state/kept-heartbeat.ts";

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
      return zombie(id) ? "not_running" : "running";
    },
  };
}

/**
 * Whether Linux says the process has ended and is not yet reaped. Its state in
 * `/proc/<id>/stat` is its first thread's, which also reads `Z` when that
 * thread alone has ended and others still run, so a zombie is one whose task
 * folder holds that one thread. Where there is no such file, as on macOS, or
 * it cannot be read, it is no zombie, and signal 0's answer stands.
 */
function zombie(id: number): boolean {
  try {
    // Latin-1 reads every byte as one character, so a name that is not UTF-8 changes nothing after it.
    if (stateIn(readFileSync(`/proc/${id}/stat`, "latin1")) !== "Z") return false;
    return endedIn(readdirSync(`/proc/${id}/task`).length);
  } catch (error) {
    if (isFileSystemError(error)) return false;
    throw error;
  }
}

/**
 * Whether a process whose first thread reads `Z` has ended, from how many
 * threads its task folder holds: the zombie's one, and none if it was reaped
 * between the two reads, or that one and others still running.
 */
export function endedIn(threads: number): boolean {
  return threads <= 1;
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
