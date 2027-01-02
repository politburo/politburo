import type { Identity } from "../identity/identity.ts";
import type { NotificationOverrides } from "../notification-overrides/notification-overrides.ts";
import type { Notify } from "../notify/notify.ts";
import type { PageHints } from "../page-hints/page-hints.ts";
import type { Providers } from "../providers/providers.ts";
import type { PushNotices } from "../push-notices/push-notices.ts";
import type { Runner } from "../runner/runner.ts";
import type { Secrets } from "../secrets/secrets.ts";
import type { Storage } from "../storage/storage.ts";
import type { TellPeople } from "../tell-people/tell-people.ts";
import type { Wake } from "../wake/wake.ts";

/**
 * The eleven things a host supplies to the core, and everything the core may
 * use of its platform. A host with no way to notify a listener or page, tell a
 * person, run a process or ask a provider for a wake passes the plain
 * defaults, `silentNotify`, `silentPageHints`, `silentTellPeople`,
 * `unavailableRunner` and `noProviders`. Older hosts may omit notification
 * overrides and push notices, equivalent to `unavailableNotificationOverrides`
 * and `silentPushNotices`.
 *
 * The time and new ids are not here: they come with each call, in a
 * `CallContext`.
 */
export interface Host {
  readonly storage: Storage;
  readonly wake: Wake;
  readonly notify: Notify;
  readonly pageHints: PageHints;
  readonly notificationOverrides?: NotificationOverrides;
  readonly pushNotices?: PushNotices;
  readonly tellPeople: TellPeople;
  readonly identity: Identity;
  readonly secrets: Secrets;
  readonly runner: Runner;
  readonly providers: Providers;
}

/** Callers without live pages may keep supplying storage alone. */
export type PageHost = Pick<Host, "storage"> & Partial<Pick<Host, "pageHints">>;
