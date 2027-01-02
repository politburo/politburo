export function formatUnread(
  unread: number | null | undefined,
  partial: boolean,
  missing?: readonly string[],
): {
  badge: string;
  badgeLabel: string;
};
export function emptyInbox(filtered: boolean, done: boolean): string;
