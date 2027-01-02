/** All is resolved here for inspection, but stays unavailable in either control until inspection ships. */
export type NotificationChoice = "all" | "to-me" | "off";
export type NotificationField = "notifications" | "push";
/** A missing field means Inherit for notifications and Same as notifications for push. */
export type NotificationChoices = Readonly<Partial<Record<NotificationField, NotificationChoice>>>;

/** Stable identities within a workspace, never display names. Groups have no settings. */
export type NotificationScope = {
  readonly kind: "position" | "team" | "topology" | "workspace";
  readonly id: string;
};
type Level = NotificationChoices & { readonly id: string };
export type NotificationPath = {
  readonly position: Level;
  /** Nearest team first, followed by its ancestors. */
  readonly teams: readonly Level[];
  readonly topology: Level;
  readonly workspace: Level;
};

export type NotificationDelivery =
  | { readonly kind: "personal"; readonly sender: NotificationPath }
  | { readonly kind: "between-sessions"; readonly sender: NotificationPath; readonly receiver: NotificationPath };

type Effective =
  | { readonly choice: "to-me"; readonly source: { readonly kind: "default" } }
  | { readonly choice: NotificationChoice; readonly source: NotificationScope & { readonly field: NotificationField } };

export type NotificationSettings = Readonly<Record<NotificationField, Effective>>;

/** Resolve preferences only. The caller separately checks access, delivery state and device consent. */
export function resolveNotificationSettings(delivery: NotificationDelivery): NotificationSettings {
  const path = delivery.kind === "personal" ? delivery.sender : delivery.receiver;
  const levels: readonly [NotificationScope["kind"], Level][] = [
    ["position", path.position],
    ...path.teams.map((team): ["team", Level] => ["team", team]),
    ["topology", path.topology],
    ["workspace", path.workspace],
  ];
  function resolve(field: NotificationField): Effective {
    for (const [kind, level] of levels) {
      // Same as notifications checks this scope before any parent push override.
      const from = field === "push" && level.push !== undefined ? "push" : "notifications";
      const choice = level[from];
      if (choice !== undefined) return { choice, source: { kind, id: level.id, field: from } };
    }
    return { choice: "to-me", source: { kind: "default" } };
  }
  return { notifications: resolve("notifications"), push: resolve("push") };
}
