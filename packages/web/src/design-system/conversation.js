export function showMailTimes(root) {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
  const full = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
  for (const node of root.querySelectorAll("time[datetime]:not(.thread time)")) {
    const stamp = new Date(node.dateTime);
    const day = stamp.toDateString();
    node.textContent =
      node.dataset.full === "yes"
        ? full.format(stamp)
        : day === now.toDateString()
          ? localClock.format(stamp)
          : day === yesterday.toDateString()
            ? "Yesterday"
            : date.format(stamp);
  }
  showExchangeTimes(root);
}
// A local midnight can split or join a run that was grouped in UTC.
function showExchangeTimes(root) {
  const date = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "long" });
  for (const thread of root.querySelectorAll(".thread")) {
    let previous;
    for (const label of thread.querySelectorAll(".thread-day")) {
      const stamp = new Date(label.dataset.instant);
      const day = date.format(stamp);
      label.textContent = day;
      label.hidden = previous === day;
      previous = day;
    }
    for (const time of thread.querySelectorAll("article time[datetime]")) {
      const stamp = new Date(time.dateTime);
      time.textContent = (time.dataset.full === "yes" ? full : localClock).format(stamp);
    }
  }
}

const historyPane = document.querySelector("#position-detail:has(.tree-history)");
if (historyPane) {
  showExchangeTimes(historyPane);
  const jump = historyPane.querySelector(".thread-jump");
  if (jump) jump.hidden = true;
  const scroller = historyPane.querySelector(".thread");
  const pane = () => (getComputedStyle(scroller).overflowY === "auto" ? scroller : historyPane);
  const back = performance.getEntriesByType("navigation")[0]?.type === "back_forward";
  requestAnimationFrame(() => {
    if (
      location.hash ||
      historyPane.querySelector("[data-focus]") ||
      (hasFocusChoice() && historyPane.contains(document.activeElement) && document.activeElement !== historyPane)
    )
      return;
    if (back) {
      const saved = history.state?.exchangeTop;
      if (Number.isFinite(saved)) pane().scrollTop = saved;
    } else {
      historyPane.querySelector("#newest-copy")?.scrollIntoView({ block: "end" });
    }
  });
  historyPane.addEventListener("click", (event) => {
    if (event.target.closest(".thread-page"))
      history.replaceState({ ...history.state, exchangeTop: pane().scrollTop }, "");
  });
}

// Finish the initial scroll after the browser focuses the chosen article and
// the editor has restored its draft. Live refresh and Back keep their own place.
const openThread = document.querySelector(".inbox .mail-detail:has(.thread #message)");
if (openThread && !location.hash && performance.getEntriesByType("navigation")[0]?.type === "navigate") {
  requestAnimationFrame(() => {
    if (!hasFocusChoice() && !openThread.querySelector("[data-focus]")) openThread.scrollTop = openThread.scrollHeight;
  });
}
