/** Identify the viewer and workspace. No sender or message content belongs in a notice. */
export type PushNotice = { readonly person: string; readonly workspace: string };

/**
 * Ask the host to notify a viewer after commit and eligibility checks.
 * A notice grants no access and cannot acknowledge mail. Hosts without
 * push use silentPushNotices or omit this part.
 */
export interface PushNotices {
  send(notice: PushNotice): Promise<void>;
}

export const silentPushNotices: PushNotices = {
  send: async () => {},
};
