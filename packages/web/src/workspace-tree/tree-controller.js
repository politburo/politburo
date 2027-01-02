// Use ordinary document navigation. Transfer only disclosure ids, the focused
// row and scroll offset. A new page takes all displayed data from the server.
import { Application, Controller } from "./stimulus.js";

class TreeController extends Controller {
  connect() {
    this.list = this.element.querySelector("nav");
    this.selected = this.list.querySelector("[aria-current]");
    this.branches = [...this.list.querySelectorAll("details")];
    this.phone = matchMedia("(max-width: 760px)");
    this.key = "politburo:tree";
    if (this.restoreConversation()) return;
    this.panel = this.element.querySelector(".position-panel");
    this.info = this.element.querySelector("[data-position-info]");
    this.earlierSends();
    // The reply controller marks corrections and pending checks during connect.
    queueMicrotask(() => this.restore());
    this.observer = new ResizeObserver(() => this.reveal(this.selected));
    this.observer.observe(this.list);
  }
  earlierSends() {
    const template = this.element.querySelector("template[data-earlier]");
    if (!template) return;
    const numbered = template.dataset.numbered === "yes";
    const blocked = new RegExp(template.dataset.blocked);
    const prefix = `politburo.reply.${template.dataset.earlier}.`;
    const current = template.parentElement.querySelector("[data-draft]")?.dataset.draft;
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(prefix) || key === `politburo.reply.${current}`) continue;
        const generation = key.slice(prefix.length);
        if (numbered ? generation !== "position" : !/^[1-9]\d*$/.test(generation)) continue;
        const saved = JSON.parse(sessionStorage.getItem(key));
        if (!saved?.id) continue;
        if (blocked.test(saved.body) || blocked.test(saved.reference)) {
          sessionStorage.removeItem(key);
          continue;
        }
        const form = template.content.firstElementChild.cloneNode(true);
        form.elements.command.value = `${generation}:${saved.id}`;
        for (const name of ["body", "kind", "reference"]) form.elements[name].value = saved[name];
        form.querySelector("p").textContent = saved.body;
        form.querySelector("button").textContent = numbered
          ? "Check result for position"
          : `Check result for session ${generation}`;
        template.before(form);
      }
      template.remove();
    } catch {
      // The current editor handles unavailable tab storage.
    }
  }
  disconnect() {
    this.observer?.disconnect();
  }
  reveal(row) {
    if (!row?.getClientRects().length) return;
    const box = row.getBoundingClientRect();
    const pane = this.list.getBoundingClientRect();
    if (box.top < pane.top || box.bottom > pane.bottom) {
      row.scrollIntoView({ block: box.height > pane.height ? "start" : "nearest" });
    }
  }
  remember(event) {
    const link = event.target.closest("a");
    if (
      !link ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button
    )
      return;
    if (link === this.info && this.panel?.showModal) {
      // Keep the ordinary details address for reload, copy and modified clicks.
      try {
        history.pushState({ positionPanel: true }, "", link.href);
      } catch {
        return;
      }
      event.preventDefault();
      this.panelState();
      return;
    }
    if (!link.matches(".position-link,.tree-scope,.tree-thread,.tree-back,[data-tree-refresh]")) return;
    const row = link.matches(".position-link,.tree-scope") ? link : this.selected;
    const parents = [];
    for (let parent = row?.closest("details"); parent; parent = parent.parentElement.closest("details"))
      parents.push(parent.dataset.branch);
    const state = {
      row: row?.id,
      parents,
      top: this.list.clientWidth ? this.list.scrollTop : this.savedTop,
      branches: this.branches.map((b) => [b.dataset.branch, b.open]),
    };
    history.replaceState({ ...history.state, tree: state }, "");
    try {
      sessionStorage.setItem(this.key, JSON.stringify({ href: link.href, state }));
    } catch {
      // Browser restoration still works with storage disabled.
    }
  }
  restoreConversation() {
    // Back after reload can restore the With me address in the standalone
    // details document, even before the controller receives its first event.
    if (!this.element.hasAttribute("data-details-page") || new URLSearchParams(location.search).get("with") !== "me")
      return false;
    location.replace(location.pathname + location.search);
    return true;
  }
  panelState() {
    if (this.restoreConversation() || !this.panel) return;
    if (history.state?.positionPanel) {
      if (!this.panel.open) this.panel.showModal();
    } else if (this.panel.open) {
      this.panel.close();
      this.info.focus({ preventScroll: true });
    }
    this.closing = false;
    this.startedOutside = false;
  }
  backdrop(event) {
    const box = this.panel.getBoundingClientRect();
    const outside = event.target === this.panel && (event.clientX < box.left || event.clientY < box.top);
    if (event.type === "pointerdown") {
      this.startedOutside = outside;
      return;
    }
    // A selection can start on text and end on the backdrop.
    if (this.startedOutside && outside) this.dismiss(event);
    this.startedOutside = false;
  }
  dismiss(event) {
    event.preventDefault();
    if (this.closing || !this.panel?.open) return;
    this.closing = true;
    history.back();
  }
  earlyReturn() {
    // A plain link can open before remember attaches. On Back, match only an
    // adjacent detail that is still linked from this freshly rendered list.
    const activation = window.navigation?.activation;
    if (activation?.navigationType !== "traverse" || activation.from?.index !== activation.entry.index + 1) return;
    return [...this.list.querySelectorAll(".position-link")].find((link) => link.href === activation.from.url);
  }
  restore() {
    // Capture before replaceState. An early Enter leaves the previous visit’s row saved.
    const adjacent = !this.selected && !location.hash ? this.earlyReturn() : undefined;
    let saved = history.state?.tree;
    try {
      const incoming = JSON.parse(sessionStorage.getItem(this.key) ?? "null");
      sessionStorage.removeItem(this.key);
      if (incoming?.href === location.href) saved = incoming.state;
    } catch {
      // No stored navigation.
    }
    if (saved) {
      const branches = new Map(saved.branches);
      for (const branch of this.branches)
        if (branches.has(branch.dataset.branch)) branch.open = branches.get(branch.dataset.branch);
      this.savedTop = saved.top;
      this.list.scrollTop = saved.top;
      history.replaceState({ ...history.state, tree: saved }, "");
    }
    const prior = saved?.row && document.getElementById(saved.row);
    const anchor = document.getElementById(location.hash.slice(1));
    const target =
      this.selected ?? adjacent ?? prior ?? (anchor?.matches(".tree-scope,.position-link") ? anchor : undefined);
    if (target) {
      for (let branch = target.closest("details"); branch; branch = branch.parentElement.closest("details"))
        branch.open = true;
    }
    if (this.element.querySelector(".composer[data-focus]") || hasFocusChoice()) return;
    if (this.selected && this.phone.matches && location.hash !== "#sidebar") {
      document.getElementById("position-detail").focus({ preventScroll: true });
      return;
    }
    if (target) {
      target.focus({ preventScroll: true });
      this.reveal(target);
    } else if (saved?.row) {
      const parent = saved.parents
        .map((id) => this.branches.find((b) => b.dataset.branch === id))
        .find((b) => b?.getClientRects().length);
      (parent?.querySelector("summary") ?? this.list).focus();
    }
  }
  returned(event) {
    if (!event.persisted) return;
    const sent = this.element.querySelector("form.composer[data-submitting]");
    // Even a cached POST response must resume with a GET, never a resubmission.
    if (sent) location.replace(sent.getAttribute("action"));
    else this.restore();
  }
  focus(event) {
    this.lastFocus = event.target;
  }
  toggle(event) {
    const branch = event.target;
    if (!branch.open && branch.contains(this.lastFocus)) branch.querySelector("summary").focus();
  }
}
const app = Application.start();
app.register("tree", TreeController);
app.register("reply", ReplyController);
