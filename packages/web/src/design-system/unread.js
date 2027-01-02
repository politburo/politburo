// The initial page and the live controller use the same words for a lower bound.
export function formatUnread(unread, partial) {
  if (unread == null) return { badge: "", badgeLabel: "", coverage: "Coverage incomplete", spoken: "" };
  const capped = unread >= 100;
  const number = capped ? "99+" : String(unread);
  const words = capped ? "100 or more" : number;
  const subtotal = partial ? " subtotal" : "";
  const ending = partial ? " · Coverage incomplete" : " · Known workspaces";
  const badge = unread === 0 && !partial ? "" : number + subtotal;
  return {
    badge,
    badgeLabel: badge ? `${words} unread${subtotal}` : "",
    coverage: `${number} unread${subtotal}${ending}`,
    spoken: capped ? `${words} unread${subtotal}${ending}` : "",
  };
}
