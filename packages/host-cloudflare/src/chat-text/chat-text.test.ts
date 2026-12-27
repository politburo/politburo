import {
  type Instant,
  instant,
  type LapseTelling,
  type PositionKey,
  parsePositionKey,
  positionId,
  providerCode,
  type SendLimitTelling,
  type SessionLink,
  sessionLink,
  type ToldPosition,
  type ToldRefusal,
  topologyName,
} from "@politburo/core";
import { sampleTelling } from "@politburo/core/contract/tell-people";
import { describe, expect, it } from "vitest";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import {
  CHAT_LINES_NAMED,
  CHAT_LINK_MAX_LENGTH,
  chatLink,
  chatText,
  escaped,
  named,
  timeInWords,
} from "./chat-text.ts";

// Each telling is pinned whole, as a chat channel would be posted it, for the
// workspace `acme` and the topology `build`.

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function parsed<T>(
  made: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown },
): T {
  if (!made.ok) throw new Error(`A test value does not parse: ${JSON.stringify(made.error)}`);
  return made.value;
}

const ACME: WorkspaceId = parsed(workspaceId("acme"));
const at = { workspace: ACME, now: NOW };

function ago(milliseconds: number): Instant {
  return parsed(instant(NOW - milliseconds));
}

function key(text: string): PositionKey {
  return parsed(parsePositionKey(text));
}

function link(text: string): SessionLink {
  return parsed(sessionLink(text));
}

// The sample's own position, in the team `payments`, under another name and with the facts a test gives.
function told(
  name: string,
  facts: Pick<ToldPosition, "unread" | "present"> &
    Partial<Pick<ToldPosition, "unreadSince" | "lastHeardAt" | "link" | "wake">>,
): ToldPosition {
  const [sample] = lapseOf().positions;
  if (sample === undefined) throw new Error("The sample telling holds no position");
  return {
    position: parsed(positionId(`id-${name}`)),
    key: key(`payments/${name}`),
    team: sample.team,
    role: sample.role,
    generation: 1,
    ...facts,
  };
}

function lapseOf(): LapseTelling {
  const sample = sampleTelling("build");
  if (sample.kind !== "lapse") throw new Error("The sample telling is not a lapse");
  return sample;
}

function lapse(positions: readonly ToldPosition[]): LapseTelling {
  return { ...lapseOf(), positions, text: "The core's own line." };
}

function refusal(limit: ToldRefusal["limit"], bound: number, to: ToldRefusal["to"]): ToldRefusal {
  return { limit, bound, to, refusedAt: ago(MINUTE) };
}

const TO_LEAD: ToldRefusal["to"] = {
  kind: "position",
  position: parsed(positionId("id-lead")),
  key: key("payments/lead"),
};
const TO_POSITIONS: ToldRefusal["to"] = { kind: "positions" };
const TO_OWNERS: ToldRefusal["to"] = { kind: "person_role", role: "owner" };

function limits(sender: string, refusals: readonly ToldRefusal[]): SendLimitTelling {
  return {
    kind: "send_limit",
    topology: parsed(topologyName("build")),
    sender: { position: parsed(positionId(`id-${sender}`)), key: key(`payments/${sender}`) },
    refusals,
    text: "The core's own line.",
  };
}

describe("the chat text of the minute's limit", () => {
  it("says the sender may be in a loop, and to stop its session if it goes on", () => {
    const text = chatText(limits("lead", [refusal("sender_per_minute", 30, TO_POSITIONS)]), at);

    expect(text).toBe(
      [
        "🛑 *payments/lead may be in a loop*",
        "It made 30 deliveries in a minute, and more are being refused.",
        "→ If it goes on, stop its session.",
        "`acme / build`",
      ].join("\n"),
    );
  });

  it("lists the other limits reached with it, one line each", () => {
    const text = chatText(
      limits("lead", [
        refusal("pair_per_hour", 120, TO_LEAD),
        refusal("sender_per_minute", 30, TO_POSITIONS),
        refusal("sender_per_day", 4_000, TO_POSITIONS),
      ]),
      at,
    );

    expect(text).toBe(
      [
        "🛑 *payments/lead may be in a loop*",
        "It made 30 deliveries in a minute, and more are being refused.",
        "• 120 messages to payments/lead in an hour",
        "• 4,000 deliveries to positions in a day",
        "→ If it goes on, stop its session.",
        "`acme / build`",
      ].join("\n"),
    );
  });
});

describe("the chat text of any other limit", () => {
  it("names the one limit reached, and leaves out raising it, which a topology cannot yet do", () => {
    const text = chatText(limits("worker", [refusal("pair_per_hour", 120, TO_LEAD)]), at);

    expect(text).toBe(
      [
        "⚠️ *payments/worker reached a limit on sending*",
        "• 120 messages to payments/lead in an hour",
        "`acme / build`",
      ].join("\n"),
    );
  });

  it("names each limit reached on a line of its own, in the order they were refused", () => {
    const text = chatText(
      limits("worker", [
        refusal("pair_per_hour", 120, TO_LEAD),
        refusal("mail_not_taken", 50, TO_LEAD),
        refusal("pair_per_day", 2_500, TO_LEAD),
        refusal("pair_per_day", 2_500, TO_OWNERS),
        refusal("sender_per_hour", 300, TO_POSITIONS),
      ]),
      at,
    );

    expect(text).toBe(
      [
        "⚠️ *payments/worker reached a limit on sending*",
        "• 120 messages to payments/lead in an hour",
        "• 50 of its messages to payments/lead not yet taken",
        "• 2,500 messages with payments/lead in a day",
        "• 2,500 messages to the owners in a day",
        "• 300 deliveries to positions in an hour",
        "`acme / build`",
      ].join("\n"),
    );
  });

  it("gives the topology alone where the host could not read the workspace's name", () => {
    const text = chatText(limits("worker", [refusal("pair_per_hour", 120, TO_LEAD)]), {
      workspace: undefined,
      now: NOW,
    });

    expect(text.split("\n").at(-1)).toBe("`build`");
  });
});

describe("the chat text of mail nobody is reading", () => {
  it("gives a line for each position, each with its session's link", () => {
    const text = chatText(
      lapse([
        told("worker", {
          unread: 3,
          unreadSince: ago(35 * MINUTE),
          present: false,
          lastHeardAt: ago(2 * HOUR),
          link: link("https://sessions.example/worker"),
        }),
        told("reviewer", {
          unread: 1,
          unreadSince: ago(20 * MINUTE),
          present: true,
          lastHeardAt: ago(MINUTE),
          link: link("https://sessions.example/reviewer"),
        }),
      ]),
      at,
    );

    expect(text).toBe(
      [
        "📬 *2 positions have mail nobody is reading*",
        "• *payments/worker*: 3 unread, the oldest for 35 min. Last heard from 2 h ago; it may be waiting for you: <https://sessions.example/worker|open it>",
        "• *payments/reviewer*: 1 unread, for 20 min. At work, but not asking for its mail: <https://sessions.example/reviewer|open it>",
        "`acme / build`",
      ].join("\n"),
    );
  });

  it('leaves out "open it" where the session gave no link', () => {
    const text = chatText(
      lapse([told("worker", { unread: 3, unreadSince: ago(35 * MINUTE), present: false, lastHeardAt: ago(2 * HOUR) })]),
      at,
    );

    expect(text).toBe(
      [
        "📬 *1 position has mail nobody is reading*",
        "• *payments/worker*: 3 unread, the oldest for 35 min. Last heard from 2 h ago; it may be waiting for you",
        "`acme / build`",
      ].join("\n"),
    );
  });

  it("says a session never heard from, and mail all read since, as they are", () => {
    const text = chatText(
      lapse([
        told("worker", { unread: 0, present: false }),
        told("reviewer", { unread: 2, present: false, link: link("https://sessions.example/reviewer") }),
      ]),
      at,
    );

    expect(text).toBe(
      [
        "📬 *2 positions have mail nobody is reading*",
        "• *payments/worker*: nothing unread now. Not heard from yet; it may be waiting for you",
        "• *payments/reviewer*: 2 unread. Not heard from yet; it may be waiting for you: <https://sessions.example/reviewer|open it>",
        "`acme / build`",
      ].join("\n"),
    );
  });
});

describe("the chat text of a wake asked for a lapse (#14, step 3)", () => {
  const asked = ago(3 * MINUTE);
  const lineOf = (wake: NonNullable<ToldPosition["wake"]>): string | undefined =>
    chatText(lapse([told("worker", { unread: 1, present: false, wake })]), at).split("\n")[1];

  it("says when it was asked and what was recorded since, after the session's line", () => {
    expect(lineOf({ requestedAt: asked, kind: "waiting" })).toBe(
      "• *payments/worker*: 1 unread. Not heard from yet; it may be waiting for you. A wake was asked for 3 min ago, with no answer yet",
    );
    expect(lineOf({ requestedAt: asked, kind: "accepted" })).toBe(
      "• *payments/worker*: 1 unread. Not heard from yet; it may be waiting for you. A wake was asked for 3 min ago, and its provider took the request",
    );
    expect(lineOf({ requestedAt: asked, kind: "expired" })).toBe(
      "• *payments/worker*: 1 unread. Not heard from yet; it may be waiting for you. A wake was asked for 3 min ago, and had no answer",
    );
  });

  it("gives a provider's refusal by its code, and one that did not apply in words", () => {
    const code = parsed(providerCode("quota_reached"));

    expect(lineOf({ requestedAt: asked, kind: "rejected", reason: code })).toContain(
      ". A wake was asked for 3 min ago, and its provider refused it: `quota_reached`",
    );
    expect(lineOf({ requestedAt: asked, kind: "rejected", reason: "not_applicable" })).toContain(
      ". A wake was asked for 3 min ago, and its provider said it does not apply",
    );
  });
});

describe("the chat text's bound on lines of a kind", () => {
  const positions = (count: number) =>
    Array.from({ length: count }, (_, index) => told(`worker-${index + 1}`, { unread: 1, present: true }));
  const refusals = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      refusal("pair_per_hour", 120, {
        kind: "position",
        position: parsed(positionId(`id-${index}`)),
        key: key(`team/p-${index + 1}`),
      }),
    );

  it("names ten positions, and counts the eleventh", () => {
    expect(CHAT_LINES_NAMED).toBe(10);
    const ten = chatText(lapse(positions(10)), at).split("\n");
    const eleven = chatText(lapse(positions(11)), at).split("\n");

    expect(ten).toHaveLength(12);
    expect(ten.filter((line) => line.startsWith("• "))).toHaveLength(10);
    expect(ten.some((line) => line.startsWith("and "))).toBe(false);
    expect(eleven).toHaveLength(13);
    expect(eleven.filter((line) => line.startsWith("• "))).toHaveLength(10);
    expect(eleven.at(-2)).toBe("and 1 more");
    expect(eleven.at(-3)).toContain("payments/worker-10");
  });

  it("names ten limits, and counts the rest", () => {
    const ten = chatText(limits("worker", refusals(10)), at).split("\n");
    const seventeen = chatText(limits("worker", refusals(17)), at).split("\n");

    expect(ten.filter((line) => line.startsWith("• "))).toHaveLength(10);
    expect(ten.some((line) => line.startsWith("and "))).toBe(false);
    expect(seventeen.filter((line) => line.startsWith("• "))).toHaveLength(10);
    expect(seventeen.at(-2)).toBe("and 7 more");
  });
});

describe("what a team chose, in the chat text", () => {
  it("escapes &, < and > in a value", () => {
    expect(escaped("a<b>&c&amp;")).toBe("a&lt;b&gt;&amp;c&amp;amp;");
  });

  it("escapes &, < and > in a session's link, which its own check lets pass", () => {
    const text = chatText(
      lapse([told("worker", { unread: 1, present: true, link: link("https://sessions.example/a?b=1&c=<@here>") })]),
      at,
    );

    expect(text.split("\n")[1]).toBe(
      "• *payments/worker*: 1 unread. At work, but not asking for its mail: <https://sessions.example/a?b=1&amp;c=&lt;@here&gt;|open it>",
    );
  });

  it("makes no link of a session's link holding |, which would end the address and begin the words", () => {
    const text = chatText(
      lapse([told("worker", { unread: 1, present: true, link: link("https://sessions.example/a|<!channel>") })]),
      at,
    );

    expect(text.split("\n")[1]).toBe("• *payments/worker*: 1 unread. At work, but not asking for its mail");
  });

  it("makes a link of one at the bound's length, and none of one past it", () => {
    expect(CHAT_LINK_MAX_LENGTH).toBe(300);
    const start = "https://sessions.example/";
    const atBound = `${start}${"a".repeat(CHAT_LINK_MAX_LENGTH - start.length)}`;
    const pastBound = `${atBound}a`;

    expect(chatLink(atBound, "open it")).toBe(`<${atBound}|open it>`);
    expect(chatLink(pastBound, "open it")).toBeUndefined();
  });

  it("cannot be named with a mark of chat text, since a name is an id", () => {
    for (const mark of ["*", "`", "~", "|", "<", ">", "&", " ", "\n"]) {
      expect(topologyName(`build${mark}x`).ok).toBe(false);
      expect(workspaceId(`acme${mark}x`).ok).toBe(false);
      expect(parsePositionKey(`payments/lead${mark}x`).ok).toBe(false);
    }
  });

  it("may hold _ after a -, where it could open italics", () => {
    expect(topologyName("build-_x_").ok).toBe(true);
    expect(workspaceId("acme-_x_").ok).toBe(true);
    expect(parsePositionKey("payments/lead-_x_").ok).toBe(true);
    expect(parsePositionKey("payments/a-_b_").ok).toBe(true);
  });

  it("writes a key that holds _ as code, where no mark formats, and any other as it is", () => {
    expect(named("payments/lead-_x_")).toBe("`payments/lead-_x_`");
    expect(named("payments/lead")).toBe("payments/lead");
  });

  it("cannot put italics in the sender's key, in a recipient's or in a lapsed position's", () => {
    const sent = chatText(
      {
        ...limits("lead-_x_", [
          refusal("pair_per_hour", 120, {
            kind: "position",
            position: parsed(positionId("id-ab")),
            key: key("payments/a-_b_"),
          }),
        ]),
      },
      at,
    );
    const lapsed = chatText(lapse([told("a-_b_", { unread: 1, present: true, unreadSince: ago(20 * MINUTE) })]), at);

    expect(sent.split("\n").slice(0, 2)).toEqual([
      "⚠️ *`payments/lead-_x_` reached a limit on sending*",
      "• 120 messages to `payments/a-_b_` in an hour",
    ]);
    expect(lapsed.split("\n")[1]).toMatch(/^• \*`payments\/a-_b_`\*: /);
  });

  it("writes a topology that holds _ in the last line's code", () => {
    const text = chatText(
      {
        ...limits("lead", [refusal("sender_per_minute", 30, TO_POSITIONS)]),
        topology: parsed(topologyName("build-_x_")),
      },
      at,
    );

    expect(text.split("\n").at(-1)).toBe("`acme / build-_x_`");
  });
});

describe("a time in the chat text's words", () => {
  it("rounds down to minutes, hours and days, at each bound and past it", () => {
    expect(timeInWords(-5 * MINUTE)).toBe("under a minute");
    expect(timeInWords(MINUTE - 1)).toBe("under a minute");
    expect(timeInWords(MINUTE)).toBe("1 min");
    expect(timeInWords(120 * MINUTE - 1)).toBe("119 min");
    expect(timeInWords(120 * MINUTE)).toBe("2 h");
    expect(timeInWords(48 * HOUR - 1)).toBe("47 h");
    expect(timeInWords(48 * HOUR)).toBe("2 days");
  });
});
