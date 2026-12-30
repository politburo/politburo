// Issue #622 probe: which part of "the CLI started again for a proxy" hangs when standard input is a FIFO.
// Run with the Node under test: `node probe-622.mjs`. Each case writes a short body and waits 10 seconds at most.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "probe-622-"));
const BODY = "Blocked: needs a person.";

// The reader as the CLI reads: every chunk of process.stdin, through the stream.
const streamReader = join(folder, "stream-reader.mjs");
writeFileSync(
  streamReader,
  'import { buffer } from "node:stream/consumers";\n' +
    "const read = await buffer(process.stdin);\n" +
    "process.stdout.write(`read ${read.length} bytes\\n`);\n" +
    "process.exit(0);\n",
);
// The same, with a blocking read of fd 0, past libuv's stream.
const syncReader = join(folder, "sync-reader.mjs");
writeFileSync(
  syncReader,
  'import { readFileSync } from "node:fs";\n' +
    "const read = readFileSync(0);\n" +
    "process.stdout.write(`read ${read.length} bytes\\n`);\n" +
    "process.exit(0);\n",
);
// A starter as the CLI's relaunch is: it shares its streams with a second Node, with or without a channel.
function starter(name, reader, stdio) {
  const path = join(folder, name);
  writeFileSync(
    path,
    'import { spawn } from "node:child_process";\n' +
      `const child = spawn(process.execPath, [${JSON.stringify(reader)}], { stdio: ${JSON.stringify(stdio)}, env: { ...process.env, POLITBURO_RESTARTED: "1" } });\n` +
      'child.on("exit", (code, signal) => { process.exitCode = code ?? 1; });\n',
  );
  return path;
}
const withChannel = starter("starter-ipc.mjs", streamReader, ["inherit", "inherit", "inherit", "ipc"]);
const withoutChannel = starter("starter-plain.mjs", streamReader, ["inherit", "inherit", "inherit"]);
const withChannelSync = starter("starter-ipc-sync.mjs", syncReader, ["inherit", "inherit", "inherit", "ipc"]);

function run(name, script, input) {
  return new Promise((resolve) => {
    const began = Date.now();
    let child;
    let fifo;
    if (input === "fifo") {
      fifo = join(folder, `${name}.fifo`);
      execFileSync("mkfifo", [fifo]);
      child = spawn("/bin/sh", ["-c", 'input=$1; shift; exec "$@" < "$input"', "sh", fifo, process.execPath, script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    }
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(`${name}: HUNG after 10 s ${JSON.stringify(out.trim())}`);
    }, 10_000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve(`${name}: ended ${signal ?? code} in ${Date.now() - began} ms ${JSON.stringify(out.trim())}`);
    });
    if (input === "fifo") {
      // As the test does: open the writing end, which waits for the shell to open the reading end, then write and close.
      void (async () => {
        const writer = await open(fifo, "w");
        await new Promise((r) => setTimeout(r, 500));
        await writer.writeFile(BODY);
        await writer.close();
      })();
    } else {
      setTimeout(() => child.stdin.end(BODY), 500);
    }
  });
}

console.log(`Node ${process.version} on ${process.platform} ${process.arch}`);
for (const [name, script, input] of [
  ["1 fifo, read directly, stream", streamReader, "fifo"],
  ["2 fifo, read directly, readFileSync(0)", syncReader, "fifo"],
  ["3 fifo, started again with a channel, stream (as the CLI)", withChannel, "fifo"],
  ["4 fifo, started again without a channel, stream", withoutChannel, "fifo"],
  ["5 fifo, started again with a channel, readFileSync(0)", withChannelSync, "fifo"],
  ["6 pipe, started again with a channel, stream", withChannel, "pipe"],
]) {
  console.log(await run(name, script, input));
}
rmSync(folder, { recursive: true, force: true });
