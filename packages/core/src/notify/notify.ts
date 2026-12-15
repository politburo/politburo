/**
 * "Tell position X it has mail": a hint to a listener that may be waiting, so
 * it asks for its mail now rather than at its next turn.
 *
 * Only a hint. Receiving is pull-based: the mail is in storage, and the
 * listener's next receive call returns it whether or not a notice arrived. So
 * a notice may be lost, late or repeated, and the core never depends on one.
 * The core sends it after the transaction that stored the mail has committed,
 * so a listener that acts on it finds the mail.
 *
 * It resolves whether or not anyone is listening, and nothing comes back to
 * the core.
 */
export interface Notify {
  /** `position` is the id of the position whose mailbox has new mail. */
  mailWaiting(position: string): Promise<void>;
}

/**
 * The plain default, for a host that offers no way to reach a waiting
 * listener. It does nothing, and loses nothing: the listener finds the mail
 * when it next asks.
 */
export const silentNotify: Notify = {
  mailWaiting: () => Promise.resolve(),
};
