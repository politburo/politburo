import type { DeliveryId } from "@politburo/core";

export type Attempt = { readonly delivery: DeliveryId; readonly nonce: string };
export type Report = {
  readonly binding: string;
  readonly action: "receive" | "done";
  readonly failures: readonly Attempt[];
  readonly count: number;
};

const lifetime = 5 * 60 * 1000;

// A redirect may outlive this object. Losing a report must never repeat a write.
export class InboxReports {
  readonly #entries = new Map<string, { readonly report: Report; readonly expires: number }>();

  save(report: Report): string {
    if (report.count > 51 || report.failures.length > report.count) throw new Error("Invalid receipt report");
    const id = crypto.randomUUID();
    const oldest = this.#entries.keys().next();
    if (this.#entries.size >= 64 && !oldest.done) this.#entries.delete(oldest.value);
    this.#entries.set(id, { report, expires: Date.now() + lifetime });
    return id;
  }

  read(id: string, binding: string): Report | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (Date.now() >= entry.expires) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry.report.binding === binding ? entry.report : undefined;
  }
}
