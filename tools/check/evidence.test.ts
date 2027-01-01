import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkEvidence, checkSample } from "./evidence.ts";

it("refuses sign-in data before rendering without repeating it", () => {
  checkSample('<input type="hidden" name="token" value="">');
  for (const html of [
    '<input name="token">',
    '<button value="synthetic">Continue</button>',
    '<input name="token" value="private">',
    '<input name="csrf" value="private">',
    '<a href="/sign-in?token=private">',
    "<p>gallery-proof</p>",
    "<p>private</p>",
    '<a href="https://github.com/politburo/politburo?private">Repository</a>',
  ])
    expect(() => checkSample(html)).toThrow("Unexpected sign-in data in fixture");
});

it("holds back an unsafe recording, a trace or an over-budget set", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["journey.webm", "frame.png"];
    const video = join(folder, "journey.webm");
    writeFileSync(join(folder, "frame.png"), "x");
    for (const bad of [
      "gallery-example",
      "browser-test-only",
      "/sign-in?token=private",
      "Set-Cookie: private",
      "Authorization: synthetic",
    ]) {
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

it("checks file names even when the number of files is right", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["frame.png"];
    const frame = join(folder, "frame.png");
    writeFileSync(frame, "synthetic");
    checkEvidence(folder, names);
    renameSync(frame, join(folder, "unexpected.png"));
    expect(() => checkEvidence(folder, names)).toThrow("Unexpected evidence files");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("rejects empty files and links to otherwise valid files", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["frame.png", "other.png"];
    const frame = join(folder, "frame.png");
    const other = join(folder, "other.png");
    writeFileSync(frame, "synthetic");
    writeFileSync(other, "");
    expect(() => checkEvidence(folder, names)).toThrow("regular files");
    rmSync(other);
    symlinkSync(frame, other, "file");
    expect(() => checkEvidence(folder, names)).toThrow("regular files");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
