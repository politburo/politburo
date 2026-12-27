import { type PositionId, positionId, Secret } from "@politburo/core";
import { sampleTelling } from "@politburo/core/contract/tell-people";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAULT_POINTER } from "../host-answer/host-answer.ts";
import { WebhookTellPeople } from "../webhook-tell-people/webhook-tell-people.ts";
import { logPassedOver } from "./passed-over.ts";

const ADDRESS = "https://chat.example/hooks/secret-path-0123456789abcdef";

function position(): PositionId {
  const id = positionId("builders-1");
  if (!id.ok) throw new Error("A test position id does not parse");
  return id.value;
}

// What the webhook throws when it answers 503, made by the adapter itself so
// the test reads the error a deployed refusal gives.
async function refusedTelling(): Promise<unknown> {
  const webhook = new WebhookTellPeople({
    address: new Secret(ADDRESS),
    workspace: undefined,
    fetch: async () => new Response(null, { status: 503 }),
  });
  try {
    await webhook.tell(sampleTelling("build"));
  } catch (error) {
    return error;
  }
  throw new Error("The webhook took the telling");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a mark the alarm's run passed over", () => {
  it("logs a telling the webhook did not take as a line of its own, saying what is done with it", async () => {
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});

    logPassedOver({ kind: "tell", position: position(), error: await refusedTelling() });

    expect(lines.mock.calls).toEqual([
      [
        "Politburo: the webhook did not take a telling, at the alarm's work due of kind tell for builders-1: The webhook answered 503.",
        "The telling's marks are moved a minute on, and the alarm's next run tells again what is still to be told then; other work due still runs.",
        "If every telling fails like this, check the TELL_WEBHOOK_URL secret and the service behind it.",
      ],
    ]);
    expect(JSON.stringify(lines.mock.calls)).not.toContain("secret-path");
    expect(JSON.stringify(lines.mock.calls)).not.toContain(FAULT_POINTER);
  });

  it("logs a limit's telling the webhook did not take as the same line, naming its kind", async () => {
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});

    logPassedOver({ kind: "limit_tell", position: position(), error: await refusedTelling() });

    expect(lines.mock.calls).toEqual([
      [
        "Politburo: the webhook did not take a telling, at the alarm's work due of kind limit_tell for builders-1: The webhook answered 503.",
        "The telling's marks are moved a minute on, and the alarm's next run tells again what is still to be told then; other work due still runs.",
        "If every telling fails like this, check the TELL_WEBHOOK_URL secret and the service behind it.",
      ],
    ]);
    expect(JSON.stringify(lines.mock.calls)).not.toContain(FAULT_POINTER);
  });

  it("logs any other failure of a telling's mark as a fault", () => {
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});

    logPassedOver({ kind: "tell", position: position(), error: new Error("the stream did not read") });

    expect(lines.mock.calls).toHaveLength(1);
    expect(lines.mock.calls[0]?.[0]).toBe(
      "Politburo: a fault in the workspace object's alarm, work due of kind tell for builders-1",
    );
    expect(lines.mock.calls[0]?.[2]).toBe(FAULT_POINTER);
  });

  it("logs a webhook's refusal met by another kind of work as a fault", async () => {
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});

    logPassedOver({ kind: "drain", position: position(), error: await refusedTelling() });

    expect(lines.mock.calls).toHaveLength(1);
    expect(lines.mock.calls[0]?.[0]).toBe(
      "Politburo: a fault in the workspace object's alarm, work due of kind drain for builders-1",
    );
    expect(lines.mock.calls[0]?.[2]).toBe(FAULT_POINTER);
  });
});
