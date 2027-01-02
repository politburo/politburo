// Isolated adapter. The host supplies the row renderer and the selected
// workspace. No script is installed on an ordinary inbox page.
export function liveView({ list, render, status, retry, newer, selected, clearSelection, capture, restore }) {
  let saved;
  let reading;
  const rows = new Map();
  const key = ({ workspace, delivery }) => JSON.stringify([workspace, delivery]);
  const bottom = () => list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
  function follow() {
    list.scrollTop = list.scrollHeight;
    newer.hidden = true;
  }
  newer.onclick = follow;
  function remove(name) {
    for (const [id, row] of rows)
      if (row.workspace === name) {
        row.node.remove();
        rows.delete(id);
      }
    if (reading?.workspace === name) reading = undefined;
    if (saved?.workspace === name) saved = undefined;
    if (selected() === name) clearSelection();
  }
  return {
    suspend() {
      const workspace = selected();
      if (workspace) saved = { workspace, selection: capture() };
      if (rows.size) {
        const top = list.getBoundingClientRect().top;
        const anchor = Array.from(list.children).find((node) => node.getBoundingClientRect().bottom > top);
        const id = Array.from(rows).find(([, row]) => row.node === anchor)?.[0];
        reading = {
          workspace: rows.get(id)?.workspace,
          id,
          offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
          following: bottom(),
        };
      }
      clearSelection();
      rows.clear();
      list.replaceChildren();
      newer.hidden = true;
      retry.hidden = true;
      status.textContent = "Not live · Checking inbox";
    },
    scope(names, same, complete) {
      if (
        !same ||
        Array.from(rows.values()).some((row) => !names.has(row.workspace)) ||
        (selected() && !names.has(selected()))
      )
        this.suspend();
      if (!same || (complete && reading && !names.has(reading.workspace))) reading = undefined;
      if (!same || (complete && saved && !names.has(saved.workspace))) saved = undefined;
    },
    remove,
    update(change) {
      const wasFollowing = bottom();
      const focused = document.activeElement;
      const top = list.getBoundingClientRect().top;
      const anchor = Array.from(list.children).find((node) => node.getBoundingClientRect().bottom > top);
      const previous = anchor?.getBoundingClientRect().top;
      const visible = new Set(change.rows.map(key));
      for (const [id, row] of rows)
        if (!visible.has(id)) {
          row.node.remove();
          rows.delete(id);
        }
      let added = false;
      for (const entry of change.entries) {
        const id = key(entry);
        if (!visible.has(id)) continue;
        const old = rows.get(id);
        if (!old) added = true;
        rows.set(id, { workspace: entry.workspace, node: render(entry, old?.node) });
      }
      // The isolated conversation shows oldest first. Keying by workspace
      // and delivery lets existing focused actions survive a new arrival.
      let next = list.firstElementChild;
      for (const item of [...change.rows].reverse()) {
        const node = rows.get(key(item))?.node;
        if (!node) continue;
        if (next !== node) list.insertBefore(node, next);
        next = node.nextElementSibling;
      }
      if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
      if (wasFollowing) follow();
      else {
        if (anchor?.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - previous;
        if (added) newer.hidden = false;
      }
      if (reading && change.workspace === reading.workspace) {
        const place = rows.get(reading.id)?.node;
        if (!reading.following && place) list.scrollTop += place.getBoundingClientRect().top - top - reading.offset;
        reading = undefined;
      }
      if (saved && change.workspace === saved.workspace && !change.removed) {
        if (!selected()) restore(saved.selection);
        saved = undefined;
      }
    },
    incomplete(again) {
      status.textContent = "Coverage incomplete · Refresh needed";
      retry.hidden = false;
      retry.onclick = again;
    },
    full(again) {
      const text = "Not live · Workspace full. Automatic updates paused there.";
      if (status.textContent !== text) status.textContent = text;
      retry.hidden = false;
      retry.onclick = again;
    },
    current() {
      if (status.textContent !== "Live") status.textContent = "Live";
      retry.hidden = true;
    },
    stale(last, again) {
      status.textContent = last
        ? `Not live · Last current at ${last.toLocaleTimeString()}`
        : "Not live · Refresh needed";
      retry.hidden = false;
      retry.onclick = again;
    },
    clear() {
      reading = undefined;
      saved = undefined;
      rows.clear();
      list.replaceChildren();
      clearSelection();
      status.textContent = "Sign in to continue";
      retry.hidden = true;
      newer.hidden = true;
    },
  };
}
