// The browser can autofocus the selected message before the saved row is restored.
function hasFocusChoice() {
  const active = document.activeElement;
  return (
    active && active !== document.body && active !== document.documentElement && !active.matches("#message[autofocus]")
  );
}

// A saved draft contains only the person's fields and the attempted command id.
// The freshly served form supplies its session proof, never tab storage.
const chooseInform = "Ask for work is unavailable. Choose Inform to send this draft as information.";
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
    this.blocked = new RegExp(form.dataset.blocked);
    const state = form.dataset.state;
    const write = form.querySelector("textarea");
    if (write) write.rows = 1;
    try {
      let saved = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
      if (this.sensitive(saved) || this.sensitive(saved?.draft)) {
        sessionStorage.removeItem(this.key);
        saved = null;
      }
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
  sensitive(fields) {
    return fields && (this.blocked.test(fields.body) || this.blocked.test(fields.reference));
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
      if (changed && !this.sensitive(next)) {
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
      // With only Inform available, kind is one radio, not a RadioNodeList.
      // Assigning "direct" would change its submitted value under the same label.
      if (kind.type === "radio" && draft.kind !== kind.value) {
        kind.checked = false;
        kind.required = true;
        form.querySelector(".reply-warning").textContent = chooseInform;
      } else if (edits.kind === undefined) kind.value = draft.kind;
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
  removeReference() {
    if (this.submitting || this.fields.attempt.value) return;
    this.fields.reference.value = "";
    this.clearReferenceError();
    this.element.querySelector("details").open = false;
    this.save();
    this.fields.body.focus();
  }
  resize() {
    const text = this.element.querySelector("textarea");
    if (!text) return;
    const value = this.fields.reference.value;
    const chip = this.element.querySelector(".reply-chip");
    chip.textContent = this.blocked.test(value) ? "" : value;
    this.element.querySelector(".reply-remove").hidden = !value;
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
      if (this.sensitive({ body: body.value, reference: reference.value })) {
        this.element.querySelector(".reply-warning").textContent =
          "Remove the standing invite. These changes were not saved or sent.";
        return false;
      }
      // A replayed POST can describe an older attempt than the tab's
      // current draft. Neither showing it nor checking it owns that draft.
      const checking = attempt.value || ["pending", "retry"].includes(this.element.dataset.state);
      if (pending === true && checking && sessionStorage.getItem(this.key) !== null) return true;
      // A lone unchecked radio still has a value. Editing another field
      // must not turn a request for work into an Inform.
      const unchosen = kind.type === "radio" && !kind.checked;
      sessionStorage.setItem(
        this.key,
        JSON.stringify({
          body: body.value,
          reference: reference.value,
          kind: unchosen ? "direct" : kind.value,
          id: pending === true ? attempt.value || this.element.dataset.id : "",
        }),
      );
      this.element.querySelector(".reply-warning").textContent = unchosen ? chooseInform : "";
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
      if (this.sensitive({ body: this.fields.body.value, reference: this.fields.reference.value })) return;
      this.warn(
        "Nothing was sent this time. Copy your message before leaving. Try again when this tab can save drafts.",
      );
      return;
    }
    // Keep successful controls in the POST and the live region accessible
    // even when the browser stops navigation before receiving the response.
    this.submitting = true;
    form.dataset.submitting = "yes";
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
    if (this.fields.kind.type === "radio") this.fields.kind.checked = true;
    else this.fields.kind.value = edits.kind ?? "inform";
    this.resize();
  }
}
