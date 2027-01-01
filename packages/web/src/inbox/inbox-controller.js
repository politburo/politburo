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
    requestAnimationFrame(() => this.focusRow());
  }

  focusRow() {
    if (this.element.querySelector(".composer[data-focus]")) return;
    const heading = this.element.querySelector("#message");
    // Back can return to two panes with a previous message still open.
    // A hidden list on a narrow screen cannot take focus.
    const saved = history.state?.inboxFocus;
    if (heading && (!saved || !this.element.querySelector(".mail-list")?.getClientRects().length)) {
      heading.focus({ preventScroll: true });
      heading.addEventListener("blur", () => heading.removeAttribute("autofocus"), { once: true });
      this.element.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      return;
    }
    const [fragment, offset] = location.hash.slice(1).split(":");
    const id = saved || fragment;
    if (!id) return;
    const target = document.getElementById(id);
    if (!target || !this.element.contains(target)) {
      this.element.querySelector("#inbox")?.focus();
      return;
    }
    target.focus({ preventScroll: true });
    const top = history.state?.inboxTop ?? Number(offset);
    if (Number.isFinite(top)) target.closest(".mail-list")?.scrollBy(0, target.getBoundingClientRect().top - top);
    else target.scrollIntoView({ block: "center" });
  }

  leave(event) {
    if (event.persisted) this.element.hidden = true;
  }

  restore(event) {
    if (event.persisted) location.reload();
  }
}

// A saved draft contains only the person's fields and the attempted command id.
// The freshly served form supplies its session proof, never tab storage.
class ReplyController extends Controller {
  connect() {
    const form = this.element;
    this.key = `politburo.reply.${form.dataset.draft}`;
    this.fields = form.elements;
    const state = form.dataset.state;
    const write = form.querySelector("textarea");
    if (write) write.rows = 1;
    try {
      const saved = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
      const previous = form.dataset.previous;
      if (state === "sent" && saved?.id === previous) sessionStorage.removeItem(this.key);
      else if (state === "pending" || state === "retry") this.save(true);
      else if ((saved?.id && saved.id !== previous) || (state === "write" && saved)) {
        this.fields.body.value = saved.body;
        this.fields.kind.value = saved.kind;
        this.fields.reference.value = saved.reference;
        if (saved.reference) form.querySelector("details").open = true;
        if (saved.id) {
          this.fields.attempt.value = saved.id;
          form.querySelector(".reply-edit").hidden = true;
          form.querySelector(".reply-pending").hidden = false;
          form.querySelector(".bubble .body").textContent = saved.body;
        }
      } else if (state !== "write" && state !== "sent") this.save();
    } catch {
      this.warn();
    }
    this.resize();
    const pending = form.querySelector(".reply-pending:not([hidden]) button");
    const target = pending ?? (state === "reference" ? this.fields.reference : write);
    if (pending || state !== "write") {
      form.dataset.focus = "yes";
      requestAnimationFrame(() => {
        const pane = form.closest(".mail-detail");
        pane.scrollTop = pane.scrollHeight;
        target.focus();
      });
    }
  }
  resize() {
    const text = this.element.querySelector("textarea");
    if (!text) return;
    text.style.height = "auto";
    text.style.height = `${text.scrollHeight + 2}px`;
    this.element.querySelector(".reply-discard").hidden = !text.value && !this.fields.reference.value;
  }
  warn() {
    this.element.querySelector(".reply-warning").textContent =
      "This tab can’t save the draft. Copy your message before leaving.";
    window.onbeforeunload = (event) => {
      event.preventDefault();
      event.returnValue = true;
    };
  }
  save(pending = false) {
    if (pending?.target === this.fields.reference) {
      this.fields.reference.removeAttribute("aria-invalid");
      this.fields.reference.removeAttribute("aria-describedby");
      this.element.querySelector("#reference-error")?.remove();
    }
    this.resize();
    try {
      const { body, reference, kind, attempt } = this.fields;
      sessionStorage.setItem(
        this.key,
        JSON.stringify({
          body: body.value,
          reference: reference.value,
          kind: kind.value,
          id: pending === true ? attempt.value || this.element.dataset.id : "",
        }),
      );
    } catch {
      this.warn();
    }
  }
  submit() {
    this.save(true);
    window.onbeforeunload = null;
  }
  discard() {
    try {
      sessionStorage.removeItem(this.key);
    } catch {
      this.warn();
      return;
    }
    this.fields.body.value = "";
    this.fields.reference.value = "";
    this.fields.kind.value = "inform";
    this.resize();
    this.fields.body.focus();
  }
}
const app = Application.start();
app.register("inbox", InboxController);
app.register("reply", ReplyController);
