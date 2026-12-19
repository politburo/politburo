import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { ok } from "../result/result.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { EnrolmentCode, type EnrolmentCodeEvent } from "./enrolment-code.ts";

// What an enrolment code's events lead to on other streams. The code decides
// its redemption; the position decides the binding. The policy sits here,
// beside the event it reads, so the position never depends on the code.

/** Binds a session to the position a redeemed code was issued for, with one SessionBound. */
export const bindSession: Policy<EventBody<EnrolmentCodeEvent>> = {
  name: "BindSession",
  source: EnrolmentCode,
  streams(event) {
    switch (event.type) {
      case "EnrolmentCodeRedeemed": {
        const streams = [Position.stream(event.payload.position)];
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      case "EnrolmentCodeIssued":
        // Issuing leads to nothing; only the handler that redeems names this policy.
        return { reads: [], writes: [] } satisfies DeclaredStreams;
      default:
        return unreachable(event);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "EnrolmentCodeRedeemed": {
        const code = enrolmentCodeId(event.stream.id);
        if (!code.ok) {
          throw new Error(`EnrolmentCodeRedeemed is in a stream whose id does not parse: ${code.error.code}`);
        }
        const { position } = event.payload;
        const { model } = await models.load(Position, position);
        return model.bind(
          { commandId: event.commandId, position, boundBy: { kind: "enrolment_code", id: code.value } },
          context,
        );
      }
      case "EnrolmentCodeIssued":
        return ok([]);
      default:
        return unreachable(event);
    }
  },
};
