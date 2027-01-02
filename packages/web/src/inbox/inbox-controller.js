// The asset builder substitutes the local, pinned module path.
import { Application, Controller } from "./stimulus.js";

class InboxController extends Controller {
  remember(event) {
    // A fresh answer can insert mail above the row the reader can see.
    // Carry only its action id and screen position in a local fragment.
    const retry = event.target.closest("[data-retry]");
    if (retry) {
      // A fragment change alone would skip the server on the next Retry.
      const next = new URL(retry.href);
      next.hash = "";
      if (next.href === location.href.split("#")[0]) next.searchParams.set("refresh", "1");
      retry.href = next.href;
      const row = Array.from(this.element.querySelectorAll(".mail-row")).find((item) => {
        const box = item.getBoundingClientRect();
        return box.bottom > 0 && box.top < window.innerHeight;
      });
      const action = row?.querySelector(".mail-action");
      retry.hash = action ? `${action.id}:${Math.round(action.getBoundingClientRect().top)}` : "inbox";
      return;
    }
    const button = event.submitter ?? event.target.closest(".mail-action");
    if (!button?.id) return;
    history.replaceState({ ...history.state, inboxFocus: button.id, inboxTop: button.getBoundingClientRect().top }, "");
  }

  connect() {
    if (this.element.dataset.reader) this.stopLive = watchPage(this.element, () => this.times());
    this.times();
    requestAnimationFrame(() => this.focusRow());
  }

  disconnect() {
    this.stopLive?.();
  }

  times() {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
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
    for (const node of this.element.querySelectorAll("time[datetime]")) {
      const stamp = new Date(node.dateTime);
      const day = stamp.toDateString();
      node.textContent =
        node.dataset.full === "yes"
          ? full.format(stamp)
          : day === now.toDateString()
            ? clock.format(stamp)
            : day === yesterday.toDateString()
              ? "Yesterday"
              : date.format(stamp);
    }
  }

  focusRow() {
    if (this.element.querySelector(".composer[data-focus]")) return;
    const active = hasFocusChoice() ? document.activeElement : null;
    const list = active?.closest(".mail-list");
    const previous = list?.scrollTop;
    this.restoreRow(active);
    // A saved position must not hide the control Enter will activate.
    if (list && list.scrollTop !== previous) {
      const box = active.getBoundingClientRect();
      const pane = list.getBoundingClientRect();
      if (box.top < pane.top || box.bottom > pane.bottom) list.scrollTop = previous;
    }
  }

  restoreRow(chosen) {
    const heading = this.element.querySelector("#message");
    // Back can return to two panes with a previous message still open.
    // A hidden list on a narrow screen cannot take focus.
    const saved = history.state?.inboxFocus;
    if (heading && (!saved || !this.element.querySelector(".mail-list")?.getClientRects().length)) {
      if (!chosen) {
        heading.focus({ preventScroll: true });
        heading.addEventListener("blur", () => heading.removeAttribute("autofocus"), { once: true });
      } else heading.removeAttribute("autofocus");
      this.element.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      return;
    }
    const [fragment, offset] = location.hash.slice(1).split(":");
    const id = saved || fragment;
    if (!id) return;
    const target = document.getElementById(id);
    if (!target || !this.element.contains(target)) {
      if (!chosen) this.element.querySelector("#inbox")?.focus();
      return;
    }
    if (!chosen) target.focus({ preventScroll: true });
    const top = history.state?.inboxTop ?? Number(offset);
    if (Number.isFinite(top)) target.closest(".mail-list")?.scrollBy(0, target.getBoundingClientRect().top - top);
    else target.scrollIntoView({ block: "center" });
  }

  leave(event) {
    if (!this.stopLive && event.persisted) this.element.hidden = true;
  }

  restore(event) {
    if (!this.stopLive && event.persisted) location.reload();
  }
}

const app = Application.start();
app.register("inbox", InboxController);
app.register("reply", ReplyController);
