import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The complete text the sign-in samples may show. Changing the copy calls for
// checking the new words before they can enter a screenshot or a video.
const allowed = new Set([
  "Politburo",
  "Sign in to Politburo",
  "Continue",
  "Open a new link",
  "One team of coding agents,",
  "across labs and accounts",
  "P",
  "F",
  "L",
  "Politburo is open source.",
  "A Claude lead on your laptop can send a task to a Codex worker in the cloud. Each position keeps its mail when sessions change.",
  "Sign in",
  "Sign in with a passkey",
  "This link can’t be used. Run the command again.",
  "Run this in your terminal to get a sign-in link.",
  "$",
  "politburo web",
  "The link works once, for five minutes.",
  "For access, ask the server owner.",
  "Example team",
  "Plum · Lead",
  "Claude · Laptop",
  "Fig · Worker",
  "Codex · Cloud",
  "Lime · Worker",
  "Claude · Cloud",
  "Plum → Fig",
  "Can you check the fix on a phone?",
  "A new session at Fig finds Plum&#39;s message waiting.",
  "Fig → Plum",
  "Yes. The menu fits now, even with large text.",
  "Why use Politburo?",
  "(github.com)",
  "Run your own",
  "Repository",
  "Retry",
  "Continue only if you opened this link yourself. This replaces the current sign-in and clears drafts.",
  "Your workspaces",
  "Signed in as viewer",
  "This list is incomplete.",
  "shop",
  "studio",
  "Unconfirmed",
  "These workspaces confirmed access earlier. Retry to check again.",
]);

// Check the source before rendering. Compressed images cannot be checked by searching
// their bytes alone. Never show the offending text or filename in an error.
export function checkSample(html: string): void {
  // Only the three fixed footer destinations are allowed in a recording.
  const checked = html
    .replaceAll('href="https://github.com/politburo/politburo"', "")
    .replaceAll('href="https://github.com/politburo/politburo#why-use-it"', "")
    .replaceAll('href="https://github.com/politburo/politburo/blob/main/docs/your-own.md"', "");
  const text = html.split(/<[^>]*>/).map((part) => part.trim());
  if (
    text.some((part) => part && !allowed.has(part)) ||
    /<input\b(?![^>]* value="")|\bvalue\s*=(?!"")|\/sign-in[/?#]|pb1\.|gallery-(?:proof|example)|browser-test|https?:\/\//i.test(
      checked,
    )
  )
    throw new Error("Unexpected sign-in data in fixture");
}

const recordingPatterns = [
  ["invite", /pb1\.[a-z0-9_-]{16}/i],
  ["gallery fixture", /gallery-(?:proof|example)/i],
  ["browser fixture", /browser-test/i],
  ["sign-in URL", /\/sign-in[/?#]/i],
  ["authorization header", /authorization:/i],
  ["cookie header", /set-cookie:/i],
  ["token field", /token=./i],
  ["CSRF field", /csrf=./i],
] as const;

export function checkEvidence(folder: string, names: readonly string[]): void {
  const files = readdirSync(folder);
  if (files.length !== names.length || files.some((file) => !names.includes(file)))
    throw new Error("Unexpected evidence files");
  let total = 0;
  // Only the fixed names supplied by the recording spec may appear in diagnostics.
  for (const file of names) {
    const path = join(folder, file);
    const stat = lstatSync(path);
    total += stat.size;
    if (!stat.isFile() || !stat.size || total > 2_000_000)
      throw new Error("Evidence must be regular files within 2 MB");
    const data = readFileSync(path).toString("latin1");
    for (const [label, pattern] of recordingPatterns) {
      if (pattern.test(data)) throw new Error(`Unexpected sign-in data in recording: ${file} (${label})`);
    }
  }
}

// Each reply still gets its own palette. Keep the full viewport, focus
// indicators and text size while leaving room for the complete recordings.
export function encodeReplyStill(image: Buffer, path: string, liveTheme?: "light" | "dark"): void {
  // Small indicators can disappear into the most common greys in a compact palette.
  // Reserve --present, --warning, --accent and --link from stylesheet.css for Live.
  const signals =
    liveTheme === "light" ? ["16a35f", "bd3208", "2257e7", "1f4fd6"] : ["3fd08a", "ff9d7e", "3565ea", "93b2ff"];
  // FFmpeg returns a 16x16 palette. Its second row is padding with only 12 generated colours.
  const palette = liveTheme
    ? [
        "palettegen=max_colors=12:reserve_transparent=0",
        ...signals.map((color, x) => `drawbox=x=${x}:y=1:w=1:h=1:color=0x${color}:t=fill`),
      ].join(",")
    : "palettegen=max_colors=128:reserve_transparent=0";
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-filter_complex",
      `split[a][b];[a]${palette}[p];[b][p]paletteuse=dither=none`,
      "-pix_fmt",
      "pal8",
      "-compression_level",
      "9",
      "-frames:v",
      "1",
      path,
    ],
    { input: image },
  );
}

export function encodeJourney(
  source: string,
  staging: string,
  name:
    | "live-wide"
    | "live-wide-dark"
    | "live-dark"
    | "live"
    | "tree"
    | "history"
    | "send"
    | "landing"
    | "journey"
    | "frame"
    | "sidebar"
    | "passkeys"
    | "entry"
    | "reply",
): void {
  const compact =
    name === "sidebar" || name === "tree" || name === "history" || name === "send" || name.startsWith("live");
  // Repeated still frames otherwise consume most of the evidence budget.
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    source,
    "-vf",
    compact ? "fps=4" : "fps=8",
    "-c:v",
    "libvpx-vp9",
    "-crf",
    compact ? "42" : name === "reply" ? "30" : "24",
    "-b:v",
    "0",
    "-speed",
    "4",
    "-threads",
    "2",
    join(staging, `${name}.webm`),
  ]);
  // Keep the existing sign-in GIF at phone resolution and four frames
  // per second. The separate landing preview has more full-page stills.
  // The reply holds each state for over two seconds. One preview frame
  // per second covers every state while the WebM keeps the transitions.
  const preview = compact
    ? "fps=1,scale=224:-2:flags=lanczos"
    : name === "journey"
      ? "fps=4"
      : `fps=${name === "reply" ? 1 : 2},scale=320:-2:flags=lanczos`;
  execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      `${name}.webm`,
      "-filter_complex",
      `${preview},split[a][b];[a]palettegen=max_colors=${compact ? 16 : 96}[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
      "-loop",
      "0",
      `${name}.gif`,
    ],
    { cwd: staging },
  );
}
