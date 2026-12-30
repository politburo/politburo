import { link, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isFileSystemError, withFileClaim } from "./kept-heartbeat.ts";
import { errorCode, keepFile, readKeptFile, readKeptJson, type SessionState, workspaceFolder } from "./state.ts";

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
//
// A session told the position, at its start or by the call that bound it, is
// kept in a short list; once the state is bound to another, each one on the
// list is told to stop, after every tool call that reaches the CLI. A marker
// kept for an hour after such a binding makes the tool-use line's shell test
// start the CLI on every call, since the bound session's heartbeats would
// otherwise hold it off for the session to be told.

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

/** The harness sessions told the position in this home, the latest last: kept for the position, whatever its generation. */
export type KeptBindingTold = Omit<Kept, "generation"> & { readonly told: readonly string[] };

/** That the state was bound while a session told the position before may still act as it, and when, in milliseconds since the epoch. */
export type KeptBindingMoved = { readonly format: typeof KEPT_BINDING_FORMAT; readonly keptAt: number };

/** How many told sessions are kept; the earliest goes first. */
export const BINDING_TOLD_MAX: number = 16;

/**
 * How long the marker of a binding made over a told session is kept. A live
 * session makes a tool call at least each time its listener's monitor ends,
 * which is 30 minutes in Claude Code, so within the hour it reaches the CLI
 * and is told; after that it is told whenever a tool call falls outside the
 * bound session's heartbeat window.
 */
export const BINDING_MOVED_LIFETIME_MS: number = 60 * 60 * 1000;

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

const keptOfPosition = {
  format: z.literal(KEPT_BINDING_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
};
const kept = { ...keptOfPosition, generation: z.int().min(1) };

const bindingSchema: z.ZodType<KeptBinding> = z.strictObject({ ...kept, session: sessionId });
const claimSchema: z.ZodType<KeptBindingClaim> = z.strictObject({
  ...kept,
  claim: z.string().regex(/^[0-9a-f]{32}$/),
  keptAt: z.int().min(0),
});
const toldSchema: z.ZodType<KeptBindingTold> = z.strictObject({
  ...keptOfPosition,
  told: z.array(sessionId).max(BINDING_TOLD_MAX),
});
const movedSchema: z.ZodType<KeptBindingMoved> = z.strictObject({
  format: z.literal(KEPT_BINDING_FORMAT),
  keptAt: z.int().min(0),
});

type At = Pick<SessionState, "workspace" | "position">;
type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

/**
 * The binding's file beside the state, one per generation:
 * `<position>.binding-<generation>.json`. A position id holds no dot, so
 * `findState` passes over it. A hook that read an earlier generation and
 * writes late writes that generation's file, so it can never replace the
 * binding a later generation's hook wrote; within one generation a later
 * binding replaces an earlier, as a handover by the same invite does.
 */
export function bindingFile(
  home: string,
  session: Pick<SessionState, "workspace" | "position" | "generation">,
): string {
  return join(workspaceFolder(home, session.workspace), `${session.position}.binding-${session.generation}.json`);
}

/** The claim's file beside the state: `<position>.binding-claim.json`. */
export function bindingClaimFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.binding-claim.json`);
}

/** The told sessions' file beside the state: `<position>.binding-told.json`. */
export function bindingToldFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.binding-told.json`);
}

/**
 * The marker's file beside the state: `<position>.binding-moved.json`. The
 * tool-use line's shell test looks for it, so it lapses, and the next
 * tool-use hook takes it away.
 */
export function bindingMovedFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.binding-moved.json`);
}

/**
 * The harness session the state is bound to, or `undefined` when it is bound
 * to none: no file, one that does not read, or one kept for another session
 * of the position, such as one from another server's state of the same
 * generation. An earlier generation's binding is in a file of its own, which
 * this does not read. Unbound is what every
 * state was before bindings, so a bad file costs no more than that.
 */
export async function readBinding(home: string, session: Session): Promise<string | undefined> {
  const read = await readKeptJson(bindingFile(home, session), bindingSchema);
  return read !== undefined && sameSession(read, session) ? read.session : undefined;
}

/**
 * Where a session's binding stands, as `status` tells it: bound to a harness
 * session, whatever claim is kept beside it, since a binding records no time
 * to tell a claim it took and could not take away from a later one; not yet
 * bound, with a claim waiting for the tool-use
 * hook after the call that printed it; not bound, with a claim that lapsed,
 * which a hook takes away only at the next tool call; or bound to none, with
 * no claim kept for this session. A hook can run and still not bind, when
 * the claim was not in its call's own output, so none of these says whether
 * hooks run (22 Dec 2026, #227).
 */
export type BindingStanding = "bound" | "claimed" | "claim_lapsed" | "unbound";

/** Reads where the binding of this session of the position stands at `now`, as `BindingStanding` says. */
export async function bindingStanding(home: string, session: Session, now: number): Promise<BindingStanding> {
  if ((await readBinding(home, session)) !== undefined) return "bound";
  const claim = await readKeptJson(bindingClaimFile(home, session), claimSchema);
  if (claim === undefined || !sameSession(claim, session)) return "unbound";
  return lapsed(claim.keptAt, now, BINDING_CLAIM_LIFETIME_MS) ? "claim_lapsed" : "claimed";
}

/**
 * Whether a claim kept for this session of the position still waits for its
 * tool-use hook: one that has not lapsed, for the state's own generation.
 * `join --again` leaves such a claim alone, since a join or enrol that kept
 * it, or a run of its own whose output was cut, waits on it (#380).
 */
export async function claimWaits(home: string, session: Session, now: number): Promise<boolean> {
  const claim = await readKeptJson(bindingClaimFile(home, session), claimSchema);
  return claim !== undefined && sameSession(claim, session) && !lapsed(claim.keptAt, now, BINDING_CLAIM_LIFETIME_MS);
}

/**
 * Whether a harness session was told the position in this home, at its start
 * or by the call that bound it, in any generation: a session told an earlier
 * generation's position acts as whatever state the home holds now.
 */
export async function wasTold(home: string, session: Session, harnessSession: string): Promise<boolean> {
  return (await readTold(home, session)).includes(harnessSession);
}

/**
 * Keeps that a harness session was told the position, the latest last,
 * dropping the earliest past the bound. The list is read and written back
 * under a claim, so two hooks that start at once do not each write it with
 * only their own id: one that finds the claim held waits and tries again
 * until `limit` has gone by on its clock, tries once more, since its last try
 * may have broken a claim left behind, and then leaves the list as it was and
 * returns `TOLD_CLAIM_HELD`, for the hook to tell the session it was not kept,
 * unless the list already holds the session. A clock that jumps while it waits,
 * back or forward by `NOTE_TOLD_STEP_MAX_MS` or more, ends the wait with no
 * try more, since a jump can make a live holder's claim look stale. It never writes without the claim, which would
 * lose the holder's id, or another's, without a word. The wait is bounded by
 * the clock, not by a count of tries: a count ran out while a slow machine's
 * holder was still writing, and the write without the claim that followed
 * lost an id (#219). A claim left `NOTE_TOLD_CLAIM_STALE_MS` or more away from the
 * clock, by a hook that ended while holding it, is broken as the heartbeat's
 * is, judged at each try's own time, so a claim left just before the call
 * turns stale during it.
 */
export async function noteTold(given: {
  readonly home: string;
  readonly session: Session;
  readonly harnessSession: string;
  /** Waits between tries: `Io.sleep`. */
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** The clock that bounds the waits: `Io.now`. */
  readonly clock: () => number;
  /** How long the waits may last on that clock: the hook's own limit, `NOTE_TOLD_TOOL_USE_LIMIT_MS` or `NOTE_TOLD_SESSION_START_LIMIT_MS`. */
  readonly limit: number;
}): Promise<typeof TOLD_CLAIM_HELD | undefined> {
  const { home, session, harnessSession, sleep, clock, limit } = given;
  const keep = async (): Promise<void> => {
    const told = await readTold(home, session);
    if (told.at(-1) === harnessSession) return;
    const value: KeptBindingTold = {
      format: KEPT_BINDING_FORMAT,
      server: session.server,
      workspace: session.workspace,
      position: session.position,
      told: [...told.filter((each) => each !== harnessSession), harnessSession].slice(-BINDING_TOLD_MAX),
    };
    await write({
      workspace: session.workspace,
      home,
      file: bindingToldFile(home, session),
      schema: toldSchema,
      value,
    });
  };
  const claim = `${bindingToldFile(home, session)}.claim`;
  const tryKeeping = async (): Promise<boolean> =>
    (await withFileClaim({ claim, now: clock(), interval: NOTE_TOLD_CLAIM_STALE_MS, decide: keep, link })).kind ===
    "decided";
  // Kept by an earlier hook of the same session: it was told, and is said to be.
  const toldOrHeld = async (): Promise<typeof TOLD_CLAIM_HELD | undefined> =>
    (await readTold(home, session)).includes(harnessSession) ? undefined : TOLD_CLAIM_HELD;
  const started = clock();
  let last = started;
  for (;;) {
    if (await tryKeeping()) return undefined;
    const at = clock();
    // A clock that jumps, back by any amount or forward by a step no wait and try take, ends the wait with no try
    // more: read against the last reading, not the start, since a step back that leaves the clock past the start
    // lengthens the wait too, and a jump makes a live holder's claim look stale, so the try after it would write
    // while the holder still writes.
    if (at < last || at - last >= NOTE_TOLD_STEP_MAX_MS) return toldOrHeld();
    if (at - started >= limit) break;
    last = at;
    await sleep(NOTE_TOLD_WAIT_MS);
  }
  // Reached in ordinary steps, the last try may have broken a claim a hook left behind, which leaves the way clear
  // for one more.
  if (await tryKeeping()) return undefined;
  return toldOrHeld();
}

/** Why `noteTold` did not keep the session as told: another hook held the list's claim past the wait's limit. */
export const TOLD_CLAIM_HELD = "told_list_claim_held";

/** How long `noteTold` waits between tries for the claim. */
export const NOTE_TOLD_WAIT_MS = 20;
/**
 * The longest step of the hook's clock from one try to the next that `noteTold`
 * takes for ordinary time: one wait and one try take milliseconds, and a
 * loaded machine many times that, while a step of `NOTE_TOLD_CLAIM_STALE_MS`
 * makes a live claim look stale. A longer step, as a laptop waking from sleep
 * makes, ends the wait.
 */
export const NOTE_TOLD_STEP_MAX_MS = 2_000;
/**
 * How long, on the hook's clock, the tool-use hook waits for the told list's
 * claim before leaving the list as it was: half the shortest time it is given,
 * 10 seconds in this repository's settings, so the rest of the hook still runs
 * inside it.
 */
export const NOTE_TOLD_TOOL_USE_LIMIT_MS = 5_000;
/**
 * How long the session-start hook waits for it: half its shortest time, 30
 * seconds in this repository's settings and 120 in the hooks `init` writes,
 * and past `NOTE_TOLD_CLAIM_STALE_MS`, so a claim a hook left just before is
 * broken within the wait. A session left off the list at its start is not
 * kept again until its next start, so it waits as long as it can.
 */
export const NOTE_TOLD_SESSION_START_LIMIT_MS = 15_000;
/** How far from `now` a told list's claim is taken as one a hook left behind. */
export const NOTE_TOLD_CLAIM_STALE_MS = 10_000;

/**
 * How far past the hook's clock a claim or marker may have been kept and still
 * be taken as written while the hook ran, by a join or another hook whose
 * clock was read later. Further than this, it was kept before the clock went
 * back, and is taken away.
 */
export const KEPT_AHEAD_TOLERANCE_MS: number = 60_000;

/** Whether a record kept at `keptAt` has gone past `lifetime`, or was kept further ahead of `now` than a hook can run. */
function lapsed(keptAt: number, now: number, lifetime: number): boolean {
  return keptAt - now > KEPT_AHEAD_TOLERANCE_MS || now - keptAt > lifetime;
}

/**
 * Takes `file` away if, read again, it still holds what `gone` judged should
 * go: a join or a hook may have written a newer record since it was first
 * read, which is not this hook's to take. This narrows the window to the
 * moment between reading and removing, and is no lock.
 */
async function removeIfStill<T>(
  file: string,
  schema: z.ZodType<T>,
  gone: (read: T | undefined) => boolean,
): Promise<void> {
  if (gone(await readKeptJson(file, schema))) await rm(file, { force: true });
}

/** Takes the marker away once it has lapsed, or when it does not read or was kept in the future (the clock went back since). */
export async function tidyBindingMoved(home: string, at: At, now: number): Promise<void> {
  const gone = (read: KeptBindingMoved | undefined): boolean =>
    read === undefined || lapsed(read.keptAt, now, BINDING_MOVED_LIFETIME_MS);
  await removeIfStill(bindingMovedFile(home, at), movedSchema, gone);
}

/** Cleanup must preserve the evidence when it cannot read who was bound or told. */
export async function retirementSessions(home: string, session: Session): Promise<ReadonlySet<string> | string> {
  const boundFile = bindingFile(home, session);
  const bound = await readKeptFile(boundFile, bindingSchema);
  if (bound.kind === "unreadable") return boundFile;
  const toldFile = bindingToldFile(home, session);
  const told = await readKeptFile(toldFile, toldSchema);
  if (told.kind === "unreadable") return toldFile;
  const sessions = new Set<string>();
  if (bound.kind === "kept" && sameSession(bound.value, session)) sessions.add(bound.value.session);
  if (told.kind === "kept" && toldHere(told.value, session)) {
    for (const id of told.value.told) sessions.add(id);
  }
  return sessions;
}

function toldHere(read: KeptBindingTold, session: Session): boolean {
  return read.server === session.server && read.workspace === session.workspace && read.position === session.position;
}

/** The harness sessions already told this position, including earlier generations. */
async function readTold(home: string, session: Session): Promise<readonly string[]> {
  const read = await readKeptJson(bindingToldFile(home, session), toldSchema);
  return read !== undefined && toldHere(read, session) ? read.told : [];
}

/** Takes a claim away: for a command that kept one and then failed before printing it. A newer claim kept since is left. */
export async function dropBindingClaim(home: string, at: At, claim: string): Promise<void> {
  await removeIfStill(bindingClaimFile(home, at), claimSchema, (read) => read?.claim === claim);
}

/**
 * Keeps the claim again with the time now, only where the file still holds
 * this claim of this session, so a read that ran long after it was kept does
 * not leave a printed claim lapsed (#259). A claim another command kept since
 * is left as it is. The read and the write are apart, which narrows the
 * window to the moment between them and is no lock.
 */
export async function renewBindingClaim(given: {
  readonly home: string;
  readonly session: Session;
  readonly claim: string;
  readonly now: number;
}): Promise<void> {
  const { home, session, claim, now } = given;
  const read = await readKeptJson(bindingClaimFile(home, session), claimSchema);
  if (
    read?.claim !== claim ||
    read.server !== session.server ||
    read.workspace !== session.workspace ||
    read.generation !== session.generation
  )
    return;
  await keepBindingClaim({ home, session, claim, now });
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
  await write({
    workspace: session.workspace,
    home,
    file: bindingClaimFile(home, session),
    schema: claimSchema,
    value,
  });
  return claim;
}

/**
 * Binds the state to `harnessSession` when a claim kept for this session of
 * the position appears in `output`, the tool call's output as the hook was
 * given it, and then takes the claim away, so it binds once. Returns whether
 * it bound. A binding of this generation of the position is replaced, as a
 * handover by the same invite does, and so is one of this session bound to
 * another harness session; an earlier generation's binding is in a file of
 * its own, which a best-effort clean-up takes away once bound. When a
 * session told the position before is not the one bound, the marker is kept
 * first, so the tool-use line starts the CLI that tells it; the bound session
 * is then kept as told, and a failure to keep it is returned as `untold`.
 * A claim that does not read, is past its lifetime or was kept further in the
 * future than `KEPT_AHEAD_TOLERANCE_MS` (the clock went back since) is taken
 * away without binding, whatever the call gave; a claim is taken away only if
 * the file still holds it when read again. One kept for another session of
 * the position is left as it is: the hook read the state before a join that
 * is writing a newer one, and the join's own hook binds it.
 *
 * It throws when this call's claim matched and the marker or the binding
 * could not be written, which is this session's own failure to be bound; as
 * a `BindingBug` for a bug met while binding; and as itself for a bug met
 * taking a claim or an earlier generation's binding away, which the hook tells
 * to a person alone; such a bug ends the clean-up there, so a step after it
 * does not run. Once bound, the earlier generations' bindings are taken away
 * first and the claim second, each a step of its own. Taking a claim away
 * runs in every session's hook, so its failure is returned as `untidyClaim`,
 * with its code, for the hook to tell without stopping, and a failure to take
 * an earlier generation's binding away as `untidyBindings`.
 */
export async function bindIfClaimed(given: {
  readonly home: string;
  readonly session: Session;
  readonly call: { readonly harnessSession: string; readonly output: string } | undefined;
  readonly now: number;
  /** Waits between tries for the told list's claim: `Io.sleep`. */
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** The clock that bounds those waits: `Io.now`. */
  readonly clock: () => number;
}): Promise<BindOutcome> {
  const { home, session, call, now, sleep, clock } = given;
  const file = bindingClaimFile(home, session);
  const claim = await readKeptJson(file, claimSchema);
  const gone = (read: KeptBindingClaim | undefined): boolean =>
    read === undefined || lapsed(read.keptAt, now, BINDING_CLAIM_LIFETIME_MS);
  if (claim === undefined || gone(claim)) {
    return notClaimed(await tidyStep(() => removeIfStill(file, claimSchema, gone)));
  }
  if (!sameSession(claim, session)) return { kind: "not_claimed" };
  if (call === undefined || !call.output.includes(claim.claim)) return { kind: "not_claimed" };
  const { harnessSession } = call;
  let untold: string | undefined;
  try {
    untold = await bindClaimed({ home, session, harnessSession, now, sleep, clock });
  } catch (error) {
    // The file system's refusal is this session's failure to be bound; anything else is a bug while binding it.
    if (isFileSystemError(error)) throw error;
    throw new BindingBug(error);
  }
  // The claim is kept, so the same join or enrol run again keeps it as told.
  if (untold !== undefined) return { kind: "bound", untold };
  const taken = (read: KeptBindingClaim | undefined): boolean => read?.claim === claim.claim;
  // Two steps, so a failure in one still lets the other run, and each is told apart. The bindings go first
  // because a test can make that step fail (a folder where a binding was) and show the claim still goes,
  // which fails if the steps are merged; the claim's removal cannot be made to fail in a test without a seam.
  const untidyBindings = await tidyStep(() => removeEarlierBindings(home, session));
  const untidyClaim = await tidyStep(() => removeIfStill(file, claimSchema, taken));
  return {
    kind: "bound",
    ...(untidyClaim === undefined ? {} : { untidyClaim }),
    ...(untidyBindings === undefined ? {} : { untidyBindings }),
  };
}

/**
 * Whether a tool call's output holds the claim kept for this session of the
 * position, as `bindIfClaimed` would bind it: a claim that has not lapsed,
 * for the state's own generation. A hook in a home of several positions asks
 * this of each to find the one its call joined as.
 */
export async function claimedBy(given: {
  readonly home: string;
  readonly session: Session;
  readonly output: string;
  readonly now: number;
}): Promise<boolean> {
  const { home, session, output, now } = given;
  const claim = await readKeptJson(bindingClaimFile(home, session), claimSchema);
  if (claim === undefined || lapsed(claim.keptAt, now, BINDING_CLAIM_LIFETIME_MS)) return false;
  return sameSession(claim, session) && output.includes(claim.claim);
}

/** Takes away the bindings of the position's earlier generations, which no hook reads again. */
async function removeEarlierBindings(home: string, session: Session): Promise<void> {
  const folder = workspaceFolder(home, session.workspace);
  const prefix = `${session.position}.binding-`;
  for (const name of await readdir(folder)) {
    const generation =
      name.startsWith(prefix) && name.endsWith(".json") ? name.slice(prefix.length, -".json".length) : "";
    if (/^[1-9][0-9]*$/.test(generation) && Number(generation) < session.generation) {
      await rm(join(folder, name), { force: true });
    }
  }
}

/**
 * A bug met while binding a session whose own call held the claim. Its join
 * or enrol has just told the agent that it holds the position, so the hook
 * tells the agent, where a bug anywhere else is told only to a person.
 */
export class BindingBug extends Error {
  constructor(cause: unknown) {
    super("a bug while binding a session to its position", { cause });
    this.name = "BindingBug";
  }
}

async function bindClaimed(given: {
  readonly home: string;
  readonly session: Session;
  readonly harnessSession: string;
  readonly now: number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly clock: () => number;
}): Promise<string | undefined> {
  const { home, session, harnessSession, now, sleep, clock } = given;
  if ((await readTold(home, session)).some((each) => each !== harnessSession)) {
    const marker: KeptBindingMoved = { format: KEPT_BINDING_FORMAT, keptAt: now };
    await write({
      workspace: session.workspace,
      home,
      file: bindingMovedFile(home, session),
      schema: movedSchema,
      value: marker,
    });
  }
  const value: KeptBinding = { ...keptOf(session), session: harnessSession };
  await write({ workspace: session.workspace, home, file: bindingFile(home, session), schema: bindingSchema, value });
  // Kept as told last: kept first, a session whose binding then failed would be told to stop, as one bound away.
  // A session bound and not kept as told is never told a later binding moved the position away, so it is told.
  try {
    return await noteTold({ home, session, harnessSession, sleep, clock, limit: NOTE_TOLD_TOOL_USE_LIMIT_MS });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return errorCode(error);
  }
}

/**
 * What `bindIfClaimed` did; the code of the claim's removal, if it failed;
 * and, when it bound, the code of taking the earlier generations' bindings
 * away and of keeping the session as told, each if it failed.
 */
export type BindOutcome =
  | {
      readonly kind: "bound";
      readonly untidyClaim?: string;
      readonly untidyBindings?: string;
      readonly untold?: string;
    }
  | { readonly kind: "not_claimed"; readonly untidyClaim?: string };

/** A claim not this call's, with the code of its removal if that failed: never an earlier binding's, which only a bind takes away. */
function notClaimed(untidyClaim: string | undefined): BindOutcome {
  // Written out, not spread: the compiler refuses a key a spread would let through.
  if (untidyClaim === undefined) return { kind: "not_claimed" };
  return { kind: "not_claimed", untidyClaim };
}

/** Runs a clean-up: `undefined` when it worked, or the file system's code; anything else is a bug and throws. */
async function tidyStep(step: () => Promise<void>): Promise<string | undefined> {
  try {
    await step();
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return errorCode(error);
  }
  return undefined;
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

async function write<T>(given: {
  readonly workspace: string;
  readonly home: string;
  readonly file: string;
  readonly schema: z.ZodType<T>;
  readonly value: T;
}): Promise<void> {
  const { workspace, home, file, schema, value } = given;
  // The store never writes what it could not read back.
  if (!schema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({ home, workspace, file, text: `${JSON.stringify(value, null, 2)}\n` });
}
