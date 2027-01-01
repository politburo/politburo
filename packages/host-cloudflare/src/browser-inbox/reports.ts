import type { DeliveryId } from "@politburo/core";

export type Attempt = { readonly delivery: DeliveryId; readonly nonce: string };
export type Report = {
  readonly binding: string;
  readonly action: "receive" | "done";
  readonly failures: readonly Attempt[];
  readonly count: number;
};

// A confirmation carries no reply text, reference or form proof.
type Sent = {
  readonly action: "sent";
  readonly binding: string;
  readonly source: string;
  readonly id: string;
  readonly notice: string;
};

const lifetime = 5 * 60 * 1000;

// A redirect may outlive this object. Losing a report must never repeat a write.
export class InboxReports {
  readonly #entries = new Map<string, { readonly report: Report | Sent; readonly expires: number }>();

  save(report: Report | Sent): string {
    if (report.action !== "sent" && (report.count > 51 || report.failures.length > report.count))
      throw new Error("Invalid receipt report");
    const id = crypto.randomUUID();
    const oldest = this.#entries.keys().next();
    if (this.#entries.size >= 64 && !oldest.done) this.#entries.delete(oldest.value);
    this.#entries.set(id, { report, expires: Date.now() + lifetime });
    return id;
  }

  read(id: string, binding: string): Report | undefined {
    const report = this.#read(id, binding);
    return report?.action === "sent" ? undefined : report;
  }

  sent(id: string, binding: string): Sent | undefined {
    const report = this.#read(id, binding);
    return report?.action === "sent" ? report : undefined;
  }

  #read(id: string, binding: string): Report | Sent | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (Date.now() >= entry.expires) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry.report.binding === binding ? entry.report : undefined;
  }
}
