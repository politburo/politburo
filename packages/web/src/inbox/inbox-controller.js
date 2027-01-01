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
    requestAnimationFrame(() => this.focusRow());
  }

  focusRow() {
    const heading = this.element.querySelector("#message");
    if (heading) {
      heading.focus();
      return;
    }
    const [fragment, offset] = location.hash.slice(1).split(":");
    const id = history.state?.inboxFocus || fragment;
    if (!id) return;
    const target = document.getElementById(id);
    if (!target || !this.element.contains(target)) {
      this.element.querySelector("#inbox")?.focus();
      return;
    }
    target.focus({ preventScroll: true });
    const top = history.state?.inboxTop ?? Number(offset);
    if (Number.isFinite(top)) window.scrollBy(0, target.getBoundingClientRect().top - top);
    else target.scrollIntoView({ block: "center" });
  }

  leave(event) {
    if (event.persisted) this.element.hidden = true;
  }

  restore(event) {
    if (event.persisted) location.reload();
  }
}

Application.start().register("inbox", InboxController);
