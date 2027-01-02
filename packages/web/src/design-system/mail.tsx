import { visibleBody, visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ExternalLink, mayHoldCredential } from "./external-link.tsx";
import { Body } from "./text.tsx";

export type MailProps = {
  readonly author?: string;
  readonly addressColour?: number;
  readonly id: string;
  readonly from: string;
  readonly sender: string;
  readonly generation?: number;
  readonly where: string;
  readonly time: string;
  readonly shortTime: string;
  readonly status: string;
  readonly directive: boolean;
  readonly closed: boolean;
  readonly text: string;
  readonly reference?: string;
  readonly outgoing?: boolean;
  readonly others?: number;
  readonly outcomes?: readonly string[];
  readonly reason?: string;
  readonly role?: string;
  readonly currentSenderListening?: boolean;
  readonly currentSenderRole?: { readonly name: string; readonly index: number };
};
type Props = { readonly mail: MailProps };

function Avatar({ mail }: Props): JSX.Element {
  return (
    <span
      class="mail-avatar"
      data-role-colour={mail.addressColour ?? (mail.currentSenderRole && (mail.currentSenderRole.index % 8) + 1)}
      aria-hidden="true"
    >
      {Array.from(mail.sender)[0]?.toUpperCase()}
    </span>
  );
}

function Time({
  mail,
  full = false,
  id,
  clock,
}: Props & { readonly clock?: boolean; readonly full?: boolean; readonly id?: string }): JSX.Element {
  if (!mail.time) return <span id={id}>Time unavailable</span>;
  return (
    <time id={id} datetime={mail.time} data-full={full ? "yes" : "no"}>
      {full ? mail.time.slice(0, 19).replace("T", " ") : clock ? mail.time.slice(11, 16) : mail.shortTime}
      {(!id || mail.shortTime.includes(":")) && " UTC"}
    </time>
  );
}

export function Preview({ mail }: Props): JSX.Element {
  const [first, ...rest] = visibleBody(mail.text).split("\n");
  const reference = mail.reference && !mayHoldCredential(mail.reference) ? visibleLine(mail.reference) : "";
  const second = mail.reason
    ? mail.closed
      ? "Returned · workspace closed"
      : "Returned"
    : [reference, rest.join(" ").trim()].filter(Boolean).join(" · ");
  return (
    <>
      <span class="mail-initial">
        <Avatar mail={mail} />
        {mail.currentSenderListening !== undefined && (
          <span class="mail-listener" data-listening={String(mail.currentSenderListening)} aria-hidden="true" />
        )}
      </span>
      <span class="mail-copy">
        <span class="mail-line">
          <span class="mail-sender" data-role-colour={mail.currentSenderRole && (mail.currentSenderRole.index % 8) + 1}>
            {mail.status === "Returned" && "→ "}
            {mail.sender}
          </span>
          <span class="mail-site">
            {mail.where}
            {!mail.reason && mail.closed && " · Closed"}
            {!mail.reason && mail.directive && " · Directive"}
          </span>
          <Time mail={mail} id={`time-${mail.id}`} />
          {mail.status === "New" && <span class="new-dot" aria-hidden="true" />}
        </span>
        <b id={`first-${mail.id}`}>{first}</b>
        <span class={mail.reason ? "mail-second mail-return" : "mail-second"} id={`second-${mail.id}`}>
          {second}
        </span>
      </span>
    </>
  );
}

export function Message({
  mail,
  thread,
}: Props & {
  readonly thread?: {
    readonly current: boolean;
    readonly done: JSX.Element | undefined;
    readonly retry: JSX.Element | undefined;
  };
}): JSX.Element {
  const outgoing = mail.reason || mail.outgoing;
  return (
    <article
      class={outgoing ? "outgoing" : "incoming"}
      id={thread?.current ? "message" : undefined}
      aria-label={thread?.current ? `Chosen message · ${mail.from}` : undefined}
      tabindex={thread?.current ? -1 : undefined}
      autofocus={thread?.current}
    >
      {!thread && (
        <header>
          {mail.from}
          {mail.directive && " · Directive"}
          {mail.closed && " · Closed"}
        </header>
      )}
      <div class="mail-content">
        {!(thread && outgoing) && <Avatar mail={mail} />}
        <div class={outgoing ? "bubble own-message" : "bubble"}>
          <Body text={mail.text} />
          {!thread && mail.reference && (
            <p>
              <ExternalLink href={mail.reference} text="Reference" />
            </p>
          )}
        </div>
      </div>
      <footer>
        {thread ? (
          <span class="mail-line-facts">
            <span
              class="mail-address"
              data-role-colour={
                mail.addressColour ?? (mail.currentSenderRole && (mail.currentSenderRole.index % 8) + 1)
              }
            >
              {outgoing ? mail.from.replace(/^You → /, "→ ") : mail.from}
            </span>
            {mail.directive && " · Directive"}
            {mail.closed && " · Closed"}
            {" · "}
            {outgoing && (
              <>
                <strong>{mail.status}</strong>{" "}
              </>
            )}
            <Time mail={mail} clock />
            {mail.reference && (
              <>
                {" "}
                · <ExternalLink href={mail.reference} text="Reference" compactUrn />
              </>
            )}
            {!outgoing && mail.status === "New" && <span class="new-dot" aria-hidden="true" />}
            {!outgoing && (
              <>
                {" "}
                <strong class={mail.status === "Done with message" ? undefined : "thread-spoken"}>{mail.status}</strong>
              </>
            )}
          </span>
        ) : (
          <>
            <strong>{mail.status}</strong> · <Time mail={mail} />
          </>
        )}
        {mail.reason && <p>{visibleLine(mail.reason)}</p>}
        {mail.closed && (
          <p>
            Closed workspace. People can still read and choose mail. Sessions can collect it when the workspace reopens.
            Replies wait until then.{mail.reason && " This returned delivery won’t resume."}
          </p>
        )}
        <details>
          {thread ? (
            <summary aria-label={`Details · ${mail.from}`} title="Details">
              <span aria-hidden="true">•••</span>
            </summary>
          ) : (
            <summary>Details</summary>
          )}
          <div class="mail-facts">
            {thread && (
              <div>
                {mail.from} · {mail.status}
              </div>
            )}
            <div>{mail.where}</div>
            {mail.others !== undefined && mail.others > 0 && <div>Other recipients: {mail.others}</div>}
            {mail.outcomes && (
              <ul>
                {mail.outcomes.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            )}
            {mail.generation !== undefined && <div>Session generation {mail.generation}</div>}
            {mail.currentSenderRole && <div>Current sender role: {visibleLine(mail.currentSenderRole.name)}</div>}
            {mail.role && <div>Received as {visibleLine(mail.role)}</div>}
            <Time mail={mail} full />
            {thread && !thread.current && thread.done}
          </div>
        </details>
        {thread?.retry}
      </footer>
    </article>
  );
}
