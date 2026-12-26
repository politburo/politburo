import type { PositionId } from "../position-id/position-id.ts";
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
};

/**
 * What a person is told about one topology (#14, step 2, change 4): the
 * positions of the topology whose asks lapsed with mail waiting, gathered
 * over `TELL_GATHER`, and a line of text that says it in words. It
 * names positions and their sessions, never a person, a message's body, a
 * reference to work or a credential. The workspace is the host's to add: the
 * core does not know its own name.
 */
export type Telling = {
  readonly topology: TopologyName;
  /** At least one, in the order of their keys. */
  readonly positions: readonly ToldPosition[];
  /** What the telling says, for a person, in one line of plain text. */
  readonly text: string;
};

/**
 * How a host tells a person that sessions stopped asking for their mail: by
 * a webhook, a mail or anything its platform offers. `tell` resolves once
 * the host has taken the telling, and rejects when it could not, so the
 * telling is tried again a retry later. A telling is made once for each
 * lapse, but a run cut off after the host took it and before the core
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
