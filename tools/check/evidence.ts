import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The complete text the sign-in samples may show. Changing the copy calls for
// checking the new words before they can enter a screenshot or a video.
const allowed = new Set([
  "Politburo",
  "Sign in to Politburo",
  "Continue",
  "Open a new link",
  "Retry",
  "Continue only if you opened this link yourself. This replaces the current sign-in and clears drafts.",
  "This link or session is no longer valid. Request another link from the CLI.",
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
  const text = html.split(/<[^>]*>/).map((part) => part.trim());
  if (
    text.some((part) => part && !allowed.has(part)) ||
    /<input\b(?![^>]* value="")|\bvalue\s*=(?!"")|\/sign-in[/?#]|pb1\.|gallery-(?:proof|example)|browser-test|https?:\/\//i.test(
      html,
    )
  )
    throw new Error("Unexpected sign-in data in fixture");
}

export function checkEvidence(folder: string, names: readonly string[]): void {
  const files = readdirSync(folder);
  if (files.length !== names.length || files.some((file) => !names.includes(file)))
    throw new Error("Unexpected evidence files");
  let total = 0;
  for (const file of files) {
    const path = join(folder, file);
    const stat = lstatSync(path);
    total += stat.size;
    if (!stat.isFile() || !stat.size || total > 2_000_000)
      throw new Error("Evidence must be regular files within 2 MB");
    const data = readFileSync(path).toString("latin1");
    if (
      /pb1\.|gallery-(?:proof|example)|browser-test|\/sign-in[/?#]|authorization:|set-cookie:|(?:token|csrf)=./i.test(
        data,
      )
    )
      throw new Error("Unexpected sign-in data in recording");
  }
}
