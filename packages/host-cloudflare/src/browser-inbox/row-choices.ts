import type { PersonalMail } from "@politburo/core";
import type { Choice, InboxPage, Scope } from "@politburo/web";
import type { Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";
export async function rowChoices(session: Session, page: InboxPage, scope: Scope): Promise<Map<PersonalMail, Choice>> {
  const choices = new Map<PersonalMail, Choice>();
  for (const mail of page.entries) {
    if (mail.state === "returned") continue;
    const via = page.answers.get(mail.workspace)?.admissionTopology;
    if (!via) throw new Error("Missing admission");
    const nonce = crypto.randomUUID();
    choices.set(mail, {
      command: [nonce, via, mail.topology].join(":"),
      csrf: await proof(session, [
        nonce,
        mail.workspace,
        mail.delivery,
        via,
        mail.topology,
        scope.segment ?? "combined",
      ]),
    });
  }
  return choices;
}
