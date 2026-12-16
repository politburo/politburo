import { describe, expect, it } from "vitest";
import * as core from "./index.ts";

// The entry point is the package's public surface. A value added to it, or
// dropped from it, is a change to what other packages may use, so this list
// changes with it, on purpose. Types leave nothing at run time and are not
// listed; the compiler checks their uses.
const VALUES = [
  "CREDENTIAL_KEY_MIN_BYTES",
  "CREDENTIAL_KEY_NAME",
  "Delivery",
  "ENROLMENT_CODE_LIFETIME_DEFAULT",
  "ENROLMENT_CODE_LIFETIME_MAX",
  "ENROLMENT_CODE_LIFETIME_MIN",
  "EnrolmentCode",
  "ID_MAX_LENGTH",
  "MESSAGE_BODY_MAX_BYTES",
  "MESSAGE_REFERENCE_MAX_LENGTH",
  "Message",
  "PEOPLE_OVER_POSITIONS",
  "PERSON_ID_MAX_LENGTH",
  "POSITIONS_OVER_PEOPLE",
  "Position",
  "ROLE_BINDINGS_MAX",
  "RoleBindings",
  "SCHEMA_STEPS",
  "Secret",
  "Topology",
  "addDuration",
  "appendEvents",
  "applyTopology",
  "authenticateSessionToken",
  "authoriseSend",
  "bindRole",
  "buildCharter",
  "checkEnrolmentCode",
  "commandId",
  "deliveryId",
  "duration",
  "enrolmentCodeId",
  "err",
  "grantSet",
  "handle",
  "idConstructor",
  "instant",
  "isMessageReference",
  "isPersonId",
  "issueEnrolmentCode",
  "load",
  "measureBody",
  "messageId",
  "migrate",
  "normaliseTopology",
  "ok",
  "openEventStore",
  "parsePlainJson",
  "parsePlainJsonObject",
  "positionId",
  "readLog",
  "readMessageBody",
  "readStream",
  "reportIn",
  "sendMessage",
  "silentNotify",
  "topologyName",
  "unavailableRunner",
  "unbindRole",
  "unreachable",
];

describe("the core's entry point", () => {
  it("exports exactly the kernel's public values", () => {
    expect(Object.keys(core).sort()).toEqual(VALUES);
  });
});
