import { describeUnavailableOverrides } from "../../test-support/notification-overrides-contract.ts";
import { unavailableNotificationOverrides } from "./notification-overrides.ts";

describeUnavailableOverrides("unavailable overrides", () => unavailableNotificationOverrides);
