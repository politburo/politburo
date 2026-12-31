import { type Check, check, delivery, hash, match, ok, refused, rows, until } from "./workspace.ts";

export const drainLimit: Check = async (team) => {
  const { owner, file, joinAs, listen } = team;
  await ok(owner("apply", file("ab")));
  const lead = await joinAs("t/lead");
  await joinAs("t/a");
  const b = await joinAs("t/b");
  const sender = listen(lead);
  const worker = listen(b);
  await team.pause(4000);
  await ok(lead("send", "--to", "t/a", "--kind", "direct", "--body", "unread"));
  const next = file("");
  const short = await refused(owner("plan", next, "--drain-within", "5m"));
  check(short.includes("15m"), "minimum drain");
  const limit = ["--drain-within", "15m"];
  const plan = await ok(owner("plan", next, ...limit));
  check(/15 ?m|limit|within/i.test(plan), "limit in plan");
  const args = ["apply", next, "--base-version", "1", "--plan-hash", hash(plan)];
  check(/refused/i.test(await refused(owner(...args))), "hash binds limit");
  check((await ok(owner(...args, ...limit))).includes("version 2"), "apply drain");
  const start = Date.now();
  await until(
    team,
    80_000,
    () => /^draining.*by 20[0-9-]+T[0-9:.]+Z, in 1[0-9]/m.test(worker.text),
    "deadline and remaining minutes",
  );
  await until(team, 1_125_000, () => /^returned: /m.test(sender.text), "silent holder's return");
  check(Date.now() - start >= 895_000, "early return");
  await until(team, 60_000, () => worker.code === 3, "listener stopped");
  const id = match(sender.text, /^returned: ([a-f0-9-]{36})/m);
  check(/limit|expired|time/i.test(await ok(lead("fetch-return", id))), "expiry reason");
  const positions = await ok(owner("positions", "--as-person"));
  for (const key of ["t/a", "t/b"])
    check(
      positions.split("\n").some((line) => line.includes(key) && line.includes("retired")),
      "both retired",
    );
};

export const stuck: Check = async (team) => {
  const { owner, file, joinAs, listen } = team;
  await ok(owner("apply", file("ab")));
  const a = await joinAs("t/a");
  const b = await joinAs("t/b");
  const active = listen(b);
  await team.pause(4000);
  for (const key of ["t/a", "t/b"])
    await ok(owner("send", "--as-person", "--to", key, "--kind", "inform", "--body", "waiting"));
  await until(team, 30_000, () => rows(active.text).length === 1, "listener got mail");
  await ok(b("read", delivery(active.text), "--ack"));
  const waiting = () => ok(owner("positions", "--as-person", "--waiting"));
  for (const minutes of [18, 16]) {
    await team.pause(minutes * 60_000);
    const list = await waiting();
    check(list.includes("t/a") && !list.includes("t/b"), "only the silent session waits");
  }
  await ok(a("listen", "--once"));
  const inbox = await ok(a("inbox", "--all"));
  await ok(a("read", delivery(inbox), "--ack"));
  check(!(await waiting()).includes("t/a"), "receipt clears waiting");
  check(active.code === undefined, "other listener stayed up");
};
