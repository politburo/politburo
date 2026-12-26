import type { PassedOver } from "@politburo/core";
import { logFault } from "../host-answer/host-answer.ts";
import { WebhookRefused } from "../webhook-tell-people/webhook-tell-people.ts";

/**
 * Logs a mark of work due that the alarm's run passed over. A telling the
 * webhook did not take has a line of its own, since it is no fault of the
 * control plane and the pointer to "When every call fails" would send its
 * reader to the wrong place: it says what the core then does, which is to
 * move the telling's marks a retry on, a minute, so the alarm tells the
 * positions still to be told at its next run, holding back no other work
 * due. The line names the position whose mark the run was for and the
 * refusal's message, which holds the status or the kind of error, never the
 * address, a secret. Every other mark passed over is logged as a fault.
 */
export function logPassedOver(mark: PassedOver): void {
  if (mark.kind === "tell" && mark.error instanceof WebhookRefused) {
    console.error(
      `Politburo: the webhook did not take a telling, at the alarm's work due of kind tell for ${mark.position}: ${mark.error.message}.`,
      "The telling's marks are moved a minute on, and the alarm's next run tells again the positions still to be told then; other work due is not held back.",
      "If every telling fails like this, check the TELL_WEBHOOK_URL secret and the service behind it.",
    );
    return;
  }
  logFault(`the workspace object's alarm, work due of kind ${mark.kind} for ${mark.position}`, mark.error);
}
