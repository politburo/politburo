import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { keepFile, readKeptJson, type SessionState, workspaceFolder } from "./state.ts";

// Which harness session a position's state belongs to. A home's state is used
// by every session that shares the home, so without this a second session
// started in the same folder, or one cleared, reads the first one's state and
// acts as its position by accident. `join` and `enrol` keep a claim beside the
// state: a one-time text they also print. The tool-use hook that runs after
// the agent's own call of the command finds that text in the call's output,
// and binds the state to the session id the harness gave the hook. From then
// on the hooks act only for that session id. A state with no binding, as every
// state written before this file existed has, is every sharing session's, as
// it was. The claim is readable in the home, so a session acting in bad faith
// can bind itself; what this stops is a session acting as a position it never
// joined as without meaning to.

/** The version of the two files' shape. */
export const KEPT_BINDING_FORMAT: 1 = 1;

type Kept = {
  readonly format: typeof KEPT_BINDING_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly position: string;
  readonly generation: number;
};

/** The harness session a session's state belongs to. */
export type KeptBinding = Kept & { readonly session: string };

/** A claim waiting for the tool call that printed it: its one-time text, and when it was kept, in milliseconds since the epoch. */
export type KeptBindingClaim = Kept & { readonly claim: string; readonly keptAt: number };

/**
 * How long a claim waits for the tool call that printed it. The kit's
 * tool-use hook runs as soon as that call ends, so a claim still kept after
 * this was printed where no hook ran, such as by a person in a terminal. The
 * hook then takes it away: while a claim is kept, the tool-use line's shell
 * test starts the CLI on every tool call, to look for it.
 */
export const BINDING_CLAIM_LIFETIME_MS: number = 5 * 60 * 1000;

/** A harness's session id: what Claude Code gives, and no more than a hook should keep. */
const sessionId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/);

const kept = {
  format: z.literal(KEPT_BINDING_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
};

const bindingSchema: z.ZodType<KeptBinding> = z.strictObject({ ...kept, session: sessionId });
const claimSchema: z.ZodType<KeptBindingClaim> = z.strictObject({
  ...kept,
  claim: z.string().regex(/^[0-9a-f]{32}$/),
  keptAt: z.int().min(0),
});

type At = Pick<SessionState, "workspace" | "position">;
type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

/** The binding's file beside the state: `<position>.binding.json`. A position id holds no dot, so `findState` passes over it. */
export function bindingFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.binding.json`);
}

/** The claim's file beside the state: `<position>.binding-claim.json`. */
export function bindingClaimFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.binding-claim.json`);
}

/**
 * The harness session the state is bound to, or `undefined` when it is bound
 * to none: no file, one that does not read, or one kept for another session
 * of the position, such as an earlier generation's. Unbound is what every
 * state was before bindings, so a bad file costs no more than that.
 */
export async function readBinding(home: string, session: Session): Promise<string | undefined> {
  const read = await readKeptJson(bindingFile(home, session), bindingSchema);
  return read !== undefined && sameSession(read, session) ? read.session : undefined;
}

/** Whether a text reads as a harness's session id, which a binding keeps. */
export function isSessionId(text: unknown): text is string {
  return sessionId.safeParse(text).success;
}

/**
 * Keeps a claim for the state just written, in place of any earlier one, and
 * returns its text: `join` and `enrol` print it, so that it is in the output
 * of the agent's own tool call and in no other session's.
 */
export async function keepBindingClaim(given: {
  readonly home: string;
  readonly session: Session;
  readonly claim: string;
  readonly now: number;
}): Promise<string> {
  const { home, session, claim, now } = given;
  const value: KeptBindingClaim = { ...keptOf(session), claim, keptAt: now };
  await write({ home, file: bindingClaimFile(home, session), schema: claimSchema, value });
  return claim;
}

/**
 * Binds the state to `harnessSession` when a claim kept for this session of
 * the position appears in `output`, the tool call's output as the hook was
 * given it, and then takes the claim away, so it binds once. Returns whether
 * it bound. A binding of an earlier session of the position is replaced.
 * A claim past its lifetime, or one that does not read as this session's,
 * is taken away without binding, whatever the call gave.
 */
export async function bindIfClaimed(given: {
  readonly home: string;
  readonly session: Session;
  readonly call: { readonly harnessSession: string; readonly output: string } | undefined;
  readonly now: number;
}): Promise<"bound" | "not_claimed"> {
  const { home, session, call, now } = given;
  const file = bindingClaimFile(home, session);
  const claim = await readKeptJson(file, claimSchema);
  if (claim === undefined || !sameSession(claim, session) || now - claim.keptAt > BINDING_CLAIM_LIFETIME_MS) {
    await rm(file, { force: true });
    return "not_claimed";
  }
  if (call === undefined || !call.output.includes(claim.claim)) return "not_claimed";
  const { harnessSession } = call;
  const value: KeptBinding = { ...keptOf(session), session: harnessSession };
  await write({ home, file: bindingFile(home, session), schema: bindingSchema, value });
  await rm(file, { force: true });
  return "bound";
}

function keptOf(session: Session): Kept {
  return {
    format: KEPT_BINDING_FORMAT,
    server: session.server,
    workspace: session.workspace,
    position: session.position,
    generation: session.generation,
  };
}

function sameSession(read: Kept, session: Session): boolean {
  return (
    read.server === session.server &&
    read.workspace === session.workspace &&
    read.position === session.position &&
    read.generation === session.generation
  );
}

async function write<T extends Kept>(given: {
  readonly home: string;
  readonly file: string;
  readonly schema: z.ZodType<T>;
  readonly value: T;
}): Promise<void> {
  const { home, file, schema, value } = given;
  // The store never writes what it could not read back.
  if (!schema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({ home, workspace: value.workspace, file, text: `${JSON.stringify(value, null, 2)}\n` });
}
