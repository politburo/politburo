// Isolated adapter. The host supplies the row renderer and the selected
// workspace. No script is installed on an ordinary inbox page.
export function liveView({ list, render, status, retry, newer, selected, clearSelection }) {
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
    if (selected() === name) clearSelection();
  }
  return {
    scope(names) {
      const current = selected();
      if (current && !names.has(current)) clearSelection();
      for (const row of rows.values()) if (!names.has(row.workspace)) remove(row.workspace);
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
      status.textContent = change.warning ? "Coverage incomplete" : "";
    },
    current(at) {
      if (status.textContent !== "Coverage incomplete") status.textContent = `Current at ${at.toLocaleTimeString()}`;
      retry.hidden = true;
    },
    stale(last, again) {
      status.textContent = last ? `Last current at ${last.toLocaleTimeString()}` : "Refresh needed";
      retry.hidden = false;
      retry.onclick = again;
    },
    clear() {
      rows.clear();
      list.replaceChildren();
      clearSelection();
      status.textContent = "Sign in to continue";
      retry.hidden = true;
      newer.hidden = true;
    },
  };
}
