const localClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// Keep the short UTC fallback until the browser can show the same instant locally.
for (const label of document.querySelectorAll("[data-updated]")) {
  const stamp = new Date(label.dataset.updated);
  label.textContent = `Updated ${localClock.format(stamp)}`;
}

// Browser Back can hide the focused sidebar without focusing the link that opened it.
// Leave an explicit fragment destination or a reader's new focus alone.
window.addEventListener("hashchange", (event) => {
  if (new URL(event.oldURL).hash !== "#sidebar" || location.hash === "#sidebar") return;
  const active = document.activeElement;
  if (active && active !== document.body && active.getClientRects().length) return;
  for (const link of document.querySelectorAll(".frame-menu")) {
    if (link.getClientRects().length) link.focus({ preventScroll: true });
  }
});

// Only filter names already rendered. No workspace opens and no query leaves the page.
function setupFind(bar) {
  const box = bar.querySelector("input");
  const empty = bar.querySelector("[role=status]");
  const navigation = bar.nextElementSibling;
  const branches = [...navigation.querySelectorAll("details[data-branch]")];
  let before;
  function filter() {
    const query = box.value.trim().toLowerCase();
    const matches = (name) => name.toLowerCase().includes(query);
    if (query && !before) before = branches.map((branch) => branch.open);
    let any = false;
    for (const link of navigation.querySelectorAll(".mail-teams a")) {
      link.hidden = !matches(link.textContent);
      if (!link.hidden) any = true;
    }
    function visit(item, inherited) {
      const match = inherited || matches(item.dataset.find);
      let shown = match;
      for (const child of item.querySelectorAll(":scope > ul > li, :scope > details > ul > li")) {
        if (visit(child, match)) shown = true;
      }
      item.hidden = !shown;
      const branch = item.querySelector(":scope > details");
      if (branch && query && shown) branch.open = true;
      return shown;
    }
    for (const root of navigation.querySelectorAll("nav > ul > li")) {
      if (visit(root, false)) any = true;
    }
    if (!query && before) {
      branches.forEach((branch, i) => {
        branch.open = before[i];
      });
      before = undefined;
    }
    empty.hidden = !query || any;
  }
  box.addEventListener("input", filter);
  if (!branches.length) {
    new MutationObserver(filter).observe(navigation, { childList: true, subtree: true });
  }
  bar.hidden = false;
  if (box.value) filter();
}
for (const bar of document.querySelectorAll(".frame-tools[hidden]")) setupFind(bar);
