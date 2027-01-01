/** One intended reader in this workspace and the reason to read again. */
export type PageHint = {
  readonly person: string;
  readonly kind: "mail" | "return" | "read" | "access";
};

/**
 * Tell the host after commit that a person's page may have changed.
 * A hint can be lost, late or repeated. It carries no message or authority.
 * The host checks access before routing it and again on the next read.
 * The core starts delivery without waiting. The host owns any asynchronous
 * work and resolves without an answer even when no page is listening.
 */
export interface PageHints {
  changed(hint: PageHint): Promise<void>;
}

/** A host without live pages leaves the next refresh to the reader. */
export const silentPageHints: PageHints = {
  changed: () => Promise.resolve(),
};
