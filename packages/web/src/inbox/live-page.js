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
    if (value && ["workspace", "topology", "before", "segment", "combined"].includes(key))
      scope.searchParams.append(key, value);
  const selected = params.get("in");
  const delivery = params.get("delivery");
  const list = root.querySelector(".mail-list");
  const panes = root.querySelector(".mail-panes");
  const navigation = root.querySelector(".frame-navigation");
  const badge = root.querySelector(".frame-count");
  function showCount(unread, partial) {
    const count = formatUnread(unread, partial);
    badge.hidden = !count.badge;
    badge.textContent = count.badge;
    badge.title = partial ? "Unread subtotal" : "Unread";
    root.querySelector("[data-badge-label]").textContent = count.badgeLabel;
    const phone = root.querySelector(".mail-phone-count");
    if (phone) {
      phone.hidden = !count.badge;
      phone.querySelector("[data-phone-badge]").textContent = count.badge;
      phone.querySelector(".spoken-count").textContent = count.badgeLabel;
    }
    const filter = coverage.querySelector("[data-filter]");
    const notice = coverage.querySelector("[data-count]");
    coverage.hidden = !partial && !filter;
    coverage.classList.toggle("warning", partial);
    notice.hidden = !partial;
    notice.textContent = partial ? "Some workspaces haven’t answered" : "";
    coverage.querySelector("[data-retry]").hidden = !partial;
    const clear = coverage.querySelector("[data-clear]");
    if (clear) clear.hidden = partial;
    const filterClear = root.querySelector("[data-filter-clear]");
    if (filterClear) filterClear.hidden = !partial;
  }
  const bar = root.querySelector(".live-state");
  const status = bar.querySelector("#status");
  const retry = bar.querySelector("[data-live-retry]");
  const newer = root.querySelector("[data-newer]");
  const coverage = list.querySelector(".coverage");
  const picker = root.querySelector('[name="workspace"]');
  let detail = root.querySelector(".mail-detail");
  const filterLabel = coverage.querySelector("[data-filter]")?.textContent;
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
  let suspendedAnchor;
  function listAnchor() {
    if (list.scrollTop <= 0) return;
    const top = list.getBoundingClientRect().top;
    const row = rows().find((item) => item.getBoundingClientRect().bottom > top);
    if (row) return { key: row.querySelector(".mail-action").id, offset: row.getBoundingClientRect().top };
  }
  function restoreAnchor(anchor) {
    if (!anchor) return;
    const row = document.getElementById(anchor.key)?.closest(".mail-row");
    if (row) list.scrollTop += row.getBoundingClientRect().top - anchor.offset;
  }
  const workspaceOf = (row) =>
    new URL(row.querySelector("form")?.action ?? row.querySelector("a").href).searchParams.get("in");
  const atFoot = () => detail && detail.scrollHeight - detail.scrollTop - detail.clientHeight <= 3;
  newer.onclick = () => {
    if (detail) detail.scrollTop = detail.scrollHeight;
    if (pendingDetail) {
      const doc = pendingDetail;
      pendingDetail = undefined;
      updateDetail(doc, true);
      times();
    }
    showNewer(Boolean(pendingDetail));
    if (!pendingDetail && detail) {
      const latest = Array.from(detail.querySelectorAll(".thread-item article")).at(-1);
      if (latest) {
        latest.tabIndex = -1;
        latest.focus({ preventScroll: true });
      }
      detail.scrollTop = detail.scrollHeight;
    }
  };
  function showNewer(visible) {
    const follow = visible && atFoot();
    if (visible && detail && !detail.contains(newer)) {
      const editor = detail.querySelector(".composer");
      if (editor) editor.before(newer);
      else detail.append(newer);
    }
    if (newer.hidden === !visible) return;
    const scroll = list.scrollTop;
    newer.hidden = !visible;
    if (follow) detail.scrollTop = detail.scrollHeight;
    restoreList(scroll);
  }
  function message(text, again, quiet = false) {
    const scroll = list.scrollTop;
    bar.toggleAttribute("data-quiet", quiet);
    if (status.textContent !== text) status.textContent = text;
    const freshness = root.querySelector("[data-freshness]");
    if (freshness) freshness.textContent = text;
    bar.hidden = false;
    retry.hidden = !again;
    const refresh = coverage.querySelector("[data-retry]");
    if (refresh) refresh.textContent = again ? "Refresh" : "Retry";
    retry.onclick = again ?? null;
    restoreList(scroll);
  }
  function restoreList(scroll) {
    // When the notice shrinks, the taller list can clamp the old scroll
    // position. Keep only the space needed to hold the last rows still.
    list.style.paddingBottom = "";
    const missing = scroll - list.scrollTop;
    if (missing > 0) {
      // Leave a pixel for fractional row heights when text wraps.
      list.style.paddingBottom = `${missing + 1}px`;
      list.scrollTop = scroll;
    }
  }
  function clear() {
    pendingDetail = undefined;
    panes.hidden = true;
    panes.replaceChildren();
    document.title = "Inbox";
    showNewer(false);
    detail = null;
    message("Sign in to continue");
  }
  function teams(names) {
    let nav = navigation.querySelector(".mail-teams");
    if (!names.size) {
      nav?.remove();
      return;
    }
    if (!nav) {
      nav = document.createElement("nav");
      nav.className = "mail-teams";
      nav.setAttribute("aria-label", "Workspace teams");
      navigation.append(nav);
    }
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
  function showDetail(shown) {
    root.dataset.selected = shown ? "yes" : "no";
    root.querySelector(".frame-brand a").hash = shown ? "detail-menu" : "menu";
  }
  function showEmpty(shown) {
    let empty = list.querySelector(".mail-empty");
    if (!shown) empty?.remove();
    else {
      if (!empty) {
        empty = document.createElement("p");
        empty.className = "mail-empty";
        empty.setAttribute("role", "status");
        coverage.after(empty);
      }
      const filtered = ["workspace", "topology", "before", "combined"].some((key) => scope.searchParams.has(key));
      empty.textContent = emptyInbox(filtered, scope.searchParams.get("segment") === "done");
    }
  }
  function remove(name) {
    const filter = coverage.querySelector("[data-filter]");
    if (filter && name === scope.searchParams.get("workspace")) filter.textContent = "Filtered inbox";
    for (const link of navigation.querySelectorAll(".mail-teams a")) if (link.textContent === name) link.remove();
    if (!navigation.querySelector(".mail-teams a")) navigation.querySelector(".mail-teams")?.remove();
    for (const row of rows()) if (workspaceOf(row) === name) row.remove();
    for (const option of Array.from(picker.options)) if (option.value === name) option.remove();
    if (name === selected && detail) {
      pendingDetail = undefined;
      detail.remove();
      detail = null;
      showDetail(false);
      document.title = "Inbox";
      showNewer(false);
    }
  }
  function updateDetail(doc, requested = false) {
    // A deferred document belongs to precisely one checked revision.
    // Discard it even if the latest selection has become unavailable.
    pendingDetail = undefined;
    if (!detail) return;
    const next = doc.querySelector(".mail-detail");
    if (!next) {
      showNewer(false);
      detail.replaceChildren();
      detail.textContent = "This message is unavailable.";
      document.title = "Inbox";
      return;
    }
    const composer = detail.querySelector(".composer");
    const focused = detail.contains(document.activeElement) ? document.activeElement : null;
    if (
      // An explicit catch-up keeps the editor mounted, including its
      // reference field. Never replace an open message disclosure.
      detail.querySelector(requested ? "details[open]:not(.composer details)" : "details[open]") ||
      (focused && focused !== newer && !composer?.contains(focused) && focused.id !== "message")
    ) {
      pendingDetail = doc;
      showNewer(true);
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
      const receipt = thread.querySelector(".thread-bar form[data-receipt]");
      if (receipt) {
        replacement.querySelector(".thread-bar form[data-receipt]")?.remove();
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
        for (const child of Array.from(thread.children)) if (child !== composer && child !== newer) child.remove();
        thread.prepend(...replacement.children);
      } else if (!composer) detail.replaceChildren(...next.children);
      if ((added && !following) || !newer.hidden) showNewer(true);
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
      if (!panes.hidden) suspendedAnchor = listAnchor();
      if (root.contains(document.activeElement)) focus = document.activeElement;
      pendingDetail = undefined;
      panes.hidden = true;
      document.title = "Inbox";
      // The hidden pane already conceals the pill. Preserve its visibility
      // and focus target across the scope check, never the old response.
      message("Not live · Checking inbox", undefined, true);
    },
    scope(names, same, complete) {
      if (!same) {
        clear();
        location.replace(scope.href);
        return false;
      }
      const anchor = panes.hidden ? suspendedAnchor : listAnchor();
      suspendedAnchor = undefined;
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
      showDetail(detail && !waiting);
      // Counts, unconfirmed labels and paging links belong to the old scope.
      const filter = coverage.querySelector("[data-filter]");
      if (filter && scope.searchParams.has("workspace")) {
        filter.textContent = names.has(scope.searchParams.get("workspace")) ? filterLabel : "Filtered inbox";
      }
      // The live strip owns checking and capacity notices. Inserting a
      // second line above a scrolled row would move it on reconnect.
      showCount(complete && !names.size ? 0 : null, !complete);
      older?.remove();
      older = null;
      if (!complete || !names.size) showEmpty(complete && !names.size);
      message("Checking inbox", undefined, true);
      panes.hidden = false;
      restoreAnchor(anchor);
      if (!waiting && focus?.isConnected) focus.focus({ preventScroll: true });
      focus = undefined;
    },
    remove,
    update(change) {
      const doc = change.fragment ? new DOMParser().parseFromString(change.fragment, "text/html") : null;
      const active = document.activeElement;
      const action = active?.closest(".mail-action")?.id;
      const anchor = listAnchor();
      const kept = new Map(rows().map((row) => [row.querySelector(".mail-action").id, row]));
      for (const row of doc?.querySelectorAll(".mail-row") ?? []) {
        const key = row.querySelector(".mail-action").id;
        const previous = kept.get(key);
        if (
          previous &&
          previous.textContent === row.textContent &&
          previous.dataset.new === row.dataset.new &&
          previous.querySelector(".mail-listener")?.dataset.listening ===
            row.querySelector(".mail-listener")?.dataset.listening &&
          previous.querySelector(".mail-avatar")?.dataset.roleColour ===
            row.querySelector(".mail-avatar")?.dataset.roleColour
        )
          continue;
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
      showEmpty(change.empty);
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
      showCount(change.unread, change.warning);
      if (change.workspace === selected && doc && delivery) updateDetail(doc);
      times();
      if (action && !active.isConnected) document.getElementById(action)?.focus({ preventScroll: true });
      restoreAnchor(anchor);
    },
    full(again) {
      message("Not live · Workspace full. Automatic updates paused there.", again);
    },
    current() {
      panes.hidden = false;
      message("Live", undefined, true);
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
