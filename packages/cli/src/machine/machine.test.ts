import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { endedIn, stateIn, thisMachine } from "./machine.ts";

describe("a process's state, read from /proc/<pid>/stat", () => {
  it("is the field after the name, which ends at the last closing bracket", () => {
    expect(stateIn("7141 (cat) R 7126 7141 7126 0 -1")).toBe("R");
    expect(stateIn("12 (node) Z 1 12 12 0 -1")).toBe("Z");
    // A name holds what its program chose: spaces, brackets, and a closing bracket followed by what reads as a state.
    expect(stateIn("12 (a b) S 1 12")).toBe("S");
    expect(stateIn("12 (x) Z (y) S 1 12")).toBe("S");
    expect(stateIn("12 ((()) Z 1 12")).toBe("Z");
  });

  it("is unknown when the text has no name or no state after it", () => {
    expect(stateIn("")).toBeUndefined();
    expect(stateIn("12 cat R 1")).toBeUndefined();
    expect(stateIn("12 (cat)")).toBeUndefined();
    expect(stateIn("12 (cat) ")).toBeUndefined();
  });
});

// A listener whose starter was killed is an orphan, and under a first process that never reaps it stays a zombie
// once it ends (#287): the hooks must read it as gone, not running.
describe.skipIf(!existsSync("/proc/self/stat"))("whether a process runs, on a machine with /proc", () => {
  it("reads a zombie as not running, and a live process as running", async () => {
    // The shell starts a child that ends on a byte from fd 3, and becomes a sleep, which never waits for the child it
    // inherits. The byte is written only once the shell is the sleep, so the shell can never reap the child, however
    // slowly it runs.
    const parent = spawn("/bin/sh", ["-c", "head -c1 <&3 >/dev/null & echo $!; exec sleep 10"], {
      stdio: ["ignore", "pipe", "ignore", "pipe"],
    });
    try {
      const { pid } = parent;
      if (pid === undefined) throw new Error("spawn gave no pid");
      // With a fourth stream the types no longer know standard output is a pipe.
      const output = parent.stdout;
      if (output === null) throw new Error("spawn gave no standard output");
      const child = await new Promise<number>((resolve, reject) => {
        output.once("data", (data: Buffer) => resolve(Number(data.toString().trim())));
        parent.once("error", reject);
      });
      await until(() => readFileSync(`/proc/${pid}/comm`, "latin1").trim() === "sleep");
      const release = parent.stdio[3];
      if (release === null || release === undefined || !("end" in release)) throw new Error("spawn gave no fd 3");
      release.end("x");
      await until(() => stateIn(readFileSync(`/proc/${child}/stat`, "latin1")) === "Z");

      expect(thisMachine().running(child)).toBe("not_running");
      expect(thisMachine().running(pid)).toBe("running");
    } finally {
      // Closing the test's end of fd 3 too ends the child, which a failed wait would leave reading it.
      parent.stdio[3]?.destroy();
      parent.kill("SIGKILL");
    }
  }, 10_000);
});

/** Waits until `ready` holds, for at most five seconds, within the test's own timeout of ten. */
async function until(ready: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() > end) throw new Error("Waited five seconds");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("a process whose first thread reads Z", () => {
  it("has ended when its task folder holds that one thread or none, and runs while others are there", () => {
    expect(endedIn(0)).toBe(true);
    expect(endedIn(1)).toBe(true);
    // A first thread that ended alone while others run reads Z too, and the process is alive.
    expect(endedIn(2)).toBe(false);
  });
});

describe("whether a process runs", () => {
  it("reads this process as running and an id no process holds as not running", () => {
    expect(thisMachine().running(process.pid)).toBe("running");
    // Above Linux's largest pid, 2^22.
    expect(thisMachine().running(4_194_305)).toBe("not_running");
  });
});
