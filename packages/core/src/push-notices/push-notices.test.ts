import { describePushNoticesContract } from "../../test-support/push-notices-contract.ts";
import { silentPushNotices } from "./push-notices.ts";

describePushNoticesContract("silent push notices", () => silentPushNotices);
