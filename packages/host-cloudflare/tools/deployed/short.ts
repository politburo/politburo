import {
  apply,
  type Check,
  type Command,
  check,
  delivery,
  hash,
  match,
  ok,
  refused,
  rows,
  until,
} from "./workspace.ts";

function sent(text: string): string {
  return match(text, /^([a-f0-9-]{36})$/m);
}
function position(text: string): string {
  return match(text, /^\s*([a-f0-9-]{36})\s+t\/a\b/m);
}
const inbox = async (who: Command) => rows(await ok(who("inbox", "--all")));
const direct = (lead: Command, body: string) => ok(lead("send", "--to", "t/a", "--kind", "direct", "--body", body));

export const key: Check = async ({ owner, file, joinAs }) => {
  const other = "  u:\n    x: { role: worker }\n";
  const both = file("a", other);
  await ok(owner("apply", both));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  const message = await lead("send", "--to", "t/a", "--kind", "direct", "--body", "by key");
  check(message.code === 0 && message.stdout === message.out, "sent quietly");
  check((await inbox(a)).length === 1, "session by key");
  await ok(owner("send", "--as-person", "--to", "t/a", "--kind", "inform", "--body", "from owner"));
  check((await inbox(a)).length === 2, "person by key");
  const denied = async (to: string) => (await refused(lead("send", "--to", to, "--body", "hi"))).replaceAll(to, "K");
  check((await denied("u/x")) === (await denied("t/nobody")), "indistinguishable keys");
  check(rows(await ok(a("inbox", "--all", "--position", "t/a"))).length === 2, "selected by key");
  await apply(owner, file("", other), 1, "--terminate", "t/a");
  await denied("t/a");
  await apply(owner, both, 2, "--fresh");
  sent(await direct(lead, "new holder"));
};

export const session: Check = async (team) => {
  const { owner, file, joinAs } = team;
  const id = position(await ok(owner("apply", file("a"))));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  const to = (generation: string, body: string) => lead("send", "--to", id, "--session", generation, "--body", body);
  check((await lead("send", "--to", "t/a", "--session", "1", "--body", "x")).code === 2, "session requires id");
  const taken = sent(await ok(to("1", "taken")));
  const unread = sent(await ok(to("1", "never read")));
  const done = sent(await ok(to("1", "finished")));
  const ordinary = sent(await ok(lead("send", "--to", id, "--body", "for whoever holds it")));
  const mail = await inbox(a);
  check(mail.length === 4, "four deliveries");
  const find = (message: string) => delivery(mail.find((line) => line.includes(message)));
  check(/^to:.*session/im.test(await ok(a("read", find(taken), "--ack"))), "session address");
  await ok(a("read", find(done), "--ack"));
  await ok(a("ack", find(done), "--done"));
  await refused(to("2", "early"));
  const next = await joinAs("t/a", 2);
  const returns = async () => (await inbox(lead)).filter((line) => line.includes("returned"));
  await until(team, 120_000, async () => (await returns()).length === 2, "two returns");
  for (const message of [taken, unread]) {
    const line = (await returns()).find((row) => row.includes(message));
    check(/^returned: .+/m.test(await ok(lead("fetch-return", delivery(line)))), "reason for unfinished mail");
  }
  const left = await inbox(next);
  check(left.length === 1 && left[0]?.includes(ordinary) === true, "ordinary mail survives");
  await refused(to("1", "late"));
  await ok(owner("send", "--as-person", "--to", id, "--session", "2", "--body", "from owner"));
  check((await inbox(next)).length === 2, "owner to replacement");
  check(rows(await ok(lead("sent"))).filter((line) => line.includes("returned:")).length === 2, "sent has two returns");
};

export const drainRead: Check = async ({ owner, file, joinAs }) => {
  await ok(owner("apply", file("a")));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  for (const body of ["one", "two", "three"]) await direct(lead, body);
  const mail = await inbox(a);
  const [one, two, three] = [delivery(mail[0]), delivery(mail[1]), delivery(mail[2])];
  const first = await a("read", one, "--ack");
  check(
    first.code === 0 &&
      first.out === first.stdout &&
      first.stdout.includes("one") &&
      first.stdout.includes("from: t/lead (position"),
    "quiet read by key",
  );
  check(/already/i.test(await refused(a("ack", one))), "receipt acknowledged");
  await apply(owner, file(""), 1);
  const second = await a("read", two, "--ack");
  check(second.code === 0 && second.stdout.includes("two") && second.out !== second.stdout, "warning during drain");
  await ok(a("read", three, "--ack"));
  check((await ok(a("ack", three))).includes("Acked receipt"), "explicit receipt");
  await ok(a("hand-over"));
  const back = (await inbox(lead)).filter((line) => line.includes("returned"));
  check(back.length === 1 && back[0]?.includes(two) === true, "only unacknowledged mail returned");
};

export const status: Check = async ({ owner, file, joinAs }) => {
  await ok(owner("apply", file("ab")));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  check((await ok(lead("sent"))).trim().length > 0, "empty list explained");
  for (const body of ["one", "two", "three", "four"]) await direct(lead, body);
  await ok(lead("send", "--to", "t/b", "--kind", "inform", "--body", "for b"));
  await ok(lead("send", "--to-owners", "--kind", "inform", "--body", "for owners"));
  const mail = await inbox(a);
  const [one, two, three] = [delivery(mail[0]), delivery(mail[1]), delivery(mail[2])];
  await ok(a("read", one));
  await ok(a("read", two, "--ack"));
  await ok(a("read", three, "--ack"));
  await ok(a("ack", three, "--done"));
  await apply(owner, file("a"), 1);
  const list = rows(await ok(lead("sent")));
  const line = (id: string) => list.find((row) => row.includes(id)) ?? "";
  check(list.length === 6, "six sent");
  check(/handed.over/.test(line(one)) && !/acked/i.test(line(one)), "read only");
  check(line(two).includes("receipt acked") && line(two).includes("t/a"), "receipt and key");
  check(line(three).includes("done with the message"), "done");
  check(line("t/b").includes("returned:"), "returned with reason");
  const pending = await ok(lead("sent", "--not-acked"));
  check(pending.includes(one) && !pending.includes(two) && !pending.includes(three), "pending filter");
  const absent = "11111111-1111-4111-8111-111111111111";
  const unknown = await a("sent", absent);
  const other = await a("sent", one);
  check(
    unknown.code > 0 &&
      other.code === unknown.code &&
      other.out.replaceAll(one, "X") === unknown.out.replaceAll(absent, "X"),
    "sent privacy",
  );
  const next = await joinAs("t/lead");
  check(rows(await ok(next("sent"))).length === 0, "replacement sees none");
  for (let i = 0; i < 21; i++) await ok(next("send", "--to", "t/a", "--kind", "inform", "--body", String(i)));
  const page = await next("sent");
  check(page.code === 0 && rows(page.stdout).length === 20 && page.out !== page.stdout, "page and more");
};

export const remove: Check = async (team) => {
  const { owner, file, joinAs, listen } = team;
  const original = position(await ok(owner("apply", file("abcde"))));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  const b = await joinAs("t/b");
  const sender = listen(lead);
  const draining = listen(a);
  const stopped = listen(b);
  await team.pause(5000);
  await direct(lead, "taken");
  await direct(lead, "unread");
  await ok(lead("send", "--to", "t/b", "--kind", "direct", "--body", "for b"));
  await ok(lead("send", "--to", "t/c", "--kind", "inform", "--body", "for c"));
  const first = delivery((await inbox(a))[0]);
  await ok(a("read", first));
  check((await ok(a("ack", first))).includes("Acked receipt"), "receipt");
  const few = file("e");
  const terminate = ["--terminate", "t/b"];
  const plan = await ok(owner("plan", few, ...terminate));
  check(
    plan.split("\n").some((line) => line.includes("t/b") && /terminat/i.test(line)),
    "termination in plan",
  );
  check(/refused/i.test(await refused(owner("plan", few, "--terminate", "t/e"))), "kept key");
  const args = ["apply", few, "--base-version", "1", ...terminate];
  check(/plan/i.test(await refused(owner(...args))), "hash required");
  check((await ok(owner(...args, "--plan-hash", hash(plan)))).includes("version 2"), "removal applied");
  const returns = () => sender.text.split("\n").filter((line) => line.startsWith("returned: "));
  await until(team, 8000, () => stopped.code === 3 && returns().length === 2, "terminated and two returns");
  check(
    (await b("send", "--to", "t/lead", "--kind", "inform", "--body", "still here")).code === 3,
    "terminated cannot send",
  );
  const positions = () => ok(owner("positions", "--as-person"));
  check(
    (await positions()).split("\n").some((line) => line.includes("t/a") && line.includes("draining")),
    "owner sees drain",
  );
  await until(team, 50_000, () => draining.text.includes("draining:"), "listener sees drain");
  await ok(a("send", "--to", "t/lead", "--kind", "inform", "--body", "progress"));
  await direct(lead, "finish");
  const back = file("ae");
  check(/refused/i.test(await refused(owner("apply", back, "--base-version", "2"))), "cannot restore while draining");
  await ok(a("hand-over"));
  await ok(a("hand-over"));
  await until(team, 6000, () => returns().length === 4, "four returns");
  check(!returns().some((line) => line.includes(first)), "taken message stayed");
  const id = match(returns()[2] ?? "", /^returned: ([a-f0-9-]{36})/);
  const reason = await ok(lead("fetch-return", id));
  check(/hand/i.test(reason) && /unread|finish/.test(reason) && !reason.includes("taken"), "hand-over reason and body");
  const restored = await ok(owner("apply", back, "--base-version", "2", "--fresh"));
  const fresh = position(restored);
  check(restored.includes("version 3") && fresh !== original, "fresh id");
  const next = await joinAs("t/a");
  check((await inbox(next)).length === 0, "empty inbox");
  check((await positions()).split("\n").filter((line) => line.includes("t/a ")).length === 1, "one position");
  await apply(owner, file(""), 3);
  await ok(owner("end-drain", "--position", fresh));
  check((await next("inbox")).code === 3, "owner stopped session");
};

export const limit: Check = async ({ owner, file, joinAs, pause }) => {
  await ok(owner("apply", file("ab")));
  const lead = await joinAs("t/lead");
  const a = await joinAs("t/a");
  await joinAs("t/b");
  // Leave a full clock minute for all the sends, including the exemptions.
  await pause(61_000 - (Date.now() % 60_000));
  const minute = Math.floor(Date.now() / 60_000);
  let accepted = 0;
  for (let at = 0; at < 34; at += 6) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(6, 34 - at) }, (_, i) =>
        lead("send", "--to", i % 2 === 0 ? "t/a" : "t/b", "--body", String(at + i)),
      ),
    );
    for (const answer of batch) {
      if (answer.code === 0) accepted++;
      else check(answer.code === 1 && /minute/i.test(answer.out), "minute refusal");
    }
  }
  check(accepted === 30, "thirty accepted");
  sent(await ok(lead("send", "--to-owners", "--body", "stopped")));
  sent(await ok(owner("send", "--as-person", "--to", "t/a", "--body", "from a person")));
  sent(await ok(a("send", "--to", "t/lead", "--kind", "inform", "--body", "another session")));
  check(Math.floor(Date.now() / 60_000) === minute, "all within one minute");
  await pause(62_000);
  sent(await direct(lead, "later"));
};

export const override: Check = async ({ owner, file, joinAs }) => {
  const topology = (limits: string, pair: string) =>
    file(
      "a",
      `    limits: { pair_per_hour: ${pair} }
  u:
    lead: { role: lead }
    x: { role: worker }
limits: { ${limits} }
`,
    );
  const globalLimit = "pair_per_hour: 5";
  await ok(owner("apply", topology(globalLimit, "3")));
  const t = await joinAs("t/lead");
  const u = await joinAs("u/lead");
  const sends = async (who: Command, to: string, count: number) => {
    let successes = 0;
    for (let i = 0; i < count; i++) {
      const answer = await who("send", "--to", to, "--body", String(i));
      if (answer.code === 0) successes++;
      else check(answer.code === 1 && /hour/i.test(answer.out), "hourly refusal");
    }
    return successes;
  };
  check((await sends(t, "t/a", 6)) === 3, "team limit");
  check((await sends(u, "u/x", 7)) === 5, "inherited limit");
  const next = topology(globalLimit, "none");
  const plan = await ok(owner("plan", next));
  check(/pair_per_hour|limit/i.test(plan), "limit in plan");
  const result = await ok(owner("apply", next, "--base-version", "1", "--fresh", "--plan-hash", hash(plan)));
  check(result.includes("version 2") && !/drain/i.test(result), "no drains");
  check((await sends(t, "t/a", 4)) === 4, "team override lifted");
  check((await sends(u, "u/x", 2)) === 0, "other team still held");
  for (const bad of ["sender_per_minute: 99", "pair_per_hour: 0"]) {
    check(/refus|not|limit/i.test(await refused(owner("plan", topology(bad, "3")))), "invalid limit");
  }
};
