// The run in a process of its own, interrupted while a stand-in npm still
// writes into its folder, with the signals and the exit platform.ts uses, so
// a test sees what Node does at the end, which Vitest's process hides: there a
// pending wait keeps the process alive whatever the run's own timers do. Given
// a file to stand for the tarball, it prints the run's folder, sends itself
// SIGTERM once npm writes, or SIGINT twice, as a person pressing Ctrl-C again
// while the run cleans up, when given `twice`, and prints the run's record.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { tarballDigest } from "../../packed/packed-run.ts";
import { processInterrupts, runOnPlatform } from "../platform-run.ts";

const run = promisify(execFile);
const tarball = process.argv[2] ?? "";
const twice = process.argv[3] === "twice";
const unused = async (): Promise<never> => {
  throw new Error("this run ends at its install");
};
await runOnPlatform({
  tarball,
  digest: tarballDigest(tarball),
  published: async () => ["9.9.0"],
  deprecated: async () => false,
  install: async ({ folder, signal }) => {
    console.log(`folder ${dirname(folder)}`);
    // Run as the real install runs npm, whose promise settles at the abort while npm may still write. This one
    // writes for half a second after SIGTERM, rewriting fifty files so a failed run cannot fill the disk, and stops
    // after 20 s whatever happens. A millisecond between its rounds lets one try at the folder fail and the next
    // succeed, as a removal by the run itself may while the handler waits to try again: there a second SIGINT
    // found no listener when the run stopped listening before its handler had ended the process.
    const writing = run(
      process.execPath,
      [
        "-e",
        "const fs=require('fs');let i=0,end=Date.now()+20000;process.on('SIGTERM',()=>{end=Math.min(end,Date.now()+500)});const go=()=>{for(let j=0;j<50;j++)try{fs.writeFileSync(process.argv[1]+'/f'+(i++%50),'x')}catch{};Date.now()<end?setTimeout(go,1):process.exit(0)};go()",
        folder,
      ],
      signal === undefined ? {} : { signal },
    );
    while (!existsSync(join(folder, "f49"))) await new Promise((done) => setTimeout(done, 5));
    process.kill(process.pid, twice ? "SIGINT" : "SIGTERM");
    // Within the half second npm goes on writing, while the run waits to remove its folder.
    if (twice) setTimeout(() => process.kill(process.pid, "SIGINT"), 200);
    await writing;
  },
  platform: { workers: unused, remove: unused, accountName: unused },
  deploy: unused,
  suite: unused,
  told: unused,
  interrupts: processInterrupts,
  exit: (code) => process.exit(code),
  pause: (ms) => new Promise((done) => setTimeout(done, ms)),
  run: "1234-1",
  hidden: [],
  print: (line) => console.log(line),
});
