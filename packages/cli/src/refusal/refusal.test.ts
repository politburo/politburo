import { describe, expect, it } from "vitest";
import { commandNames } from "../run/run.ts";
import {
  ISSUE_CODE_SENTENCES,
  inCommandForm,
  PERSON_SENTENCES,
  REFUSAL_SENTENCES,
  REPORT_IN_AGAIN,
  REPORT_IN_SENTENCES,
  reportInAgainAs,
  WORKSPACE_SENTENCES,
} from "./refusal.ts";

const AGAIN =
  "run politburo join again with the invite this session joined with, or politburo enrol again with the code it enrolled with, whichever way it reported in";

it("names the option and the length limit for a refused person id", () => {
  expect(REFUSAL_SENTENCES.role_binding_person_invalid).toBe(
    "For --person, give an id with 1 to 256 characters of well-formed text.",
  );
});

it("points to the variable that supplied a refused session link", () => {
  const advice = REFUSAL_SENTENCES.standing_invite_in_text;
  expect(advice).toContain("POLITBURO_SESSION_LINK");
  expect(advice).not.toMatch(/unset/i);
  expect(advice).toContain("set it to none to send no address");
});

describe("the advice to report in again", () => {
  it("names the join with its invite and the enrol with its code, since a refusal cannot tell which the session ran", () => {
    expect(REPORT_IN_AGAIN).toBe(AGAIN);
    expect({
      caller_unidentified: REFUSAL_SENTENCES.caller_unidentified,
      session_token_invalid: REFUSAL_SENTENCES.session_token_invalid,
      message_sender_unknown: REFUSAL_SENTENCES.message_sender_unknown,
      mailbox_unknown: REFUSAL_SENTENCES.mailbox_unknown,
      position_list_session_unknown: REFUSAL_SENTENCES.position_list_session_unknown,
    }).toEqual({
      caller_unidentified: `The server did not know who is calling: to get a session token, a session must ${AGAIN}; a person checks the token given in POLITBURO_OWNER_TOKEN or on standard input, and that a person token goes to a server of a version that takes them, since an older one takes only the owner token. A person whose person token is still refused asks the server's owner whether it still holds.`,
      session_token_invalid: `The server did not take the session token: check POLITBURO_URL and the workspace are the ones the session reported in at, or ${AGAIN}.`,
      message_sender_unknown: `The server does not know this session's position in its topology: ${AGAIN}, or ask an owner of the topology.`,
      mailbox_unknown: `The server does not know this session's mailbox in its topology: ${AGAIN}, or ask an owner of the topology.`,
      position_list_session_unknown: `The server does not know this session's position in the topology its state names: ${AGAIN}, or ask an owner of the topology.`,
    });
  });

  it("is the only way a sentence tells a session to enrol again, so none leaves out a session that joined", () => {
    const sentences = [...Object.values(REFUSAL_SENTENCES), ...Object.values(PERSON_SENTENCES)];
    const left = sentences.map((sentence) => sentence.replaceAll(REPORT_IN_AGAIN, ""));

    expect(sentences.filter((sentence) => sentence.includes(REPORT_IN_AGAIN))).toHaveLength(5);
    expect(left.filter((sentence) => /\benrol(s|ling)? again\b/i.test(sentence))).toEqual([]);
  });
});

describe("the commands a sentence names, in the form the CLI was run (#373)", () => {
  const NPX = "npx -y @politburo/cli@1.2.3";
  const TABLES = {
    REFUSAL_SENTENCES,
    PERSON_SENTENCES,
    REPORT_IN_SENTENCES,
    ISSUE_CODE_SENTENCES,
    WORKSPACE_SENTENCES,
  };
  const every = Object.entries(TABLES).flatMap(([table, sentences]) =>
    Object.entries(sentences).map(([code, sentence]) => ({ at: `${table}.${code}`, sentence })),
  );

  it("names each command as politburo and a command the CLI has, and nothing else as politburo and a word", () => {
    const commands = new Set(commandNames());
    const named = every.flatMap(({ at, sentence }) =>
      [...sentence.matchAll(/\bpolitburo ([a-z][a-z-]*)/g)].map((match) => ({ at, command: match[1] })),
    );

    // Enough commands are named that a table read for none would fail.
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter(({ command }) => command === undefined || !commands.has(command))).toEqual([]);
  });

  it("names no command to run without politburo before it, so the CLI's form reaches every one", () => {
    const commands = [...commandNames()].sort((a, b) => b.length - a.length).join("|");
    // A command a sentence tells the reader to run follows one of these words and a space, or a backtick.
    const bare = new RegExp(`(?:\\b(?:run|with|by|then) |\`)(?:${commands})(?![a-z-])`, "g");
    const bareIn = (sentence: string): readonly string[] => [...sentence.matchAll(bare)].map((match) => match[0]);
    // The check sees each way a command is named, and passes over one named after politburo.
    expect(bareIn("Run `positions`, or run charter, then ack: `politburo inbox` lists it.")).toEqual([
      "`positions",
      "run charter",
      "then ack",
    ]);
    const found = every.flatMap(({ at, sentence }) => bareIn(sentence).map((named) => ({ at, named })));
    expect(found).toEqual([]);
  });

  it("leaves no bare politburo command in any sentence once given as the CLI was run through npx", () => {
    for (const { at, sentence } of every) {
      const given = inCommandForm(sentence, NPX);
      expect({ at, bare: /\bpolitburo [a-z]/.test(given) }).toEqual({ at, bare: false });
      expect(given.split(NPX).length - 1).toBe([...sentence.matchAll(/\bpolitburo [a-z]/g)].length);
    }
  });

  it("changes nothing as politburo, nor a package's name or the project's", () => {
    const sentence = "run politburo plan; see Politburo's README and @politburo/cli, then politburo: done.";

    expect(inCommandForm(sentence, "politburo")).toBe(sentence);
    expect(inCommandForm(sentence, NPX)).toBe(
      `run ${NPX} plan; see Politburo's README and @politburo/cli, then politburo: done.`,
    );
    // Only a bare word is a command: the end of a path, a folder in one or a form given already is left.
    expect(inCommandForm("run ./node_modules/.bin/politburo join", "./node_modules/.bin/politburo")).toBe(
      "run ./node_modules/.bin/politburo join",
    );
    expect(inCommandForm("kept in /home/u/politburo work/state.json", NPX)).toBe(
      "kept in /home/u/politburo work/state.json",
    );
    expect(inCommandForm("`politburo ack` or 'politburo read' (politburo send)", "pb")).toBe(
      "`pb ack` or 'pb read' (pb send)",
    );
    // A form holding a replacement pattern is given as it is.
    expect(inCommandForm("run politburo plan", "node '$&' main.ts")).toBe("run node '$&' main.ts plan");
    // A form whose path holds the word bare is left whole where the text holds it already.
    const spaced = "node '/srv/my politburo checkout/packages/cli/src/main.ts'";
    expect(inCommandForm(`run ${spaced} charter, or politburo join`, spaced)).toBe(
      `run ${spaced} charter, or ${spaced} join`,
    );
  });

  it("gives the advice to report in again with the form given", () => {
    expect(reportInAgainAs("politburo")).toBe(REPORT_IN_AGAIN);
    expect(reportInAgainAs(NPX)).toBe(inCommandForm(REPORT_IN_AGAIN, NPX));
  });
});

describe("the sentence for a send refused at a limit", () => {
  it("says the pair limits can refuse the message it tells the session to send them (#381, step 4)", () => {
    const sentence = REFUSAL_SENTENCES.send_limit_reached;
    expect(sentence).toContain(
      "Mail to people is outside only those limits on what it sends to every position: pair_per_hour and pair_per_day still count its sends to each role, and can refuse that message too.",
    );
    expect(sentence).toContain("the line above gives it as a time and how long until it");
  });
});

describe("the sentences for a closed workspace (#455)", () => {
  // Neither names a code or an invite: the closing takes nothing away, and a
  // drain whose limit passed while closed still ends at the opening, so
  // neither says a position or its mail is kept (the owners on PR #464).
  it.each([
    ["a session's call", REFUSAL_SENTENCES.workspace_closed],
    ["a report-in", REPORT_IN_SENTENCES.workspace_closed],
  ])("for %s names no code or invite and says the closing takes nothing away", (_, sentence) => {
    expect(sentence).toMatch(/the closing itself takes nothing away/i);
    expect(sentence).toContain("Do not run this again while it is closed.");
    expect(sentence).not.toMatch(/code|invite|kept/);
  });

  it("tells a session that a person says when to go on, and that join --again takes its position back", () => {
    expect(REFUSAL_SENTENCES.workspace_closed).toContain(
      "A person will say when it is open again: then run `politburo join --again`, with this session's `--position`",
    );
  });

  it("names no join --again for a report-in, which holds no position to take back", () => {
    expect(REPORT_IN_SENTENCES.workspace_closed).not.toContain("join --again");
  });
});

it.each([
  ["message_selection_invalid", "Choose one to 30 distinct positions and leave out your own session."],
  ["message_selection_stale", "Refresh the list of sessions and confirm your selection again."],
  ["message_too_many_recipients", "Choose fewer recipients. Waiting alone cannot make this send fit."],
] as const)("gives the same advice for %s to sessions and people", (code, advice) => {
  expect(REFUSAL_SENTENCES[code]).toBe(advice);
  expect(PERSON_SENTENCES[code]).toBe(advice);
});
