// The asset builder substitutes the local, pinned module path.
import { Application, Controller } from "./stimulus.js";

// The browser can autofocus the selected message before the saved row is restored.
function hasFocusChoice() {
  const active = document.activeElement;
  return (
    active && active !== document.body && active !== document.documentElement && !active.matches("#message[autofocus]")
  );
}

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

// A saved draft contains only the person's fields and the attempted command id.
// The freshly served form supplies its session proof, never tab storage.
class ReplyController extends Controller {
  connect() {
    const form = this.element;
    this.key = `politburo.reply.${form.dataset.draft}`;
    if (form.classList.contains("reply-result")) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
        if (saved && saved.id === form.dataset.id) {
          if (saved.draft) sessionStorage.setItem(this.key, JSON.stringify(saved.draft));
          else if (form.dataset.state === "sent") sessionStorage.removeItem(this.key);
          else sessionStorage.setItem(this.key, JSON.stringify({ ...saved, id: "" }));
        }
      } catch {
        // The server-rendered result stays readable without tab storage.
      }
      return;
    }
    this.fields = form.elements;
    const state = form.dataset.state;
    const write = form.querySelector("textarea");
    if (write) write.rows = 1;
    try {
      const saved = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
      if (state === "pending" || state === "retry") this.save(true);
      else this.restore(saved);
    } catch {
      this.warn();
    }
    this.resize();
    const pending = form.querySelector(".reply-pending:not([hidden]) button");
    const target = pending ?? (this.fields.reference.hasAttribute("aria-invalid") ? this.fields.reference : write);
    if (pending || state !== "write") {
      form.dataset.focus = "yes";
      requestAnimationFrame(() => {
        // The browser may still report focus in the editor just hidden for recovery.
        if (hasFocusChoice() && !form.querySelector(".reply-edit[hidden]")?.contains(document.activeElement)) return;
        const pane = form.closest(".mail-detail");
        pane.scrollTop = pane.scrollHeight;
        target.focus();
      });
    }
  }
  restore(saved) {
    const form = this.element;
    const { previous, state } = form.dataset;
    const { body, reference, kind, attempt } = this.fields;
    const edits = {};
    if (body.value !== body.defaultValue) edits.body = body.value;
    if (reference.value !== reference.defaultValue) {
      edits.reference = reference.value;
      this.clearReferenceError();
    }
    if (Array.from(kind).some((radio) => radio.checked !== radio.defaultChecked)) edits.kind = kind.value;
    const changed = Object.keys(edits).length > 0;
    const pending = saved?.id && saved.id !== previous;
    const draft = saved?.id ? saved.draft : saved;
    if (pending) {
      // Put the exact attempt back before any fallible storage write.
      const next = { body: body.value, reference: reference.value, kind: kind.value, id: "", ...draft, ...edits };
      attempt.value = saved.id;
      body.value = saved.body;
      kind.value = saved.kind;
      reference.value = saved.reference;
      form.querySelector(".reply-edit").hidden = true;
      form.querySelector(".reply-pending").hidden = false;
      form.querySelector(".bubble .body").textContent = saved.body;
      if (changed) {
        try {
          sessionStorage.setItem(this.key, JSON.stringify({ ...saved, draft: next }));
        } catch {
          // The old attempt still owns the form. These edits are for copying only.
          this.unsaved = next;
          this.showUnsaved(false);
        }
      }
      return;
    }
    if (draft?.discarded) {
      if (draft.discarded === previous) this.emptyDraft(edits);
    } else if (draft) {
      if (edits.body === undefined) body.value = draft.body;
      if (edits.kind === undefined) kind.value = draft.kind;
      if (edits.reference === undefined) reference.value = draft.reference;
      if (reference.value !== reference.defaultValue) this.clearReferenceError();
      if (reference.value) form.querySelector("details").open = true;
    }
    if (changed || saved?.draft || (!draft && state !== "write" && state !== "sent")) this.save();
    else if (state === "sent" && saved?.id && saved.id === previous) sessionStorage.removeItem(this.key);
  }
  showUnsaved(waiting) {
    const { kind, reference, body } = this.unsaved;
    const warning = this.element.querySelector(".reply-warning");
    warning.style.whiteSpace = "pre-wrap";
    const label = kind === "direct" ? "Ask for work" : "Inform";
    const guidance = waiting
      ? "Waiting for a response. These edits are unsaved. Copy them before leaving. If the page stops responding, reopen this conversation and choose Check result for the original reply."
      : "This tab can’t save your draft. Copy it before checking the result.";
    warning.textContent = `${guidance}\n${label}\n${reference}\n${body}`;
  }
  resize() {
    const text = this.element.querySelector("textarea");
    if (!text) return;
    text.style.height = "auto";
    text.style.height = `${text.scrollHeight + 2}px`;
    this.element.querySelector(".reply-discard").hidden = !text.value && !this.fields.reference.value;
  }
  warn(message = "This tab can’t save the draft. Copy your message before leaving.") {
    this.element.querySelector(".reply-warning").textContent = message;
    window.onbeforeunload = (event) => {
      event.preventDefault();
      event.returnValue = true;
    };
  }
  clearReferenceError() {
    this.fields.reference.removeAttribute("aria-invalid");
    this.fields.reference.removeAttribute("aria-describedby");
    this.element.querySelector("#reference-error")?.remove();
  }
  save(pending = false) {
    if (this.submitting || (this.fields.attempt.value && pending !== true)) return false;
    if (pending?.target === this.fields.reference) this.clearReferenceError();
    this.resize();
    try {
      const { body, reference, kind, attempt } = this.fields;
      // A replayed POST can describe an older attempt than the tab's
      // current draft. Neither showing it nor checking it owns that draft.
      const checking = attempt.value || ["pending", "retry"].includes(this.element.dataset.state);
      if (pending === true && checking && sessionStorage.getItem(this.key) !== null) return true;
      sessionStorage.setItem(
        this.key,
        JSON.stringify({
          body: body.value,
          reference: reference.value,
          kind: kind.value,
          id: pending === true ? attempt.value || this.element.dataset.id : "",
        }),
      );
      this.element.querySelector(".reply-warning").textContent = "";
      window.onbeforeunload = null;
      return true;
    } catch {
      this.warn();
      return false;
    }
  }
  submit(event) {
    const form = this.element;
    if (this.submitting) return event.preventDefault();
    if (this.fields.attempt.value && event.submitter?.value !== "recover") return event.preventDefault();
    if (event.submitter?.value === "send") {
      const { body, reference } = this.fields;
      // Even all newlines (encoded as %0D%0A) plus a full reference leave
      // room for the command and recovery id under the 512 KiB POST bound.
      const tooLong = new TextEncoder().encode(body.value).length > 65536;
      if (tooLong || reference.value.length > 2048) {
        event.preventDefault();
        this.element.querySelector(".reply-warning").textContent = tooLong
          ? "Shorten the message to 64 KiB or less."
          : "Shorten the reference to 2,048 characters or less.";
        if (!tooLong) form.querySelector("details").open = true;
        (tooLong ? body : reference).focus();
        return;
      }
    }
    if (this.unsaved) {
      try {
        // Space may be available again. Never replace a newer attempt.
        const saved = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
        if (saved?.id === this.fields.attempt.value) {
          sessionStorage.setItem(this.key, JSON.stringify({ ...saved, draft: this.unsaved }));
          this.unsaved = undefined;
        }
      } catch {
        // Keep the copy visible while checking the original attempt.
      }
    }
    if (!this.unsaved && !this.save(true)) {
      event.preventDefault();
      this.warn(
        "Nothing was sent this time. Copy your message before leaving. Try again when this tab can save drafts.",
      );
      return;
    }
    // Keep successful controls in the POST and the live region accessible
    // even when the browser stops navigation before receiving the response.
    this.submitting = true;
    for (const group of form.querySelectorAll(".reply-edit, .reply-pending")) group.hidden = true;
    if (this.unsaved) this.showUnsaved(true);
    else
      form.querySelector(".reply-warning").textContent =
        "Waiting for a response. If the page stops responding, reopen this conversation and choose Check result.";
  }
  discard() {
    if (this.submitting || this.fields.attempt.value) return;
    try {
      // A reloaded POST carries its original values. Remember only which
      // rejected attempt was cleared, never its text or reference.
      const { previous, state } = this.element.dataset;
      if (previous && ["invalid", "reference", "refused"].includes(state))
        sessionStorage.setItem(this.key, JSON.stringify({ discarded: previous }));
      else sessionStorage.removeItem(this.key);
    } catch {
      this.warn();
      return;
    }
    this.element.querySelector(".reply-warning").textContent = "";
    window.onbeforeunload = null;
    this.emptyDraft();
    this.fields.body.focus();
  }
  emptyDraft(edits = {}) {
    this.clearReferenceError();
    this.element.querySelector(".reply-error")?.remove();
    this.fields.body.value = edits.body ?? "";
    this.fields.reference.value = edits.reference ?? "";
    this.fields.kind.value = edits.kind ?? "inform";
    this.resize();
  }
}
const app = Application.start();
app.register("inbox", InboxController);
app.register("reply", ReplyController);
