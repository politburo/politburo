// Only a checked page can name a missing workspace. A live gap can be anonymous.
export function formatUnread(unread, partial, missing = []) {
  if (unread == null || (unread === 0 && !partial)) return { badge: "", badgeLabel: "" };
  const capped = unread >= 100;
  const gap = !partial
    ? ""
    : missing.length === 0
      ? ", and some workspaces haven’t answered"
      : `, and ${missing.join(", ")} ${missing.length === 1 ? "was" : "were"} not reached`;
  return {
    badge: capped ? "99+" : String(unread) + (partial ? "+" : ""),
    badgeLabel: `${capped ? "100 or more" : unread} unread${gap}`,
  };
}

export function emptyInbox(filtered, done) {
  return filtered ? "No matching mail" : done ? "Nothing done yet" : "Nothing to deal with";
}
