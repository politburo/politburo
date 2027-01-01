import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  appendEvents,
  appliedTopologyAnswer,
  commandId,
  DUE_RETRY,
  handOver,
  type Instant,
  instant,
  issuedEnrolmentCodeAnswer,
  positionId,
  reportedInAnswer,
  type Storage,
  sentAnswer,
} from "@politburo/core";
import { describe, expect, it, vi } from "vitest";
import { ObjectWake, WAKE_AT_KEY } from "../object-wake/object-wake.ts";

// The object's alarm runs the core's `runDue` once the time it was asked for
// is due (#297). A drain staged over HTTP, whose hand-over is cut off once its
// command is stored, shows the alarm returning a real delivery; a mark for a
// position whose drain never ended is enough for the rest, since `runDue`
// passes over such a position and takes its mark away.

const ORIGIN = "https://politburo.invalid";

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function instantAt(milliseconds: number): Instant {
  const made = instant(milliseconds);
  if (!made.ok) throw new Error(`Expected an instant, got ${made.error.code}`);
  return made.value;
}

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const AS_OWNER = `Owner ${setting(env.OWNER_TOKEN, "OWNER_TOKEN")}`;

/**
 * Opens `workspace` by the owner's apply of a topology of its own, `opened`:
 * where the deployment has a directory, a workspace is there only once a
 * topology was applied in it (#420 part 3c).
 */
async function open(workspace: string): Promise<void> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/apply_topology`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: AS_OWNER },
      body: JSON.stringify({
        commandId: "open",
        topology: "opened",
        baseVersion: 0,
        document: { topology: "opened", teams: { core: { lead: { role: "lead" } } } },
      }),
    }),
  );
  if (response.status !== 200) throw new Error(`The apply that opens the workspace was answered ${response.status}`);
  await response.body?.cancel();
}

type Answer = { readonly status: number; readonly body: unknown };

/** Sends to an operation of `workspace` through the Worker, as JSON, with the whole `Authorization` header. */
async function post(
  workspace: string,
  operation: string,
  authorization: string | undefined,
  body: unknown,
): Promise<unknown> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
      body: JSON.stringify(body),
    }),
  );
  const answer: Answer = { status: response.status, body: await response.json() };
  const result = answer.body;
  if (answer.status !== 200 || typeof result !== "object" || result === null || !("result" in result)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(result)}`);
  }
  return result.result;
}

/**
 * Applies a lead and a worker, reports a session in to each, has the lead send
 * the worker a message, and applies version 2 without the worker, which
 * drains it, since its session is bound. Answers the worker's position and
 * the delivery its session never collected.
 */
async function drainingWithMail(workspace: string): Promise<{ readonly worker: string; readonly delivery: string }> {
  const teams = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };
  const applied = appliedTopologyAnswer.parse(
    await post(workspace, "apply_topology", AS_OWNER, {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: { topology: "build", teams },
    }),
  );
  const reportIn = async (key: string): Promise<{ readonly position: string; readonly token: string }> => {
    const position = applied.positions.find((each) => each.key === key)?.id;
    if (position === undefined) throw new Error(`No position ${key}`);
    const issued = issuedEnrolmentCodeAnswer.parse(
      await post(workspace, "issue_enrolment_code", AS_OWNER, {
        commandId: `issue-${key.replace("/", "-")}`,
        topology: "build",
        position,
      }),
    );
    return reportedInAnswer.parse(
      await post(workspace, "report_in", undefined, {
        commandId: `report-${key.replace("/", "-")}`,
        code: issued.code,
      }),
    );
  };
  const lead = await reportIn("payments/lead");
  const worker = await reportIn("payments/worker");
  const sent = sentAnswer.parse(
    await post(workspace, "send", `Bearer ${lead.token}`, {
      commandId: "send",
      topology: "build",
      to: { kind: "position", position: worker.position },
      kind: "direct",
      body: "Ship the release notes by noon.",
    }),
  );
  await post(workspace, "apply_topology", AS_OWNER, {
    commandId: "drain",
    topology: "build",
    baseVersion: 1,
    document: { topology: "build", teams: { payments: { lead: teams.payments.lead } } },
  });
  const delivery = sent.deliveries[0];
  if (delivery === undefined) throw new Error("The send made no delivery");
  return { worker: worker.position, delivery };
}

/**
 * Runs the worker's hand-over in the object, cut off at its second
 * transaction, the read of the mailbox once the command is stored: the
 * position retires with its mark left and its mail not returned.
 */
async function handOverCutOff(workspace: string, position: string): Promise<void> {
  await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
    let count = 0;
    const storage: Storage = {
      transaction: (work) => {
        const at = count;
        count += 1;
        return at === 1 ? Promise.reject(new Error("Cut off")) : instance.storage.transaction(work);
      },
    };
    const id = commandId("hand-over");
    const at = positionId(position);
    if (!id.ok || !at.ok) throw new Error("Expected a command id and a position id");
    await expect(
      handOver(
        { storage, notify: instance.holds, wake: new ObjectWake(state.storage) },
        {
          command: { commandId: id.value, position: at.value, generation: 1 },
          context: { now: instantAt(Date.now()), newId: () => crypto.randomUUID() },
        },
      ),
    ).rejects.toThrow("Cut off");
  });
}

async function stateOf(workspace: string, delivery: string): Promise<unknown> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance) =>
    instance.storage.transaction((tx) => tx.query("SELECT state FROM inbox WHERE delivery_id = ?", [delivery])),
  );
}

/** Marks returns due at `at`, sets wake's time waiting to `waiting` and the platform's alarm to now. */
async function markDue(workspace: string, marked: { readonly at: number; readonly waiting: number }): Promise<void> {
  await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
    await instance.storage.transaction((tx) =>
      tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('returns', 'marked', ?)", [marked.at]),
    );
    await state.storage.put(WAKE_AT_KEY, marked.waiting);
    await state.storage.setAlarm(Date.now());
  });
}

/**
 * The marks of returns and drains, which these tests are about. A send also
 * marks its recipient's unread mail to be judged (#14, step 2, change 3), a
 * mark these tests leave to the core’s own. The membership alarm has a separate suite.
 */
async function marks(workspace: string): Promise<readonly unknown[]> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance) =>
    instance.storage.transaction((tx) =>
      tx.query("SELECT kind, stream_id FROM due WHERE kind NOT IN ('unasked','membership')", []),
    ),
  );
}

describe("the workspace object's alarm", () => {
  it("runs what is due once the time waiting is spent", async () => {
    const workspace = "alarm-due";
    await open(workspace);
    await markDue(workspace, { at: 1, waiting: 1 });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([]);
  });

  it("returns the mail a hand-over cut off after its command left, once the mark's time comes", async () => {
    const workspace = "alarm-returns";
    const { worker, delivery } = await drainingWithMail(workspace);
    await handOverCutOff(workspace, worker);
    expect(await marks(workspace)).toEqual([{ kind: "returns", stream_id: worker }]);
    expect(await stateOf(workspace, delivery)).toEqual([{ state: "created" }]);
    // The mark falls due a minute after the hand-over; the test sets it, and the time waiting, back rather than wait.
    await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
      await instance.storage.transaction((tx) => tx.exec("UPDATE due SET due_at = 1", []));
      await state.storage.put(WAKE_AT_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([]);
    expect(await stateOf(workspace, delivery)).toEqual([{ state: "returned" }]);
  });

  it("runs nothing while the time waiting is still ahead", async () => {
    const workspace = "alarm-ahead";
    await open(workspace);
    await markDue(workspace, { at: 1, waiting: Date.now() + 60 * 60 * 1_000 });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([{ kind: "returns", stream_id: "marked" }]);
  });

  // A mark the reader refuses makes `runDue` throw before it asks wake for
  // anything, as a fault opening the workspace would; the retry's time that
  // spending left is what calls it again. A mark of a kind it does not know is
  // passed over since #360, so the mark refused is a known kind's whose
  // stream does not read as a position id.
  it("that throws once the time is spent leaves a retry's time waiting", async () => {
    const workspace = "alarm-throws";
    await open(workspace);
    await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
      await instance.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('returns', 'not an id', 1)", []),
      );
      await state.storage.put(WAKE_AT_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });
    const before = Date.now();

    await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace)).catch(() => true);

    const waiting = await runInDurableObject(env.WORKSPACE.getByName(workspace), (_instance, state) =>
      state.storage.get<number>(WAKE_AT_KEY),
    );
    expect(waiting).toBeGreaterThanOrEqual(before + DUE_RETRY);
  });

  it("logs a mark whose work throws, passes over it and runs the marks after it", async () => {
    const workspace = "alarm-passed-over";
    await open(workspace);
    // A position stream holding an event its model refuses, so the expiry its mark asks for throws on load;
    // a drain sorts before a return at the same time, so it is met first.
    await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance) => {
      const id = commandId("broken");
      if (!id.ok) throw new Error(`Expected a command id, got ${id.error.code}`);
      await instance.storage.transaction(async (tx) => {
        const appended = await appendEvents(tx, {
          stream: { kind: "position", id: "broken" },
          expectedVersion: 0,
          recordedAt: instantAt(1),
          events: [
            {
              type: "PositionCreated",
              v: 99,
              stream: { kind: "position", id: "broken" },
              assertedBy: { kind: "control_plane" },
              occurredAt: instantAt(1),
              commandId: id.value,
              payload: {},
            },
          ],
        });
        if (!appended.ok) throw new Error(`The broken event did not append: ${appended.error.code}`);
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('drain', 'broken', 1)", []);
      });
    });
    await markDue(workspace, { at: 1, waiting: 1 });
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

      expect(await marks(workspace)).toEqual([{ kind: "drain", stream_id: "broken" }]);
      expect(faults).toHaveBeenCalledTimes(1);
      expect(faults.mock.calls[0]?.[0]).toBe(
        "Politburo: a fault in the workspace object's alarm, work due of kind drain for broken",
      );
    } finally {
      faults.mockRestore();
    }
  });

  // A host part that fails a mark's work ends the run with an error that
  // names the mark and wraps the host's fault (#330); the platform's log
  // keeps no cause, so the line must carry the fault's own stack, which shows
  // the statement that failed.
  it("logs the host's fault under the error that names its mark, with the fault's own stack", async () => {
    const workspace = "alarm-host-fault";
    await open(workspace);
    await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance) =>
      instance.storage.transaction((tx) =>
        tx.exec(
          "CREATE TRIGGER refuse_clear BEFORE DELETE ON due WHEN OLD.kind='returns' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END",
          [],
        ),
      ),
    );
    await markDue(workspace, { at: 1, waiting: 1 });
    const faults = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).rejects.toThrow(
        "A host part failed the work due of kind returns for marked",
      );

      expect(faults).toHaveBeenCalledTimes(1);
      expect(faults.mock.calls[0]?.[0]).toBe("Politburo: a fault in the workspace object's alarm");
      const logged: unknown = JSON.parse(String(faults.mock.calls[0]?.[1]));
      expect(logged).toMatchObject({
        message: expect.stringContaining("A host part failed the work due of kind returns for marked"),
        cause: { message: expect.stringContaining("refused by the test"), stack: expect.stringContaining("clearDue") },
      });
    } finally {
      faults.mockRestore();
    }
  });

  // A reset just after the spend runs neither `runDue` nor a `catch`: staged
  // here by spending inside the object and doing nothing more, as the reset
  // leaves it, with the retry's time already past so its alarm runs now.
  it("cut off once the time is spent runs what is due when its retry fires", async () => {
    const workspace = "alarm-reset";
    await open(workspace);
    await markDue(workspace, { at: 1, waiting: 1 });
    await runInDurableObject(env.WORKSPACE.getByName(workspace), async (_instance, state) => {
      const spent = await new ObjectWake(state.storage).spend(instantAt(Date.now()), instantAt(2));
      expect(spent).toBe("spent");
    });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([]);
  });

  it("in a workspace never opened opens nothing", async () => {
    const stub = env.WORKSPACE.getByName("alarm-never-opened");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(WAKE_AT_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const tables = await runInDurableObject(
      stub,
      (_instance, state) =>
        [...state.storage.sql.exec("SELECT name FROM sqlite_schema WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")]
          .length,
    );
    expect(tables).toBe(0);
  });
});
