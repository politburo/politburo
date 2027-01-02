const fullMailTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});
export function showMailTimes(root) {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
  const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  for (const node of root.querySelectorAll("time[datetime]:not(.thread time)")) {
    const stamp = new Date(node.dateTime);
    const day = stamp.toDateString();
    if (node.closest(".mail-line")) {
      node.textContent =
        day === now.toDateString()
          ? localClock.format(stamp)
          : day === yesterday.toDateString()
            ? `Yesterday ${localClock.format(stamp)}`
            : shortDate.format(stamp) + (now.getFullYear() === stamp.getFullYear() ? "" : ` ${stamp.getFullYear()}`);
      continue;
    }
    node.textContent =
      node.dataset.full === "yes"
        ? fullMailTime.format(stamp)
        : day === now.toDateString()
          ? localClock.format(stamp)
          : day === yesterday.toDateString()
            ? "Yesterday"
            : date.format(stamp);
  }
  showExchangeTimes(root);
  keepHeader(root.querySelector(".mail-detail"));
}
// A local midnight can split or join a run that was grouped in UTC.
function showExchangeTimes(root) {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const date = new Intl.DateTimeFormat("en-GB", { weekday: "short", month: "short", day: "numeric" });
  for (const thread of root.querySelectorAll(".thread")) {
    let previous;
    for (const label of thread.querySelectorAll(".thread-day")) {
      const stamp = new Date(label.dataset.instant);
      const day = stamp.toDateString();
      label.textContent =
        day === now.toDateString()
          ? "Today"
          : day === yesterday.toDateString()
            ? "Yesterday"
            : date.format(stamp).replace(",", "") +
              (stamp.getFullYear() === now.getFullYear() ? "" : " " + stamp.getFullYear());
      label.hidden = previous === day;
      previous = day;
    }
    for (const time of thread.querySelectorAll("article time[datetime]")) {
      const stamp = new Date(time.dateTime);
      time.textContent = (time.dataset.full === "yes" ? fullMailTime : localClock).format(stamp);
    }
  }
}

// Header height depends on text size, the selected path and the available
// actions. Let large headings scroll away and leave room for keyboard focus.
let headerSize;
function keepHeader(pane) {
  headerSize?.disconnect();
  const header = pane?.querySelector(".thread-bar");
  if (!header) return;
  const editor = pane.querySelector(".composer");
  function measure() {
    const height = header.offsetHeight;
    const bottom = editor?.offsetHeight ?? 0;
    const fits = height > 0 && height <= pane.clientHeight * 0.3 && height + bottom <= pane.clientHeight * 0.75;
    pane.toggleAttribute("data-held-header", fits);
    if (pane.id !== "position-detail") {
      const tall = bottom > pane.clientHeight * 0.45;
      pane.toggleAttribute("data-tall-editor", tall);
      const held = tall ? 0 : bottom;
      pane.style.setProperty("--editor-height", `${held}px`);
      pane.style.scrollPaddingTop = fits ? `${height + 4}px` : "4px";
      pane.style.scrollPaddingBottom = `${held + 4}px`;
    }
  }
  measure();
  headerSize = new ResizeObserver(measure);
  headerSize.observe(header);
  headerSize.observe(pane);
  if (editor) headerSize.observe(editor);
}

const historyPane = document.querySelector("#position-detail:has(.tree-history)");
if (historyPane) {
  showExchangeTimes(historyPane);
  keepHeader(historyPane);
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
    if (hasFocusChoice() || openThread.querySelector("[data-focus]")) return;
    const chosen = openThread.querySelector("#message");
    if (!chosen) return;
    // Approach the foot only as far as the chosen article can stay visible.
    // The browser clamps scrollTop at the end of a short exchange.
    const top = chosen.getBoundingClientRect().top - openThread.getBoundingClientRect().top;
    const header = openThread.hasAttribute("data-held-header")
      ? openThread.querySelector(".thread-bar").offsetHeight
      : 0;
    openThread.scrollTop += top - header - 8;
  });
}
