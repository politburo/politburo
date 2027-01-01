import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  appendEvents,
  appliedTopologyAnswer,
  commandId,
  type Host,
  instant,
  issuedEnrolmentCodeAnswer,
  noProviders,
  openWorkspace,
  readStream,
  reportedInAnswer,
  Secret,
  serveHttp,
  silentPageHints,
  silentTellPeople,
  unavailableRunner,
} from "@politburo/core";
import { describe, expect, it, vi } from "vitest";
import { ObjectWake, WAKE_AT_KEY } from "../object-wake/object-wake.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import { WorkspaceSecrets } from "../workspace-secrets/workspace-secrets.ts";

// The alarm tells a person of a lapse through the deployment's webhook: the
// object reads the address from its settings and the workspace from the name
// it was got by, which an object the platform runs an alarm for may not have.
// Each test sets the address on the instance and replaces `fetch` for the
// run, so nothing reaches a network. The workspace is staged through the
// core inside the object, since an object with no name takes no request
// through the Worker, and the lapse is appended, since one is recorded only
// after a quarter of an hour that a test cannot wait.

const ADDRESS = "https://chat.example/hooks/secret-path-0123456789abcdef";
const OWNER = "Owner test-owner-token-for-tests-only-0001";

type Stub = ReturnType<typeof env.WORKSPACE.getByName>;

/** Serves one request to the core inside the object, through the host parts the object gives a request. */
async function post(stub: Stub, operation: string, authorization: string | undefined, body: unknown): Promise<unknown> {
  return runInDurableObject(stub, async (instance, state) => {
    const named = workspaceId("alarm-tell-secrets");
    if (!named.ok) throw new Error("The secrets' workspace id does not parse");
    const now = instant(Date.now());
    if (!now.ok) throw new Error("The clock gave no instant");
    const host: Host = {
      storage: instance.storage,
      wake: new ObjectWake(state.storage),
      notify: instance.holds,
      pageHints: silentPageHints,
      tellPeople: silentTellPeople,
      identity: new OwnerIdentity({
        token: new Secret("test-owner-token-for-tests-only-0001"),
        personId: "test-owner-person-7f3",
      }),
      secrets: new WorkspaceSecrets({
        workspace: named.value,
        deploymentSecret: new Secret("test-deployment-secret-for-tests-only"),
      }),
      runner: unavailableRunner,
      providers: noProviders,
    };
    await openWorkspace(instance.storage, { at: now.value });
    const served = await serveHttp({
      request: new Request(`https://politburo.invalid/v1/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
        body: JSON.stringify(body),
      }),
      host,
      context: { now: now.value, newId: () => crypto.randomUUID() },
    });
    const { status } = served.response;
    const answer: unknown = await served.response.json();
    if (status !== 200 || typeof answer !== "object" || answer === null || !("result" in answer)) {
      throw new Error(`Expected a result, got ${status} ${JSON.stringify(answer)}`);
    }
    return answer.result;
  });
}

/**
 * A worker with a session bound, whose asks the log says lapsed, and a `tell`
 * mark for it already due, as the lapse would leave it.
 */
async function lapsed(stub: Stub): Promise<void> {
  const applied = appliedTopologyAnswer.parse(
    await post(stub, "apply_topology", OWNER, {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: { topology: "build", teams: { payments: { worker: { role: "worker" } } } },
    }),
  );
  const position = applied.positions[0]?.id;
  if (position === undefined) throw new Error("The apply made no position");
  const issued = issuedEnrolmentCodeAnswer.parse(
    await post(stub, "issue_enrolment_code", OWNER, { commandId: "issue", topology: "build", position }),
  );
  reportedInAnswer.parse(await post(stub, "report_in", undefined, { commandId: "report", code: issued.code }));
  await runInDurableObject(stub, async (instance) => {
    const id = commandId("lapse");
    const at = instant(Date.now() - 60_000);
    if (!id.ok || !at.ok) throw new Error("Expected a command id and an instant");
    await instance.storage.transaction(async (tx) => {
      const stream = { kind: "position", id: position };
      const appended = await appendEvents(tx, {
        stream,
        expectedVersion: (await readStream(tx, stream)).length,
        recordedAt: at.value,
        events: [
          {
            type: "PositionAskLapsed",
            v: 1,
            stream,
            assertedBy: { kind: "control_plane" },
            occurredAt: at.value,
            commandId: id.value,
            payload: {
              generation: 1,
              present: false,
              unread: 1,
              unreadSince: at.value - 1_800_000,
              unattendedSince: at.value - 900_000,
              gap: 960_000,
              tellAfter: 900_000,
            },
          },
        ],
      });
      if (!appended.ok) throw new Error(`The lapse did not append: ${appended.error.code}`);
      // Appended without the core's handler, it reaches no projector: the alarm's open rebuilds the list.
      await tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", []);
      await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('tell', ?, 1)", [position]);
    });
  });
}

/** Runs the alarm with the webhook's address set and `fetch` answering 200, and gives what was posted. */
async function alarmWithWebhook(stub: Stub): Promise<readonly (readonly [unknown, unknown])[]> {
  return runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, "env", { value: { ...env, TELL_WEBHOOK_URL: ADDRESS } });
    const posted = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 200 }));
    try {
      await state.storage.put(WAKE_AT_KEY, 1);
      await instance.alarm();
      return posted.mock.calls.map(([input, init]) => [input, init?.body] as const);
    } finally {
      posted.mockRestore();
    }
  });
}

async function tellMarks(stub: Stub): Promise<readonly unknown[]> {
  return runInDurableObject(stub, (instance) =>
    instance.storage.transaction((tx) => tx.query("SELECT stream_id FROM due WHERE kind = 'tell'", [])),
  );
}

function textOf(body: unknown): string {
  const parsed: unknown = JSON.parse(String(body));
  if (typeof parsed !== "object" || parsed === null || !("text" in parsed) || typeof parsed.text !== "string") {
    throw new Error(`The webhook was posted no text: ${String(body)}`);
  }
  return parsed.text;
}

describe("the workspace object's alarm, with a webhook set", () => {
  it("posts the telling to the webhook, naming the workspace the object was got by", async () => {
    const stub = env.WORKSPACE.getByName("alarm-tell");
    await lapsed(stub);

    const posted = await alarmWithWebhook(stub);

    expect(posted).toHaveLength(1);
    expect(posted[0]?.[0]).toBe(ADDRESS);
    expect(textOf(posted[0]?.[1])).toMatch(
      /^📬 \*1 position has mail nobody is reading\*\n.*\n`alarm-tell \/ build`$/u,
    );
    expect(await tellMarks(stub)).toEqual([]);
  });

  it("posts the telling with no workspace where the object was got by no name, and runs on", async () => {
    const stub = env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
    await lapsed(stub);

    const posted = await alarmWithWebhook(stub);

    expect(posted).toHaveLength(1);
    expect(textOf(posted[0]?.[1])).toMatch(/^📬 \*1 position has mail nobody is reading\*\n.*\n`build`$/u);
    expect(await tellMarks(stub)).toEqual([]);
  });
});
