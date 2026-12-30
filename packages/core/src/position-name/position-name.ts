import type { CallContext } from "../handler/call-context.ts";
import type { IndexReader } from "../handler/handler.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { storedPositionName } from "../topology-document/topology-document.ts";
import type { PositionName } from "../topology-document/topology-names.ts";
import { animals, firstWords } from "./words.ts";

// Keep sparse workspaces on point reads. Even at half full only one draw
// in 256 needs the search if the ids sample the pairs independently.
const DRAW_LIMIT = 8;

// A host can supply a UUID or a prefixed counter. Mix every character so
// neither a fixed prefix nor a fixed suffix fixes one of the two words.
function pair(id: string): number {
  let value = 0;
  for (const character of id) value = (value * 31 + character.charCodeAt(0)) % (firstWords.length * animals.length);
  return value;
}

function word(words: readonly string[], index: number): string {
  const found = words[index];
  if (found === undefined) throw new Error(`No word at index ${index}`);
  return found;
}

/**
 * Read through the join's readIndex. An absent name means every current
 * pair is taken. Names from an older list count only if still in this one.
 */
export async function drawName(
  tx: IndexReader,
  context: Pick<CallContext, "newId">,
): Promise<PositionName | undefined> {
  let first = 0;
  let second = 0;
  for (let draw = 0; draw < DRAW_LIMIT; draw++) {
    const index = pair(context.newId());
    first = Math.floor(index / animals.length);
    second = index % animals.length;
    const name = storedPositionName.parse(`${word(firstWords, first)}-${word(animals, second)}`);
    const rows = await tx.query("SELECT 1 FROM position_names WHERE name = ?", [name]);
    if (rows.length === 0) return name;
  }

  // In SQLite's binary order '.' immediately follows '-'. The range covers
  // exactly this prefix, even when one first word starts with another.
  for (let i = 0; i < firstWords.length; i++) {
    const prefix = word(firstWords, (first + i) % firstWords.length);
    const rows = await tx.query("SELECT name FROM position_names WHERE name >= ? AND name < ?", [
      `${prefix}-`,
      `${prefix}.`,
    ]);
    const used = new Set(rows.map((row) => storedPositionName.parse(row.name)));
    for (let j = 0; j < animals.length; j++) {
      const animal = word(animals, (second + j) % animals.length);
      const name = storedPositionName.parse(`${prefix}-${animal}`);
      if (!used.has(name)) return name;
    }
    second = 0;
  }
  return undefined;
}

/** A successful join records the name from PositionCreated in its own transaction. Retirement never frees it. */
export function recordName(tx: StorageTransaction, name: PositionName): Promise<void> {
  return tx.exec("INSERT INTO position_names (name) VALUES (?)", [name]);
}
