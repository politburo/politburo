import { describePageHintsContract } from "../../test-support/page-hints-contract.ts";
import { silentPageHints } from "./page-hints.ts";

describePageHintsContract("silent page hints", () => silentPageHints);
