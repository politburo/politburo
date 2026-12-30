import { z } from "zod";
import { clearDue, DUE_RETRY, dueAt, markDueUnlessMarked, postponeDue, readDueOf } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { type PersonRole, storedPersonRoleWithAdmin } from "../role-bindings/role-bindings.ts";
import { LIMIT_DAY, type SendLimitReached } from "../send-limit/send-limit.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { notingRefusals, type TellPassedOver } from "../tell-lapse/tell-lapse.ts";
import type { SendLimitTelling, ToldAddressee, ToldRefusal } from "../tell-people/tell-people.ts";
import { addDuration, type Duration, type Instant, instant, storedInstant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A person is told when a position's send is refused at a limit on sending,
// once a day for each thing a limit counts (#381, step 2). The refusal keeps
// its first moment of the day in `send_limit_told`, written beside its stored
// outcome, and marks the sender's `limit_tell` due a gathering later; the alarm's run
// gathers every refusal of the sender not yet told and gives the host one
// telling for them all. The table holds no fact of the log, since a refusal
// appends no event, and no rebuild makes it again: a workspace restored
// without it tells each such refusal once more, at its next refusal.

/**
 * The most refusals a telling's line names: 20. The rest are counted, so a
 * sender refused for many recipients in a day gives a line a person reads at
 * a glance. The telling's `refusals` still lists every one.
 */
export const LIMIT_LINE_NAMED = 20;

/**
 * How long a refusal's mark waits before the telling: a minute, a retry's
 * time, so a sender refused at several recipients within it is told of them
 * in one telling, as a lapse waits for its gathering.
 */
export const LIMIT_TELL_GATHER: Duration = DUE_RETRY;

/** What one run of a `limit_tell` mark did: told the host of `refusals`, or found nothing to tell. */
export type LimitTellRun = { readonly kind: "told"; readonly refusals: number } | { readonly kind: "none" };

/** What a limit counts, as the table keys it: the sender's own limits are keyed by `positions` and an empty addressee. */
type Counted =
  | { readonly kind: "position"; readonly position: PositionId }
  | { readonly kind: "person_role"; readonly role: PersonRole }
  | { readonly kind: "positions" };

// Every limit and every kind of addressee, written over their unions, so a
// limit added to the refusal must be named here before the code compiles,
// and a refusal at it is kept, not refused by the row's parser.
const LIMIT_NAMES: { readonly [Limit in SendLimitReached["limit"]]: Limit } = {
  mail_not_taken: "mail_not_taken",
  pair_per_hour: "pair_per_hour",
  pair_per_day: "pair_per_day",
  sender_per_minute: "sender_per_minute",
  sender_per_hour: "sender_per_hour",
  sender_per_day: "sender_per_day",
};
const ADDRESSEE_KINDS: { readonly [Kind in Counted["kind"]]: Kind } = {
  position: "position",
  person_role: "person_role",
  positions: "positions",
};

const toldRow = z.strictObject({
  sender: storedPositionId,
  addressee_kind: z.enum(ADDRESSEE_KINDS),
  addressee: z.string(),
  refused_at: storedInstant,
  limit_name: z.enum(LIMIT_NAMES),
  bound: z.int().min(1),
  told: z.union([z.literal(0), z.literal(1)]),
});

type ToldRow = z.infer<typeof toldRow>;

function countedBy(refusal: SendLimitReached): Counted {
  switch (refusal.limit) {
    case "mail_not_taken":
    case "pair_per_hour":
    case "pair_per_day":
      return refusal.recipient.kind === "position"
        ? { kind: "position", position: refusal.recipient.position }
        : { kind: "person_role", role: storedPersonRoleWithAdmin.parse(refusal.recipient.role) };
    case "sender_per_minute":
    case "sender_per_hour":
    case "sender_per_day":
      return { kind: "positions" };
    default:
      return unreachable(refusal);
  }
}

function addresseeText(counted: Counted): string {
  switch (counted.kind) {
    case "position":
      return counted.position;
    case "person_role":
      return counted.role;
    case "positions":
      return "";
    default:
      return unreachable(counted);
  }
}

function countedOf(row: ToldRow): Counted {
  switch (row.addressee_kind) {
    case "position":
      return { kind: "position", position: storedPositionId.parse(row.addressee) };
    case "person_role":
      return { kind: "person_role", role: storedPersonRoleWithAdmin.parse(row.addressee) };
    case "positions":
      if (row.addressee !== "") throw new Error(`A sender's own limit is kept with an addressee: ${row.addressee}`);
      return { kind: "positions" };
    default:
      return unreachable(row.addressee_kind);
  }
}

/**
 * Keeps that `sender`'s send was refused at a limit, as its refusal is
 * stored, when it is the first refusal for what the limit counts in a day:
 * none was kept for it, or the one kept is {@link LIMIT_DAY} old or more. A
 * day is the 24 hours since the refusal last kept, not a day of the
 * calendar, so a refusal is kept at most once in 24 hours from the last kept
 * for each thing a limit counts, wherever the day's line falls. A telling
 * usually comes a minute after the refusal, or a little later, but the 24 hours run from the refusal
 * kept, not from the telling: an alarm run late can bring two tellings
 * closer, and a run cut off after the host took one can repeat it. A refusal kept marks the
 * sender's `limit_tell` due {@link LIMIT_TELL_GATHER} later, where none is marked; one under a day
 * after the last writes nothing.
 */
export async function keepLimitReached(
  tx: StorageTransaction,
  refused: { readonly sender: PositionId; readonly refusal: SendLimitReached; readonly now: Instant },
): Promise<void> {
  const { sender, refusal, now } = refused;
  const counted = countedBy(refusal);
  const addressee = addresseeText(counted);
  const [kept, ...rest] = await tx.query(
    "SELECT refused_at FROM send_limit_told WHERE sender = ? AND addressee_kind = ? AND addressee = ?",
    [sender, counted.kind, addressee],
  );
  if (rest.length > 0) throw new Error(`More than one refusal is kept for ${sender} at one addressee`);
  if (kept !== undefined) {
    const refusedAt = z.strictObject({ refused_at: storedInstant }).parse(kept).refused_at;
    if (now < addDuration(refusedAt, LIMIT_DAY)) return;
  }
  const row = toldRow.parse({
    sender,
    addressee_kind: counted.kind,
    addressee,
    refused_at: now,
    limit_name: refusal.limit,
    bound: refusal.bound,
    told: 0,
  });
  await tx.exec(
    `INSERT INTO send_limit_told (sender, addressee_kind, addressee, refused_at, limit_name, bound, told)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (sender, addressee_kind, addressee) DO UPDATE SET
  refused_at = excluded.refused_at, limit_name = excluded.limit_name, bound = excluded.bound, told = 0`,
    [row.sender, row.addressee_kind, row.addressee, row.refused_at, row.limit_name, row.bound, row.told],
  );
  await markDueUnlessMarked(tx, { kind: "limit_tell", position: sender, at: addDuration(now, LIMIT_TELL_GATHER) });
}

/** When `sender`'s `limit_tell` mark falls due, for the send to ask wake for it, or nothing when none is marked. */
export function limitTellDueAt(tx: StorageTransaction, sender: PositionId): Promise<Instant | undefined> {
  return dueAt(tx, { kind: "limit_tell", stream: sender });
}

type Gathered = {
  readonly topology: TopologyName;
  readonly telling: SendLimitTelling;
  readonly rows: readonly ToldRow[];
};

/**
 * Runs `sender`'s `limit_tell` mark, as the alarm finds it due. A read in a
 * transaction of its own gathers every refusal of the sender kept and not yet
 * told, with the sender's key and each position's it wrote to, as each
 * stands now; with none left, the mark goes in that read. A mark another run
 * moved a retry on is not due, and the run then does nothing. A refusal
 * whose recipient's stream does not read is left untold and given to
 * `passedOver`, and the rest are told. The host is given one telling for
 * them all, outside any transaction. Once it has taken it, each refusal it
 * named is kept as told, unless a later refusal has been kept in its place
 * since; the mark goes once none is left untold, and is otherwise moved a
 * retry on. When the host fails, every `limit_tell` mark due is moved a
 * retry on, so a channel that is down is called once a run, the others a
 * millisecond before the sender's own, so the next run tries another sender
 * first and one telling the channel refuses for its own text does not hold
 * back the rest: `runDue` moves the mark that threw a retry on whatever this
 * run set, and the marks are read earliest first, by stream id among equals.
 * Two such tellings can: every mark but the one just tried moves to the same
 * time, so the lower id of the two goes first again, the two take turns and a
 * third sender is not tried while both are refused. Its error is
 * thrown again, as {@link tellLapsed} does, so a channel that is down ends no
 * run. A run cut off after the host took the telling and before the
 * refusals were kept as told tells them again at the next call, which the
 * host's contract allows.
 */
export async function tellLimitsReached(
  host: Pick<Host, "storage" | "tellPeople">,
  call: {
    readonly position: PositionId;
    readonly context: CallContext;
    readonly passedOver: (mark: TellPassedOver) => void;
  },
): Promise<LimitTellRun> {
  const { position: sender, context, passedOver } = call;
  const now = context.now;
  const until = addDuration(now, DUE_RETRY);
  const gathered = await host.storage.transaction((tx) => gather(tx, { sender, now, until, passedOver }));
  if (gathered === undefined) return { kind: "none" };
  try {
    await host.tellPeople.tell(gathered.telling);
  } catch (error) {
    try {
      await host.storage.transaction(async (tx) => {
        // One after another: calls on one storage transaction are never made together.
        for (const due of await readDueOf(tx, "limit_tell")) {
          if (due.at <= now) await postponeDue(tx, { due, until: due.position === sender ? until : before(until) });
        }
      });
    } catch (moveError) {
      const said = moveError instanceof Error ? moveError.message : typeof moveError;
      throw new AggregateError(
        [error, moveError],
        `The host refused a telling, and moving its marks failed too: ${said}`,
        { cause: error },
      );
    }
    throw error;
  }
  await host.storage.transaction(async (tx) => {
    for (const row of gathered.rows) {
      await tx.exec(
        "UPDATE send_limit_told SET told = 1 WHERE sender = ? AND addressee_kind = ? AND addressee = ? AND refused_at = ?",
        [row.sender, row.addressee_kind, row.addressee, row.refused_at],
      );
    }
    await settleMark(tx, { sender, until });
  });
  return { kind: "told", refusals: gathered.rows.length };
}

// A millisecond before `at`, which is a retry after now and so later than
// now: the senders not tried go before the one whose telling was refused.
function before(at: Instant): Instant {
  const made = instant(at - 1);
  if (!made.ok) throw new Error("A retry after an instant is an instant");
  return made.value;
}

// The mark goes once the sender has no refusal left untold; one left, kept
// since the gathering or passed over in it, is told at a retry's time.
async function settleMark(
  tx: StorageTransaction,
  settle: { readonly sender: PositionId; readonly until: Instant },
): Promise<void> {
  const { sender, until } = settle;
  const [left] = await tx.query("SELECT 1 AS one FROM send_limit_told WHERE sender = ? AND told = 0 LIMIT 1", [sender]);
  if (left === undefined) await clearDue(tx, { kind: "limit_tell", stream: sender });
  else await postponeDue(tx, { due: { kind: "limit_tell", position: sender, at: until }, until });
}

async function gather(
  tx: StorageTransaction,
  run: {
    readonly sender: PositionId;
    readonly now: Instant;
    readonly until: Instant;
    readonly passedOver: (mark: TellPassedOver) => void;
  },
): Promise<Gathered | undefined> {
  const { sender, now, until, passedOver } = run;
  // A mark a refused telling moved a retry on is not due yet: the alarm's page was read before that move, and
  // telling here would call the channel once for each sender.
  const ownAt = await dueAt(tx, { kind: "limit_tell", stream: sender });
  if (ownAt === undefined || ownAt > now) return undefined;
  const rows = (
    await tx.query(
      `SELECT sender, addressee_kind, addressee, refused_at, limit_name, bound, told FROM send_limit_told
WHERE sender = ? AND told = 0 ORDER BY refused_at, addressee_kind, addressee`,
      [sender],
    )
  ).map((row) => toldRow.parse(row));
  if (rows.length === 0) {
    await clearDue(tx, { kind: "limit_tell", stream: sender });
    return undefined;
  }
  const from = await placed(tx, sender);
  const told: ToldRow[] = [];
  const refusals: ToldRefusal[] = [];
  // One after another: calls on one storage transaction are never made together.
  for (const row of rows) {
    const to = await readAddressee(tx, { counted: countedOf(row), passedOver });
    if (to === undefined) continue;
    told.push(row);
    refusals.push({ limit: row.limit_name, bound: row.bound, to, refusedAt: row.refused_at });
  }
  if (told.length === 0) {
    await settleMark(tx, { sender, until });
    return undefined;
  }
  const telling: SendLimitTelling = {
    kind: "send_limit",
    topology: from.topology,
    sender: { position: sender, key: from.key },
    refusals,
    text: limitTellingText({ topology: from.topology, key: from.key, refusals }),
  };
  return { topology: from.topology, telling, rows: told };
}

// A recipient whose stream does not read, as after a rollback to a server
// that cannot read a newer event, is given to `passedOver` and its refusal
// left untold. Storage refusing a statement is not the stream's fault and
// throws, as {@link tellLapsed} does, and so does a recipient with no stream,
// which no refusal kept can name.
async function readAddressee(
  tx: StorageTransaction,
  read: { readonly counted: Counted; readonly passedOver: (mark: TellPassedOver) => void },
): Promise<ToldAddressee | undefined> {
  const { counted, passedOver } = read;
  if (counted.kind !== "position") return toldAddressee(tx, counted);
  const refused = { met: false };
  let state: Position["state"];
  try {
    ({ state } = (await load(notingRefusals(tx, refused), Position, counted.position)).model);
  } catch (error) {
    if (refused.met) throw error;
    passedOver({ position: counted.position, error });
    return undefined;
  }
  if (state.status === "absent") throw new Error(`A refusal kept names a position with no stream: ${counted.position}`);
  return { kind: "position", position: counted.position, key: state.key };
}

async function placed(tx: StorageTransaction, position: PositionId) {
  const { state } = (await load(tx, Position, position)).model;
  // A refusal names only a position the send loaded, and a position is never forgotten.
  if (state.status === "absent") throw new Error(`A refusal kept names a position with no stream: ${position}`);
  return { topology: state.topology, key: state.key };
}

async function toldAddressee(tx: StorageTransaction, counted: Counted): Promise<ToldAddressee> {
  switch (counted.kind) {
    case "position":
      return { kind: "position", position: counted.position, key: (await placed(tx, counted.position)).key };
    case "person_role":
      return counted;
    case "positions":
      return counted;
    default:
      return unreachable(counted);
  }
}

/**
 * The telling's line for a person: the topology, the sender's key, and for
 * each limit what it counted and its bound, in the order the refusals were
 * kept, at most {@link LIMIT_LINE_NAMED} of them and the rest counted. It
 * names keys, person roles and counts, never a message, a person or a
 * credential.
 */
export function limitTellingText(told: {
  readonly topology: TopologyName;
  readonly key: string;
  readonly refusals: readonly ToldRefusal[];
}): string {
  const named = told.refusals.slice(0, LIMIT_LINE_NAMED).map(refusalText);
  const more = told.refusals.length - named.length;
  const rest = more > 0 ? `; and ${more} more` : "";
  return `In ${told.topology}, ${told.key} reached a limit on sending, and a send past it was refused: ${named.join("; ")}${rest}.`;
}

function refusalText(refusal: ToldRefusal): string {
  const to = addresseeName(refusal.to);
  switch (refusal.limit) {
    case "mail_not_taken":
      return `${refusal.bound} of its messages to ${to} not yet taken`;
    case "pair_per_hour":
      return `${refusal.bound} messages to ${to} in an hour`;
    case "pair_per_day":
      // A person role's day counts only what the position sent; a position's counts both ways.
      return `${refusal.bound} messages ${refusal.to.kind === "person_role" ? "to" : "with"} ${to} in a day`;
    case "sender_per_minute":
      return `${refusal.bound} deliveries to positions in a minute`;
    case "sender_per_hour":
      return `${refusal.bound} deliveries to positions in an hour`;
    case "sender_per_day":
      return `${refusal.bound} deliveries to positions in a day`;
    default:
      return unreachable(refusal.limit);
  }
}

function addresseeName(to: ToldAddressee): string {
  switch (to.kind) {
    case "position":
      return to.key;
    case "person_role":
      return `the ${to.role}s`;
    case "positions":
      return "positions";
    default:
      return unreachable(to);
  }
}
