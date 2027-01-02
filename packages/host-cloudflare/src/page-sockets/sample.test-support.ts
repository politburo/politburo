function counts() {
  return {
    instances: 0,
    events: 0,
    alarms: 0,
    closes: 0,
    requests: 0,
    storage: 0,
    nested: 0,
    sql: 0,
    read: 0,
    written: 0,
    ms: 0,
  };
}
type Counts = ReturnType<typeof counts>;
type Cursor = SqlStorageCursor<Record<string, SqlStorageValue>>;

// Only installed during the opt-in local run. Wrap each fresh instance on
// its first entry, so an eviction cannot silently lose the SQL counters.
export function instrument(
  workspace: object,
  directory: object,
): { flush: () => void; finish: () => void; take: () => Record<string, Counts> } {
  const seen = new WeakSet<object>();
  const undo: (() => void)[] = [];
  const data = new Map<string, Counts>();
  const cursors: [Counts, Cursor][] = [];
  function count(key: string) {
    let c = data.get(key);
    if (!c) {
      c = counts();
      data.set(key, c);
    }
    return c;
  }
  function wrap(target: object, key: string, wrapper: (self: object, run: () => unknown, args: unknown[]) => unknown) {
    const original = Reflect.get(target, key);
    if (typeof original !== "function") return;
    const before = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, {
      configurable: true,
      value: function (this: object, ...args: unknown[]) {
        return wrapper(this, () => Reflect.apply(original, this, args), args);
      },
    });
    if (before) undo.push(() => Object.defineProperty(target, key, before));
  }
  const metered = new WeakSet<object>();
  // A transaction can retry with a fresh handle. Count the outer call once
  // and every operation on each handle, even across a sample boundary.
  function meter(target: object, name: string, nested: boolean) {
    if (metered.has(target)) return;
    metered.add(target);
    for (const op of [
      "get",
      "put",
      "delete",
      "getAlarm",
      "setAlarm",
      "deleteAlarm",
      "transaction",
      "transactionSync",
      "list",
      "rollback",
    ]) {
      wrap(target, op, (_, execute, args) => {
        const current = count(name);
        current.storage++;
        if (nested) current.nested++;
        const work = args[0];
        if (op === "transaction" && typeof work === "function") {
          args[0] = function (this: unknown, handle: object) {
            meter(handle, name, true);
            return Reflect.apply(work, this, [handle]);
          };
        }
        return execute();
      });
    }
  }
  function install(proto: object, group: (state: DurableObjectState) => string) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor" || typeof Object.getOwnPropertyDescriptor(proto, key)?.value !== "function") continue;
      wrap(proto, key, (self, run) => {
        const state: DurableObjectState = Reflect.get(self, "ctx");
        const name = group(state);
        const c = count(name);
        if (!seen.has(self)) {
          seen.add(self);
          c.instances++;
          const sql = state.storage.sql;
          const exec = sql.exec.bind(sql);
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (statement: string, ...bindings: unknown[]) => {
              const cursor = exec(statement, ...bindings);
              cursors.push([count(name), cursor]);
              return cursor;
            },
          });
          meter(state.storage, name, false);
        }
        c.events++;
        if (key === "alarm") c.alarms++;
        if (key === "fetch") c.requests++;
        if (key === "webSocketClose") c.closes++;
        const start = performance.now();
        const result = run();
        if (result instanceof Promise)
          return result.finally(() => {
            c.ms += performance.now() - start;
          });
        c.ms += performance.now() - start;
        return result;
      });
    }
  }
  install(workspace, (state) => state.id.name?.split("-").slice(0, 3).join("-") ?? "unknown");
  install(directory, () => "directory");
  function flush() {
    for (const [c, cursor] of cursors) {
      c.sql++;
      c.read += cursor.rowsRead;
      c.written += cursor.rowsWritten;
    }
    cursors.length = 0;
  }
  return {
    flush,
    finish: () => {
      for (const restore of undo.reverse()) restore();
    },
    take: () => {
      flush();
      const result = Object.fromEntries(data);
      data.clear();
      return result;
    },
  };
}
