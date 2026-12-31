import type { PositionId } from "../position-id/position-id.ts";
import type { ProviderCode } from "../providers/providers.ts";
import type { PersonRole } from "../role-bindings/role-bindings.ts";
import type { SendLimitReached } from "../send-limit/send-limit.ts";
import type { SessionLink } from "../session-link/session-link.ts";
import type { Instant } from "../time/time.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";

/**
 * One position a telling is about: a session holds it, its asks lapsed with
 * mail waiting (`PositionAskLapsed`), and it has not asked since. Every fact
 * is read at the telling's own moment, not taken from the event, so a
 * session heard from since the lapse is not said to be gone.
 */
export type ToldPosition = {
  readonly position: PositionId;
  readonly key: PositionKey;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** The generation of the binding whose asks lapsed. */
  readonly generation: number;
  /** When its session was last heard from, absent when it has not been in this generation. */
  readonly lastHeardAt?: Instant;
  /**
   * Whether its session was heard from within the presence window: true is a
   * session at work whose listener does not ask for its mail, false one gone,
   * or open and waiting for its person.
   */
  readonly present: boolean;
  /** When its listener last asked for mail, as the time kept says; absent when it never asked. */
  readonly askedAt?: Instant;
  /**
   * How many deliveries wait unread at the telling, and since when the oldest
   * has, absent when none waits: a lapse stands until its listener asks, so a
   * session that read its mail without asking is told of all the same.
   */
  readonly unread: number;
  readonly unreadSince?: Instant;
  /** The session's own web address, where it gave one. */
  readonly link?: SessionLink;
  /** What became of the wake asked for this lapse (#14, step 3); absent where none was asked, as with no providers. */
  readonly wake?: ToldWake;
};

/**
 * A wake asked for a lapse, as a telling names it: when it was asked, and
 * what the control plane has recorded since. A provider's acceptance says
 * only that it took the request, not that a session started.
 */
export type ToldWake = { readonly requestedAt: Instant } & (
  | { readonly kind: "waiting" }
  | { readonly kind: "accepted" }
  | { readonly kind: "not_applicable" }
  | { readonly kind: "rejected"; readonly code: ProviderCode }
  | { readonly kind: "expired" }
);

/**
 * What a person is told about one topology (#14, step 2, change 4): the
 * positions of the topology whose asks lapsed with mail waiting, gathered
 * over `TELL_GATHER`, and a line of text that says it in words. It
 * names positions and their sessions, never a person, a message's body, a
 * reference to work or a credential. The workspace is the host's to add: the
 * core does not know its own name.
 */
export type LapseTelling = {
  readonly kind: "lapse";
  readonly topology: TopologyName;
  /** At least one, in the order of their keys. */
  readonly positions: readonly ToldPosition[];
  /** What the telling says, for a person, in one line of plain text. */
  readonly text: string;
};

/**
 * What a limit counts, as a telling names it: a position the sender wrote to,
 * a person role, or every position, for the sender's own limits.
 */
export type ToldAddressee =
  | { readonly kind: "position"; readonly position: PositionId; readonly key: PositionKey }
  | { readonly kind: "person_role"; readonly role: PersonRole }
  | { readonly kind: "positions" };

/** One limit a sender reached, the first time in a day for what it counts. */
export type ToldRefusal = {
  readonly limit: SendLimitReached["limit"];
  /** The bound the refused send would have passed. */
  readonly bound: number;
  readonly to: ToldAddressee;
  /** When the first refusal of the day was made. */
  readonly refusedAt: Instant;
};

/**
 * What a person is told when a position's send is refused at a limit on
 * sending (#381, step 2): the first refusal for what each limit counts in a
 * day, gathered for one sender, and a line that names the sender, whom it
 * wrote to and the count. It names positions and person roles, never a
 * person, a message's body or a credential.
 */
export type SendLimitTelling = {
  readonly kind: "send_limit";
  readonly topology: TopologyName;
  readonly sender: { readonly position: PositionId; readonly key: PositionKey };
  /** At least one, in the order they were refused. */
  readonly refusals: readonly ToldRefusal[];
  /** What the telling says, for a person, in one line of plain text. */
  readonly text: string;
};

/** Everything a person is told, each with its line of text, which is all a host must pass on. */
export type Telling =
  | LapseTelling
  | SendLimitTelling
  | {
      readonly kind: "standing_join";
      readonly topology: TopologyName;
      readonly text: string;
    };

/**
 * How a host tells a person what needs them: that sessions stopped asking
 * for their mail, or that a position's send was refused at a limit, by a
 * webhook, a mail or anything its platform offers. `tell` resolves once
 * the host has taken the telling, and rejects when it could not, so the
 * telling is tried again a retry later. A telling is made once for each
 * lapse, or each first refusal in a day, but a run cut off after the host took it and before the core
 * recorded that is run again, so a host may be given the same telling
 * twice. It returns nothing to the core.
 *
 * A host with no way to tell anyone passes {@link silentTellPeople}.
 */
export interface TellPeople {
  tell(telling: Telling): Promise<void>;
}

/** The plain default: takes every telling and tells no one. */
export const silentTellPeople: TellPeople = {
  tell: () => Promise.resolve(),
};
