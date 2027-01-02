// The Worker renders fresh rows and signed actions with the same components
// as navigation. A socket frame cannot provide markup or an action.
export function watchPage(root, times) {
  const params = new URL(location.href).searchParams;
  // Inline reply results keep the POST URL. Take the selected address and
  // history from the same rendered thread as its ordinary actions.
  const threadPath = root.querySelector(".mail-detail")?.dataset.thread;
  if (threadPath) {
    const thread = new URL(threadPath, location.origin).searchParams;
    for (const key of ["in", "delivery", "everything", "history"]) {
      if (thread.has(key)) params.set(key, thread.get(key));
      else params.delete(key);
    }
  }
  const scope = new URL("/workspaces", location.origin);
  for (const [key, value] of params)
    if (value && ["workspace", "topology", "before"].includes(key)) scope.searchParams.append(key, value);
  const selected = params.get("in");
  const delivery = params.get("delivery");
  const list = root.querySelector(".mail-list");
  const panes = root.querySelector(".mail-panes");
  const navigation = root.querySelector(".frame-navigation");
  const badge = root.querySelector(".frame-count");
  function countBadge(unread, partial) {
    badge.hidden = unread === null;
    badge.textContent = unread === null ? "" : String(unread) + (partial ? " subtotal" : "");
    badge.title = partial ? "Unread subtotal" : "Unread";
  }
  const bar = root.querySelector(".live-state");
  const status = bar.querySelector("#status");
  const retry = bar.querySelector("[data-live-retry]");
  const newer = bar.querySelector("[data-newer]");
  const coverage = list.querySelector(".coverage");
  const picker = list.querySelector('[name="workspace"]');
  let detail = root.querySelector(".mail-detail");
  let older = list.querySelector(":scope > a.mail-action");
  let waiting = false;
  let deferredFilter;
  picker.addEventListener("change", () => {
    deferredFilter = undefined;
  });
  let focus;
  let pendingDetail;
  const id = ({ workspace, delivery }) => `mail-${workspace.length}-${workspace}-${delivery}`;
  const rows = () => Array.from(list.querySelectorAll(".mail-row"));
  const workspaceOf = (row) =>
    new URL(row.querySelector("form")?.action ?? row.querySelector("a").href).searchParams.get("in");
  const atFoot = () => detail && detail.scrollHeight - detail.scrollTop - detail.clientHeight <= 3;
  newer.onclick = () => {
    if (detail) detail.scrollTop = detail.scrollHeight;
    if (pendingDetail) {
      const doc = pendingDetail;
      pendingDetail = undefined;
      updateDetail(doc);
      times();
    }
    newer.hidden = !pendingDetail;
  };
  function message(text, again) {
    if (status.textContent !== text) status.textContent = text;
    const freshness = root.querySelector("[data-freshness]");
    if (freshness) freshness.textContent = text;
    bar.hidden = false;
    retry.hidden = !again;
    const refresh = coverage.querySelector("[data-retry]");
    if (refresh) refresh.textContent = again ? "Refresh" : "Retry";
    retry.onclick = again ?? null;
  }
  function clear() {
    pendingDetail = undefined;
    panes.replaceChildren();
    document.title = "Inbox";
    newer.hidden = true;
    detail = null;
    message("Sign in to continue");
  }
  function teams(names) {
    let menu = navigation.querySelector(".mail-teams");
    if (!names.size) {
      menu?.remove();
      return;
    }
    if (!menu) {
      menu = document.createElement("details");
      menu.className = "mail-teams";
      menu.open = true;
      const summary = document.createElement("summary");
      summary.textContent = "Teams";
      const nav = document.createElement("nav");
      nav.setAttribute("aria-label", "Workspace teams");
      menu.append(summary, nav);
      navigation.append(menu);
    }
    const nav = menu.querySelector("nav");
    const links = new Map(Array.from(nav.children, (link) => [link.textContent, link]));
    for (const [name, link] of links) if (!names.has(name)) link.remove();
    for (const name of names)
      if (!links.has(name)) {
        const link = document.createElement("a");
        link.href = `/workspaces/tree?${new URLSearchParams({ workspace: name })}`;
        link.textContent = name;
        link.dataset.initial = Array.from(name)[0] ?? "";
        nav.append(link);
      }
  }
  function remove(name) {
    for (const link of navigation.querySelectorAll(".mail-teams a")) if (link.textContent === name) link.remove();
    if (!navigation.querySelector(".mail-teams a")) navigation.querySelector(".mail-teams")?.remove();
    for (const row of rows()) if (workspaceOf(row) === name) row.remove();
    for (const option of Array.from(picker.options)) if (option.value === name) option.remove();
    if (name === selected && detail) {
      pendingDetail = undefined;
      detail.remove();
      detail = null;
      root.dataset.selected = "no";
      document.title = "Inbox";
      newer.hidden = true;
    }
  }
  function updateDetail(doc) {
    // A deferred document belongs to precisely one checked revision.
    // Discard it even if the latest selection has become unavailable.
    pendingDetail = undefined;
    if (!detail) return;
    const next = doc.querySelector(".mail-detail");
    if (!next) {
      newer.hidden = true;
      detail.replaceChildren();
      detail.textContent = "This message is unavailable.";
      document.title = "Inbox";
      return;
    }
    const composer = detail.querySelector(".composer");
    const focused = detail.contains(document.activeElement) ? document.activeElement : null;
    if (
      detail.querySelector("details[open]") ||
      (focused && !composer?.contains(focused) && focused.id !== "message")
    ) {
      pendingDetail = doc;
      newer.hidden = false;
      return;
    }
    const selectedCopy = detail.querySelector("#message");
    const wasSelected = selectedCopy && (focused === selectedCopy || focus === selectedCopy);
    const fresh = next.querySelector(".composer");
    const following = atFoot();
    const scroll = detail.scrollTop;
    const thread = detail.querySelector(".thread");
    const replacement = next.querySelector(".thread");
    // A bulk receipt keeps the exact set the reader saw on navigation.
    // A hint must never silently add new messages to that action.
    if (thread && replacement) {
      const receipt = thread.querySelector(".thread-bar form");
      if (receipt) {
        replacement.querySelector(".thread-bar form")?.remove();
        replacement.querySelector(".thread-bar").append(receipt);
      }
      const notice = thread.querySelector(':scope > p[role="status"]');
      if (notice) {
        replacement.querySelector(':scope > p[role="status"]')?.remove();
        replacement.querySelector(".thread-bar").after(notice);
      }
      const added =
        replacement.querySelectorAll(".thread-item").length > thread.querySelectorAll(".thread-item").length;
      // Keep the editor mounted. Its existing signed attempt belongs to
      // this reader, even if the latest answer no longer offers a reply.
      if (composer && (!fresh || composer.dataset.draft === fresh.dataset.draft)) {
        fresh?.remove();
        for (const child of Array.from(thread.children)) if (child !== composer) child.remove();
        thread.prepend(...replacement.children);
      } else if (!composer) detail.replaceChildren(...next.children);
      if (added && !following) newer.hidden = false;
    } else if (!composer) detail.replaceChildren(...next.children);
    if (wasSelected) {
      const current = detail.querySelector("#message");
      if (focus === selectedCopy) focus = current;
      if (focused) current?.focus({ preventScroll: true });
    }
    detail.scrollTop = following ? detail.scrollHeight : scroll;
  }
  return followInbox(scope, {
    continuity: root.dataset.reader,
    selected,
    detail(name) {
      if (name !== selected || !delivery) return {};
      const fields = { delivery };
      for (const key of ["everything", "history", "report"]) if (params.has(key)) fields[key] = params.get(key);
      return fields;
    },
    suspend() {
      if (root.contains(document.activeElement)) focus = document.activeElement;
      pendingDetail = undefined;
      panes.hidden = true;
      document.title = "Inbox";
      newer.hidden = true;
      message("Not live · Checking inbox");
    },
    scope(names, same, complete) {
      if (!same) {
        clear();
        location.replace(scope.href);
        return false;
      }
      teams(names);
      for (const option of Array.from(picker.options)) {
        if (!option.value || names.has(option.value)) continue;
        if (complete) remove(option.value);
        else {
          if (option.selected) deferredFilter = option.value;
          option.remove();
        }
      }
      for (const name of names)
        if (!Array.from(picker.options).some((option) => option.value === name)) picker.add(new Option(name, name));
      if (deferredFilter && names.has(deferredFilter)) {
        picker.value = deferredFilter;
        deferredFilter = undefined;
      }
      if (complete) deferredFilter = undefined;
      for (const row of rows()) if (!names.has(workspaceOf(row))) row.remove();
      if (detail && selected && !names.has(selected) && complete) remove(selected);
      waiting = Boolean(detail && selected && !names.has(selected));
      if (detail) detail.hidden = waiting;
      root.dataset.selected = detail && !waiting ? "yes" : "no";
      // Counts, unconfirmed labels and paging links belong to the old scope.
      coverage.querySelector("span:not([role])")?.remove();
      countBadge(complete && !names.size ? 0 : null, !complete);
      coverage.classList.toggle("warning", !complete);
      coverage.querySelector('[role="status"]').textContent = !complete
        ? "Coverage incomplete"
        : names.size
          ? "Checking unread count"
          : "0 unread · Known workspaces";
      older?.remove();
      older = null;
      if (!complete) list.querySelector(".mail-empty")?.remove();
      message("Checking inbox");
      panes.hidden = false;
      if (!waiting && focus?.isConnected) focus.focus({ preventScroll: true });
      focus = undefined;
    },
    remove,
    update(change) {
      const doc = change.fragment ? new DOMParser().parseFromString(change.fragment, "text/html") : null;
      const active = document.activeElement;
      const action = active?.closest(".mail-action")?.id;
      const top = list.getBoundingClientRect().top;
      const anchor = list.scrollTop > 0 ? rows().find((row) => row.getBoundingClientRect().bottom > top) : undefined;
      const key = anchor?.querySelector(".mail-action").id;
      const offset = anchor?.getBoundingClientRect().top;
      const kept = new Map(rows().map((row) => [row.querySelector(".mail-action").id, row]));
      for (const row of doc?.querySelectorAll(".mail-row") ?? []) {
        const key = row.querySelector(".mail-action").id;
        const previous = kept.get(key);
        if (previous && previous.textContent === row.textContent && previous.dataset.new === row.dataset.new) continue;
        previous?.remove();
        kept.set(key, row);
      }
      let cursor = coverage.nextElementSibling;
      for (const entry of change.rows) {
        const key = id(entry);
        const row = kept.get(key);
        if (!row) continue;
        kept.delete(key);
        if (key === id({ workspace: selected ?? "", delivery })) row.setAttribute("aria-current", "true");
        if (cursor !== row) list.insertBefore(row, cursor);
        cursor = row.nextElementSibling;
      }
      for (const row of kept.values()) row.remove();
      let empty = list.querySelector(".mail-empty");
      if (!change.empty) empty?.remove();
      else if (!empty) {
        empty = document.createElement("p");
        empty.className = "mail-empty";
        empty.textContent = "No matching mail";
        coverage.after(empty);
      }
      if (change.older) {
        if (!older) {
          older = document.createElement("a");
          older.className = "mail-action";
          older.textContent = "Older";
          list.append(older);
        }
        older.href = change.older;
      } else {
        older?.remove();
        older = null;
      }
      countBadge(change.unread, change.warning);
      coverage.classList.toggle("warning", change.warning);
      coverage.querySelector('[role="status"]').textContent =
        change.unread === null
          ? "Coverage incomplete"
          : `${change.unread} unread ${change.warning ? "subtotal · Coverage incomplete" : "· Known workspaces"}`;
      if (change.workspace === selected && doc && delivery) updateDetail(doc);
      times();
      if (action && !active.isConnected) document.getElementById(action)?.focus({ preventScroll: true });
      if (key) {
        const node = document.getElementById(key)?.closest(".mail-row");
        if (node) list.scrollTop += node.getBoundingClientRect().top - offset;
      }
    },
    full(again) {
      const count = coverage.querySelector('[role="status"]');
      if (count.textContent === "Checking unread count") count.textContent = "Refresh for unread count";
      message("Not live · Workspace full. Automatic updates paused there.", again);
    },
    current() {
      panes.hidden = false;
      message("Live");
    },
    incomplete(again) {
      panes.hidden = false;
      message(waiting ? "Selection unconfirmed · Refresh needed" : "Coverage incomplete · Refresh needed", again);
    },
    fallback() {
      message("Not live · Refresh needed");
      const link = document.createElement("a");
      link.textContent = "Reload inbox";
      const target = new URL(scope);
      for (const key of ["in", "delivery", "everything", "history", "report"])
        if (params.has(key)) target.searchParams.set(key, params.get(key));
      link.href = target.href;
      status.append(" ", link);
    },
    stale(last, again) {
      message(last ? `Not live · Last current at ${last.toLocaleTimeString()}` : "Not live · Refresh needed", again);
    },
    clear,
  });
}
