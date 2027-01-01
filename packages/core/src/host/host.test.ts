import { describe, expectTypeOf, it } from "vitest";
import type { Identity } from "../identity/identity.ts";
import type { Notify } from "../notify/notify.ts";
import type { PageHint, PageHints } from "../page-hints/page-hints.ts";
import type { Providers } from "../providers/providers.ts";
import type { Runner } from "../runner/runner.ts";
import type { Secrets } from "../secrets/secrets.ts";
import type { Storage } from "../storage/storage.ts";
import type { TellPeople } from "../tell-people/tell-people.ts";
import type { Wake } from "../wake/wake.ts";
import type { Host } from "./host.ts";

describe("Host, to the compiler", () => {
  it("is the nine things the design names, and nothing more", () => {
    expectTypeOf<Host>().toEqualTypeOf<{
      readonly storage: Storage;
      readonly wake: Wake;
      readonly notify: Notify;
      readonly pageHints: PageHints;
      readonly tellPeople: TellPeople;
      readonly identity: Identity;
      readonly secrets: Secrets;
      readonly runner: Runner;
      readonly providers: Providers;
    }>();
  });

  it("limits a page hint to one reader and the kind of change", () => {
    expectTypeOf<PageHint>().toEqualTypeOf<{
      readonly person: string;
      readonly kind: "mail" | "return" | "read" | "access";
    }>();
    expectTypeOf<Parameters<PageHints["changed"]>>().toEqualTypeOf<[PageHint]>();
  });

  // A host part that answered with something the core gave it earlier would
  // carry the core's state between calls outside storage. Wake, notify, page hints and
  // the telling of people only take: they answer with nothing.
  it("gives nothing back from asking for a call, sending a notice, hinting a page or telling a person", () => {
    expectTypeOf<ReturnType<Wake["callAt"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<Notify["mailWaiting"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<PageHints["changed"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<TellPeople["tell"]>>().toEqualTypeOf<Promise<void>>();
  });
});
