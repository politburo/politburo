import { deliveryId, instant, type PersonalCursor } from "@politburo/core";
import { inboxPath, type PageKeys, type Scope } from "@politburo/web";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";

const MAX_BYTES = 32000;
const encoder = new TextEncoder();
// Time-sorted keys from v1 cannot prove a prefix in log order.
const VERSION = 2;

type Context = { readonly session: Session; readonly scope: Scope; readonly page: string };
type Workspace = [
  name: string,
  scope: string,
  at: number | null,
  sequence: number | null,
  unread: number,
  truncated: boolean,
];
type Row = [workspace: number, delivery: string, at: number, sequence: number];

function stamp(context: Context, payload: string) {
  return proof(context.session, [
    "inbox-page-v1",
    inboxPath(context.scope),
    context.page,
    payload,
    ...(context.scope.segment ? [context.scope.segment] : []),
  ]);
}

/** Project only the keys. Query parameters and session identity bind the
 * signature but cannot add names, rows or text to the signed value. */
export async function sealPage(context: Context, input: PageKeys): Promise<string | undefined> {
  if (
    !Number.isSafeInteger(input.shown) ||
    input.shown < 0 ||
    input.shown > Math.min(50, input.rows.length) ||
    input.rows.length > input.shown + 50 ||
    !Number.isSafeInteger(input.revision) ||
    input.revision < 0
  )
    return undefined;
  const index = new Map<string, number>();
  const workspaces: Workspace[] = [];
  for (const [name, part] of input.workspaces) {
    if (!workspaceId(name).ok || (context.scope.workspace && name !== context.scope.workspace)) return undefined;
    const { start, unread, truncated } = part;
    if (!Number.isSafeInteger(unread) || unread < 0) return undefined;
    index.set(name, workspaces.length);
    workspaces.push([name, start?.scope ?? "", start?.at ?? null, start?.sequence ?? null, unread, truncated]);
  }
  const rows: Row[] = [];
  for (const row of input.rows) {
    const i = index.get(row.workspace);
    if (i === undefined) return undefined;
    const part = workspaces[i];
    if (!part || (part[1] && part[1] !== row.cursor.scope)) return undefined;
    part[1] = row.cursor.scope;
    rows.push([i, row.delivery, row.cursor.at, row.cursor.sequence]);
  }
  if (workspaces.some((part) => part[1] !== "" && !/^[a-f0-9]{64}$/.test(part[1]))) return undefined;
  // Only ASCII ids and hex digests reach btoa. Bound the actual wire size,
  // including the separator and the form proof's 64 hex characters.
  const payload = btoa(JSON.stringify([VERSION, input.revision, input.complete, input.shown, workspaces, rows]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  if (payload.length + 65 > MAX_BYTES) return undefined;
  return `${payload}.${(await stamp(context, payload)).reveal()}`;
}

function cursor(scope: string, at: number, sequence: number): PersonalCursor | undefined {
  const time = instant(at);
  return time.ok && Number.isSafeInteger(sequence) && sequence > 0 && /^[a-f0-9]{64}$/.test(scope)
    ? { scope, at: time.value, sequence }
    : undefined;
}

function decode(parsed: unknown): PageKeys | undefined {
  if (!Array.isArray(parsed) || parsed.length !== 6) return undefined;
  const [version, revision, complete, shown, parts, keys] = parsed;
  if (
    version !== VERSION ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof complete !== "boolean" ||
    !Array.isArray(parts) ||
    !Array.isArray(keys) ||
    keys.length > shown + 50 ||
    !Number.isSafeInteger(shown) ||
    shown < 0 ||
    shown > Math.min(50, keys.length)
  )
    return undefined;
  const workspaces = new Map<string, { start?: PersonalCursor; unread: number; truncated: boolean }>();
  for (const part of parts) {
    if (!Array.isArray(part) || part.length !== 6) return undefined;
    const [name, scope, at, sequence, unread, truncated] = part;
    if (
      typeof name !== "string" ||
      !workspaceId(name).ok ||
      workspaces.has(name) ||
      typeof scope !== "string" ||
      !Number.isSafeInteger(unread) ||
      unread < 0 ||
      typeof truncated !== "boolean"
    )
      return undefined;
    const start = cursor(scope, at, sequence);
    if (!start && (at !== null || sequence !== null)) return undefined;
    workspaces.set(name, { ...(start ? { start } : {}), unread, truncated });
  }
  const rows = [];
  for (const key of keys) {
    if (!Array.isArray(key) || key.length !== 4) return undefined;
    const [index, id, at, sequence] = key;
    if (!Number.isSafeInteger(index) || !parts[index] || typeof id !== "string") return undefined;
    const delivery = deliveryId(id);
    const [workspace, scope] = parts[index];
    const position = cursor(scope, at, sequence);
    if (!delivery.ok || !position) return undefined;
    rows.push({ workspace, delivery: delivery.value, cursor: position });
  }
  return { revision, complete, shown, workspaces, rows };
}

/** Call only with a freshly authenticated session. A valid value grants no access. */
export async function openPage(context: Context, value: string): Promise<PageKeys | undefined> {
  if (value.length > MAX_BYTES) return undefined;
  const parts = /^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(value);
  const payload = parts?.[1],
    given = parts?.[2];
  if (!payload || !given) return undefined;
  const expected = await stamp(context, payload);
  if (!crypto.subtle.timingSafeEqual(encoder.encode(expected.reveal()), encoder.encode(given))) return undefined;
  try {
    return decode(JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))));
  } catch {
    return undefined;
  }
}
