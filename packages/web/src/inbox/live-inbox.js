// The caller owns rendering and supplies the scope of this tab.
export function followInbox(scope, view) {
  let active;
  let retry;
  let delay = 1000;
  let last;
  let continuity = view.continuity;
  let ended = false;
  let away = false;
  // A new scope read (including after a hidden tab) must not shorten the
  // wait for an address whose workspace has no slot for this page.
  const cooldown = 5 * 60 * 1000;
  const nextAttempt = new Map();

  function stop() {
    clearTimeout(retry);
    const old = active;
    active = undefined;
    if (!old) return;
    old.controller.abort();
    for (const timer of old.deadlines) clearTimeout(timer);
    for (const { timer } of old.full.values()) clearTimeout(timer);
    for (const socket of old.sockets) socket.close();
  }

  function current(run) {
    return run === active && !document.hidden && !away && !ended;
  }

  function disconnect(run, status, opening = false) {
    if (!current(run)) return;
    stop();
    if (status === 403) {
      continuity = undefined;
      last = undefined;
      view.clear();
      view.stale(last, restartNow);
      return;
    }
    if (status === 401) {
      ended = true;
      view.clear();
      return;
    }
    if (status === 409 && opening && view.fallback) {
      view.fallback();
      return;
    }
    view.stale(last, restartNow);
    if (status === 409) return;
    retry = setTimeout(start, delay * (0.5 + Math.random() / 2));
    delay = Math.min(delay * 2, 30000);
  }

  function local(address) {
    const url = new URL(address, location.origin);
    if (url.origin !== location.origin || url.username || url.password) throw new Error("Foreign address");
    return url;
  }

  async function read(run, url, body) {
    const response = await fetch(local(url), {
      method: body ? "POST" : "GET",
      body,
      mode: "same-origin",
      redirect: "error",
      credentials: "same-origin",
      cache: "no-store",
      signal: run.controller.signal,
    });
    if (!response.ok) {
      disconnect(run, response.status, !body);
      return;
    }
    return response.json();
  }

  // All workspaces share the current form. A hint while a read is in
  // flight queues one more read even when the same workspace is active.
  async function drain(run) {
    if (run.reading) return;
    run.reading = true;
    try {
      while (current(run) && run.pending.size) {
        // Other upgrades can finish first. Keep their hints queued until
        // the selected workspace has subscribed and can be checked.
        const name = run.first ?? run.pending.values().next().value;
        if (!run.pending.has(name)) return;
        run.first = undefined;
        run.pending.delete(name);
        const parent = run.form;
        const result = await read(
          run,
          run.refresh,
          new URLSearchParams({ ...parent, workspace: name, ...view.detail?.(name) }),
        );
        if (!current(run)) return;
        if (
          result.workspace !== name ||
          result.parent !== parent.revision ||
          result.parentProof !== parent.csrf ||
          result.form.page !== parent.page ||
          !Number.isSafeInteger(result.form.revision) ||
          result.form.revision !== parent.revision + 1
        ) {
          disconnect(run, 409);
          return;
        }
        run.form = result.form;
        if (result.removed) {
          run.pending.delete(name);
          const group = run.groups.get(name);
          group?.names.delete(name);
          if (group && !group.names.size) {
            run.sockets.delete(group.socket);
            group.socket.close();
          }
          run.groups.delete(name);
          view.remove(name);
        }
        run.incomplete = run.partial || result.warning || result.refresh;
        view.update(result);
        run.waiting.delete(name);
      }
      if (current(run) && !run.timedOut && !run.waiting.size && !run.connecting && !run.queue.length) {
        if (run.incomplete) {
          view.incomplete(restartNow);
          return;
        }
        delay = 1000;
        last = new Date();
        view.current();
      }
    } catch {
      disconnect(run);
    } finally {
      run.reading = false;
    }
  }

  function hint(run, names, name) {
    if (!current(run) || !names.has(name)) return;
    run.pending.add(name);
    void drain(run);
  }

  function retryFull(run, addresses) {
    if (!current(run)) return;
    for (const address of addresses) {
      const held = run.full.get(address);
      if (!held) continue;
      clearTimeout(held.timer);
      run.full.delete(address);
      run.queue.push({ address, names: held.names });
    }
    connect(run);
  }

  function pause(run, address, names, wait) {
    if (names.has(run.first)) run.first = undefined;
    const timer = setTimeout(() => retryFull(run, [address]), Math.ceil(wait));
    run.full.set(address, { names, timer });
    view.full(() => {
      if (!current(run)) return;
      if (run.timedOut) restartNow();
      else retryFull(run, run.full.keys());
    });
  }

  function connect(run) {
    while (current(run) && run.connecting < 4 && run.queue.length) {
      const { address, names } = run.queue.shift();
      const url = local(address);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      if (nextAttempt.has(address)) nextAttempt.set(address, performance.now() + cooldown);
      const socket = run.reportsCapacity ? new WebSocket(url, ["inbox-live", "inbox-full"]) : new WebSocket(url);
      run.sockets.add(socket);
      for (const name of names) run.groups.set(name, { names, socket });
      run.connecting++;
      // A stalled upgrade must not block the other workspaces. Only the
      // pending handshake has a deadline. Quiet open sockets have no timer.
      const deadline = setTimeout(() => {
        if (!current(run) || !run.sockets.delete(socket)) return;
        run.deadlines.delete(deadline);
        run.connecting--;
        run.timedOut = true;
        if (names.has(run.first)) run.first = undefined;
        for (const name of names) {
          run.groups.delete(name);
          run.pending.delete(name);
        }
        socket.close();
        view.stale(last, restartNow);
        connect(run);
        void drain(run);
      }, 10000);
      run.deadlines.add(deadline);
      socket.onopen = () => {
        if (!current(run) || !run.sockets.has(socket)) return;
        // This upgrade carries only a close. Never start a catch-up read
        // or count it as a subscription, even for a single-workspace page.
        if (socket.protocol === "inbox-full") return;
        nextAttempt.delete(address);
        clearTimeout(deadline);
        run.deadlines.delete(deadline);
        run.connecting--;
        for (const name of names) hint(run, names, name);
        connect(run);
        void drain(run);
      };
      socket.onmessage = ({ data }) => {
        if (!current(run) || !run.sockets.has(socket)) return;
        if (socket.protocol === "inbox-full") return;
        if (data === "changed" && names.size === 1) hint(run, names, names.values().next().value);
        else {
          try {
            hint(run, names, JSON.parse(data).workspace);
          } catch {
            // A frame cannot introduce a workspace outside this subscription.
          }
        }
      };
      socket.onclose = ({ code }) => {
        if (!current(run) || !run.sockets.has(socket)) return;
        if (code === 4429 && socket.protocol === "inbox-full") {
          clearTimeout(deadline);
          run.deadlines.delete(deadline);
          run.sockets.delete(socket);
          run.connecting--;
          for (const name of names) run.groups.delete(name);
          nextAttempt.set(address, performance.now() + cooldown);
          pause(run, address, names, cooldown);
          connect(run);
          void drain(run);
          return;
        }
        if (code === 1008) for (const name of names) view.remove(name);
        disconnect(run);
      };
    }
  }

  // Only an explicit Retry can bypass a capacity deadline. Keep it until
  // the socket opens, in case this attempt is interrupted or fails.
  function restartNow() {
    void start(true);
  }

  async function start(manual = false) {
    stop();
    if (ended || document.hidden || away) return;
    const run = {
      controller: new AbortController(),
      pending: new Set(),
      waiting: new Set(),
      groups: new Map(),
      full: new Map(),
      sockets: new Set(),
      queue: [],
      connecting: 0,
      deadlines: new Set(),
      timedOut: false,
    };
    active = run;
    try {
      const target = local(scope);
      target.searchParams.set("live", "open");
      const initial = await read(run, target);
      if (!current(run)) return;
      run.reportsCapacity = initial.reportsCapacity === true;
      run.refresh = local(initial.refresh);
      run.form = initial.form;
      const addresses = new Map();
      for (const { address, workspace } of initial.sockets) {
        const href = local(address).href;
        const names = addresses.get(href) ?? new Set();
        names.add(workspace);
        addresses.set(href, names);
        run.waiting.add(workspace);
      }
      run.partial = initial.coverage !== "known";
      run.incomplete = run.partial;
      const same = typeof continuity === "string" && continuity.length > 0 && continuity === initial.continuity;
      if (!same) last = undefined;
      continuity = initial.continuity;
      if (view.scope(new Set(run.waiting), same, !run.incomplete, initial) === false) {
        stop();
        return;
      }
      for (const [address, names] of addresses) {
        const remaining = (nextAttempt.get(address) ?? 0) - performance.now();
        if (!manual && remaining > 0) pause(run, address, names, remaining);
        else if (names.has(view.selected)) {
          run.first = view.selected;
          run.queue.unshift({ address, names });
        } else run.queue.push({ address, names });
      }
      connect(run);
      void drain(run);
    } catch {
      disconnect(run);
    }
  }

  function visibility() {
    if (document.hidden) {
      stop();
      if (!ended) view.suspend();
    } else void start();
  }
  function leave(event) {
    away = true;
    stop();
    if (event.persisted && !ended) view.suspend();
    else view.clear();
  }
  function restore(event) {
    if (!event.persisted) return;
    away = false;
    void start();
  }
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", restore);
  visibility();
  return () => {
    ended = true;
    stop();
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", leave);
    window.removeEventListener("pageshow", restore);
  };
}
