const localClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// Keep the short UTC fallback until the browser can show the same instant locally.
for (const label of document.querySelectorAll("[data-updated]")) {
  const stamp = new Date(label.dataset.updated);
  label.textContent = `Updated ${localClock.format(stamp)}`;
}

// Browser Back can hide the focused sidebar without focusing the link that opened it.
// Leave an explicit fragment destination or a reader's new focus alone.
window.addEventListener("hashchange", (event) => {
  if (new URL(event.oldURL).hash !== "#sidebar" || location.hash === "#sidebar") return;
  const active = document.activeElement;
  if (active && active !== document.body && active.getClientRects().length) return;
  for (const link of document.querySelectorAll(".frame-menu")) {
    if (link.getClientRects().length) link.focus({ preventScroll: true });
  }
});
