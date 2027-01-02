import { type Secret, standingInvitePattern, visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { Body } from "./text.tsx";
export type ReplyView = {
  readonly state: "write" | "invalid" | "reference" | "refused" | "pending" | "retry" | "sent";
  readonly label: string;
  readonly command: string;
  readonly csrf: Secret<string>;
  readonly id: string;
  readonly draft: string;
  readonly previous: string;
  readonly notice: string;
  readonly kind: "inform" | "direct";
  readonly body: string;
  readonly reference: string;
  readonly fresh: boolean;
  readonly readOnly?: boolean;
  readonly action?: string;
};
export function Reply({
  model: m,
  send,
  recipient,
  colour,
}: {
  readonly model: ReplyView;
  readonly recipient?: string;
  readonly colour?: number | undefined;
  readonly send?: { direct: boolean };
}): JSX.Element {
  if (m.readOnly)
    return (
      <section
        class="composer reply-result"
        data-controller="reply"
        data-state={m.state}
        data-id={m.id}
        data-draft={m.draft}
      >
        <p class={m.state === "sent" ? "reply-receipt" : "reply-error"} role="status">
          {m.notice}
        </p>
        {m.body && (
          <div class="reply-pending">
            <div class="own-message bubble">
              <Body text={m.body} />
            </div>
          </div>
        )}
      </section>
    );
  const pending = m.state === "pending" || m.state === "retry";
  const invalid = m.state === "reference";
  const label = visibleLine(`${send ? "Message" : "Reply"} to ${m.label}`);
  return (
    <form
      class="composer"
      method="post"
      action={m.action ?? "/workspaces?reply=1"}
      data-controller="reply"
      data-draft={m.draft}
      data-state={m.state}
      data-id={m.id}
      data-previous={m.previous}
      data-blocked={standingInvitePattern}
      data-action="input->reply#save submit->reply#submit"
    >
      <input type="hidden" name="command" value={m.command} />
      <input type="hidden" name="csrf" value={m.csrf.reveal()} />
      <input type="hidden" name="attempt" value="" />
      {pending ? (
        <>
          <input type="hidden" name="kind" value={m.kind} />
          <input type="hidden" name="body" value={m.body} />
          <input type="hidden" name="reference" value={m.reference} />
        </>
      ) : (
        <div class="reply-edit">
          <div class="reply-to">
            To{" "}
            <strong dir="auto" data-role-colour={colour || undefined}>
              {recipient ?? visibleLine(m.label)}
            </strong>
            {recipient && ` · ${m.label}`}
          </div>
          <div class="reply-reference">
            <details open={!!m.reference || invalid}>
              <summary>
                Add a reference
                <bdi class="reply-chip" />
              </summary>
              <label>
                Reference (optional)
                <input
                  type="text"
                  name="reference"
                  value={m.reference}
                  aria-invalid={invalid ? "true" : undefined}
                  aria-describedby={invalid ? "reference-error" : undefined}
                />
              </label>
              {invalid && (
                <p class="reply-error" id="reference-error" role="status">
                  {m.notice}
                </p>
              )}
            </details>
            <button
              type="button"
              class="reply-remove"
              aria-label="Remove reference"
              data-action="reply#removeReference"
              hidden
            >
              ×
            </button>
          </div>
          <div class="reply-kind" role="radiogroup" aria-label="Message kind">
            <label>
              <input type="radio" name="kind" value="inform" checked={m.kind === "inform"} /> Inform
            </label>
            {(!send || send.direct) && (
              <label>
                <input type="radio" name="kind" value="direct" checked={m.kind === "direct"} /> Ask for work
              </label>
            )}
          </div>
          {m.fresh && <p class="reply-receipt">Sending also marks this message received.</p>}
          {m.notice && !invalid && (
            <p class={m.state === "sent" ? "reply-receipt" : "reply-error"} role="status">
              {m.notice}
            </p>
          )}
          <div class="reply-line">
            <textarea name="body" rows={3} placeholder={label} aria-label={label} required>{`\n${m.body}`}</textarea>
            <button
              class="reply-send"
              type="submit"
              name="action"
              value="send"
              aria-label={send ? "Send message" : "Send reply"}
            >
              <svg
                viewBox="0 0 24 24"
                width="22"
                height="22"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 20V4m-7 7 7-7 7 7" />
              </svg>
            </button>
          </div>
          <button type="button" class="reply-discard" data-action="reply#discard" hidden>
            Discard draft
          </button>
        </div>
      )}
      <div class="reply-pending" hidden={!pending}>
        <div class="own-message bubble">
          <Body text={m.body} />
          <strong>Send unconfirmed</strong>
        </div>
        <p role="status">{pending ? m.notice : "Check the result before trying again."}</p>
        <button type="submit" name="action" value={pending ? "check" : "recover"}>
          Check result
        </button>
        {m.state === "retry" && (
          <button type="submit" name="action" value="retry">
            {send ? "Retry identical message" : "Retry identical reply"}
          </button>
        )}
      </div>
      <p class="reply-warning" aria-live="polite"></p>
    </form>
  );
}
