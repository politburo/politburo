// The asset builder substitutes the local, pinned module path.
import { Application, Controller } from "./stimulus.js";

class InboxController extends Controller {
  remember(event) {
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
    const id = location.hash.slice(1) || history.state?.inboxFocus;
    if (!id) return;
    const target = document.getElementById(id);
    if (!target || !this.element.contains(target)) {
      this.element.querySelector("#inbox")?.focus();
      return;
    }
    target.focus({ preventScroll: true });
    const top = history.state?.inboxTop;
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
