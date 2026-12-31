import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkEvidence, checkSample } from "./evidence.ts";

it("refuses sign-in data before rendering without repeating it", () => {
  checkSample('<input type="hidden" name="token" value="">');
  for (const html of [
    '<input name="token" value="private">',
    '<input name="csrf" value="private">',
    '<a href="/sign-in?token=private">',
    "<p>gallery-proof</p>",
    "<p>private</p>",
  ])
    expect(() => checkSample(html)).toThrow("Unexpected sign-in data in fixture");
});

it("holds back an unsafe recording, a trace or an over-budget set", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["journey.webm", "frame.png"];
    const video = join(folder, "journey.webm");
    writeFileSync(join(folder, "frame.png"), "x");
    for (const bad of ["gallery-example", "browser-test-only", "/sign-in?token=private", "Set-Cookie: private"]) {
      writeFileSync(video, Buffer.concat([Buffer.from([0, 255]), Buffer.from(bad)]));
      expect(() => checkEvidence(folder, names)).toThrow("Unexpected sign-in data in recording");
    }
    writeFileSync(video, Buffer.alloc(2_000_000));
    expect(() => checkEvidence(folder, names)).toThrow("within 2 MB");
    writeFileSync(video, Buffer.alloc(1_999_999));
    checkEvidence(folder, names);
    writeFileSync(join(folder, "trace.zip"), "x");
    expect(() => checkEvidence(folder, names)).toThrow("Unexpected evidence files");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
