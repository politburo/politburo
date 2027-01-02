// Install inside the isolated browser. Only the requested workspace refuses.
export function fillWorkspace(path: string): void {
  const Ordinary = WebSocket;
  let attempts = 0;
  class Capacity {
    protocol = "inbox-full";
    onopen: ((event: Event) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    constructor() {
      document.documentElement.dataset.attempts = String(++attempts);
      queueMicrotask(() => {
        this.onopen?.(new Event("open"));
        this.onclose?.(new CloseEvent("close", { code: 4429 }));
      });
    }
    close() {}
  }
  Object.defineProperty(window, "WebSocket", {
    configurable: true,
    value: function socket(url: URL, protocols?: string[]) {
      if (url.pathname === path && protocols?.join(",") === "inbox-live,inbox-full") return new Capacity();
      return new Ordinary(url, protocols);
    },
  });
  document.addEventListener("available", () => Object.defineProperty(window, "WebSocket", { value: Ordinary }), {
    once: true,
  });
}
