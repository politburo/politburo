import type {
  NotificationChoice,
  NotificationChoices,
  NotificationField,
  NotificationScope,
} from "../notification-settings/notification-settings.ts";
import { err, type Result } from "../result/result.ts";
import type { StorageTransaction } from "../storage/storage.ts";

/** A reset removes just this field. Never store an inherited value. */
export type NotificationChange = { readonly field: NotificationField; readonly choice: NotificationChoice | null };

/**
 * One person's explicit choices for a stable scope in this workspace.
 * Use the caller's transaction after its visibility and choice checks.
 * An absent part behaves like unavailableNotificationOverrides.
 */
export interface NotificationOverrides {
  read(tx: StorageTransaction, person: string, scope: NotificationScope): Promise<NotificationChoices>;
  change(
    tx: StorageTransaction,
    person: string,
    scope: NotificationScope,
    change: NotificationChange,
  ): Promise<Result<void, { readonly code: "notification_overrides_unavailable" }>>;
}

/** Defaults still resolve, but a host without settings cannot claim to have saved a change. */
export const unavailableNotificationOverrides: NotificationOverrides = {
  read: async () => ({}),
  change: async () => err({ code: "notification_overrides_unavailable" }),
};
