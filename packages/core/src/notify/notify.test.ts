import { describeNotifyContract } from "../../test-support/notify-contract.ts";
import { silentNotify } from "./notify.ts";

describeNotifyContract("the plain default, silentNotify", () => silentNotify);
