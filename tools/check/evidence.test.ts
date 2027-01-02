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
    '<div data-sample="Pb1."></div>',
    '<a href="https://github.com/politburo/politburo?private">Repository</a>',
  ])
    expect(() => checkSample(html)).toThrow("Unexpected sign-in data in fixture");
});

it("accepts a chance prefix in compressed data and refuses an invite-shaped match", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["frame.png", "journey.webm"];
    const video = join(folder, "journey.webm");
    writeFileSync(join(folder, "frame.png"), "safe");
    const prefix = "Pb1.";
    const alphabet = "aZ09_-".repeat(3);
    for (const suffix of ["", alphabet.slice(0, 15), `${alphabet.slice(0, 15)}+more`]) {
      writeFileSync(video, Buffer.from(`${prefix}${suffix}\xff`, "latin1"));
      checkEvidence(folder, names);
    }
    for (const suffix of [alphabet.slice(0, 16), alphabet.repeat(3)]) {
      writeFileSync(video, `before:${prefix}${suffix}:after`);
      expect(() => checkEvidence(folder, names)).toThrow(
        /^Unexpected sign-in data in recording: journey\.webm \(invite\)$/,
      );
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("reports only the expected filename and fixed recording pattern name", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    for (const [marker, label] of [
      ["gallery-example", "gallery fixture"],
      ["GALLERY-PROOF", "gallery fixture"],
      ["Browser-Test", "browser fixture"],
      ["/sign-in?token=private", "sign-in URL"],
      ["AUTHORIZATION: private", "authorization header"],
      ["Set-Cookie: private", "cookie header"],
      ["token=private", "token field"],
      ["CsRf=private", "CSRF field"],
    ] as const) {
      writeFileSync(join(folder, "frame.png"), Buffer.from(`\x00\xffbefore:${marker}:after`, "latin1"));
      expect(() => checkEvidence(folder, ["frame.png"])).toThrow(
        new Error(`Unexpected sign-in data in recording: frame.png (${label})`),
      );
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("holds back a trace or an over-budget set", () => {
  const folder = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const names = ["journey.webm", "frame.png"];
    const video = join(folder, "journey.webm");
    writeFileSync(join(folder, "frame.png"), "x");
    writeFileSync(video, Buffer.alloc(2_000_000));
    expect(() => checkEvidence(folder, names)).toThrow("within 2 MB");
    writeFileSync(video, Buffer.alloc(1_999_999));
    checkEvidence(folder, names);
    writeFileSync(join(folder, "trace.zip"), "x");
    expect(() => checkEvidence(folder, names)).toThrow(/^Unexpected evidence files$/);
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
    writeFileSync(frame, "Authorization: private");
    renameSync(frame, join(folder, "unexpected-private.png"));
    expect(() => checkEvidence(folder, names)).toThrow(/^Unexpected evidence files$/);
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
