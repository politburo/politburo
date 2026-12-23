import { hostname } from "node:os";

/**
 * The machine this CLI runs on, as the hooks need it to tell whether a
 * listener still runs (23 Dec 2026, #255): its name, this process's id, and
 * whether a process of a given id exists. A process that exists may be
 * another program that took a gone listener's id, so `running` says only that
 * an id is in use, never that the listener is.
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
        return "running";
      } catch (error) {
        // EPERM: it exists, and belongs to another user.
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return "not_running";
        return "running";
      }
    },
  };
}
