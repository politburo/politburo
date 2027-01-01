import { Delivery, type DeliveryState } from "../delivery/delivery.ts";
import type { StoredEvent } from "../event/event.ts";
import { load, parseEvent } from "../model/model.ts";
import type { PageHint, PageHints } from "../page-hints/page-hints.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Storage } from "../storage/storage.ts";
import { WorkspaceClosing } from "../workspace-closing/workspace-closing.ts";

/** Owned by one attempt. Handovers and acks omit the original parties,
 * so keep the model the decision already loaded instead of reading again. */
export class PageChanges {
  readonly #deliveries = new Map<string, DeliveryState>();
  readonly #changes = new Map<string, Set<PageHint["kind"]>>();
  loaded(id: string, model: unknown): void {
    if (model instanceof Delivery) this.#deliveries.set(id, model.state);
  }
  #add(person: string, kind: PageHint["kind"]): void {
    const kinds = this.#changes.get(person) ?? new Set<PageHint["kind"]>();
    kinds.add(kind);
    this.#changes.set(person, kinds);
  }

  #delivery(stored: StoredEvent): void {
    const event = parseEvent(Delivery, stored);
    switch (event.type) {
      case "DeliveryCreated": {
        const { sender, recipient } = event.payload;
        if (sender.kind === "person") this.#add(sender.person, "mail");
        if (recipient.kind === "person") this.#add(recipient.person, "mail");
        break;
      }
      case "DeliveryReturned": {
        const { sender } = event.payload;
        if (sender.kind === "person") this.#add(sender.person, "return");
        break;
      }
      case "DeliveryHandedOver":
      case "ReceiptAcked":
      case "ProcessingAcked": {
        const before = this.#deliveries.get(event.stream.id);
        if (!before || before.status === "absent") break;
        if (before.sender.kind === "person") this.#add(before.sender.person, "read");
        if (before.recipient.kind === "person") this.#add(before.recipient.person, "read");
        break;
      }
    }
  }

  async #workspace(storage: Storage): Promise<void> {
    await storage.transaction(async (tx) => {
      const rows = await tx.query("SELECT DISTINCT stream_id FROM events WHERE stream_kind = ?", [
        RoleBindings.streamKind,
      ]);
      for (const { stream_id } of rows) {
        if (typeof stream_id !== "string") throw new Error("Invalid role stream");
        const { model } = await load(tx, RoleBindings, stream_id);
        if (model.state.status === "bound")
          for (const binding of model.state.bindings) this.#add(binding.person, "access");
      }
    });
  }

  async committed(storage: Storage, host: PageHints, events: readonly StoredEvent[]): Promise<void> {
    for (const event of events) {
      if (event.stream.kind === Delivery.streamKind) this.#delivery(event);
      if (event.stream.kind === RoleBindings.streamKind) {
        const change = parseEvent(RoleBindings, event);
        if (change.type === "RoleReassigned") {
          this.#add(change.payload.from, "access");
          this.#add(change.payload.to, "access");
        } else this.#add(change.payload.person, "access");
      }
      if (event.stream.kind === WorkspaceClosing.streamKind) await this.#workspace(storage);
    }
    for (const [person, kinds] of this.#changes)
      for (const kind of kinds) {
        try {
          // Start each notification independently. The host owns its lifetime.
          void host.changed({ person, kind }).catch(() => undefined);
        } catch {
          // A missed hint must not suppress another reader's refresh.
        }
      }
  }
}
