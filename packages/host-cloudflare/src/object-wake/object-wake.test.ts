import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Instant, instant } from "@politburo/core";
import { describeWakeContract } from "@politburo/core/contract/wake";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";
import { ObjectWake, WAKE_AT_KEY } from "./object-wake.ts";

// Each ask and each read enters a new object as a call of its own, as each
// request will.
describeWakeContract("the workspace object's wake", () => {
  const stub = env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
  return {
    wake: {
      callAt: (at: Instant) =>
        runInDurableObject(stub, (_instance: WorkspaceObject, state) => new ObjectWake(state.storage).callAt(at)),
    },
    waiting: () =>
      runInDurableObject(stub, async (_instance: WorkspaceObject, state) => {
        const at = await state.storage.get<number>(WAKE_AT_KEY);
        if (at === undefined) return undefined;
        const read = instant(at);
        if (!read.ok) throw new Error(`The alarm holds no instant: ${read.error.code}`);
        return read.value;
      }),
  };
});
