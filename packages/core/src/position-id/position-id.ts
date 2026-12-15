import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// A position's id is made when a topology is applied, recorded in the
// topology's event, and is the id of the position's own stream. It sits in a
// folder of its own so the topology and the position can both use it without
// one importing the other.

/** A position's stable id. Its key in the topology file is a label; mailboxes, claims and history hang off this. */
export type PositionId = Id<"PositionId">;
export const positionId: IdConstructor<"PositionId"> = idConstructor("PositionId");
