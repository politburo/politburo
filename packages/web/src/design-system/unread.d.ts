export function formatUnread(
  unread: number | null | undefined,
  partial: boolean,
): {
  badge: string;
  badgeLabel: string;
  coverage: string;
  spoken: string;
};
