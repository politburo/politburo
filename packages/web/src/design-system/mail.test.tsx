import { expect, it } from "vitest";
import { type MailProps, Message, Preview } from "./mail.tsx";

it.each([
  [7, 8],
  [8, 1],
] as const)("wraps sender role index %i to palette colour %i", (index, colour) => {
  const mail: MailProps = {
    id: "sample",
    from: "app/dispatch → you",
    sender: "dispatch",
    where: "shop / orders",
    time: "",
    shortTime: "",
    status: "New",
    directive: false,
    closed: false,
    text: "Proof ready",
    currentSenderRole: { name: "dispatch", index },
  };
  for (const view of [<Preview mail={mail} />, <Message mail={mail} />]) {
    expect(String(view)).toContain(`data-role-colour="${colour}"`);
  }
});
