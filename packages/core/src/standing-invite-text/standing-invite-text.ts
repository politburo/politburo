import { ID_MAX_LENGTH } from "../id/id.ts";

/**
 * The mark every standing invite's text begins with, which the model writes
 * and this check finds in text a route would keep: one constant, so the two
 * cannot drift apart.
 */
export const STANDING_INVITE_MARK = "pbsi_";

// Match anywhere, even inside a longer word. Only the hex digits are
// case-insensitive. The id has the alphabet and bound of idConstructor.
const SHAPE = new RegExp(`${STANDING_INVITE_MARK}[A-Za-z0-9][A-Za-z0-9_-]{0,${ID_MAX_LENGTH - 1}}[.][0-9a-fA-F]{64}`);

/** The reply editor uses the same pattern before saving fields in the tab. */
export const standingInvitePattern: string = SHAPE.source;

/** A proxy may have substituted an invite anywhere in the text, even in an invalid link. */
export function holdsStandingInvite(text: string): boolean {
  return SHAPE.test(text);
}

// Never copy an arbitrary JSON key into the answer. Name the outer field
// even when the match is in a key or value deep in a topology document.
const FIELDS = new Set([
  "after",
  "baseVersion",
  "before",
  "body",
  "code",
  "collectWithin",
  "commandId",
  "covers",
  "delivery",
  "document",
  "drainLimit",
  "filter",
  "group",
  "harness",
  "invite",
  "kind",
  "lifetime",
  "message",
  "name",
  "outcome",
  "person",
  "planHash",
  "position",
  "raisesLimits",
  "reference",
  "replaces",
  "role",
  "session",
  "source",
  "subject",
  "team",
  "terminate",
  "through",
  "to",
  "topology",
  "uses",
  "wait",
  "workspaces",
]);

/** Check decoded JSON before parsing the operation's input or storing a command outcome. */
export function standingInviteField(operation: string, body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  for (const [key, value] of Object.entries(body)) {
    if (operation === "report_in" && key === "code" && typeof value === "string") continue;
    if (holdsStandingInvite(key) || containsInvite(value)) return FIELDS.has(key) ? key : "request";
  }
  return undefined;
}

// Deployment requests have a byte bound but no depth bound. Walk without
// recursing, including the keys of maps such as a topology's teams.
function containsInvite(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string" && holdsStandingInvite(next)) return true;
    if (typeof next !== "object" || next === null) continue;
    for (const [key, child] of Object.entries(next)) {
      if (holdsStandingInvite(key)) return true;
      pending.push(child);
    }
  }
  return false;
}
