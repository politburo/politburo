import { visibleBody, visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ExternalLink } from "./external-link.tsx";
import { Body } from "./text.tsx";

export type MailProps = {
  readonly id: string;
  readonly from: string;
  readonly sender: string;
  readonly generation?: number;
  readonly where: string;
  readonly time: string;
  readonly status: string;
  readonly directive: boolean;
  readonly closed: boolean;
  readonly text: string;
  readonly reference?: string;
  readonly reason?: string;
  readonly role?: string;
};
type Props = { readonly mail: MailProps };

function Avatar({ mail }: Props): JSX.Element {
  return (
    <span class="mail-avatar" aria-hidden="true">
      {Array.from(mail.sender)[0]?.toUpperCase()}
    </span>
  );
}

function Time({ mail, full = false }: Props & { readonly full?: boolean }): JSX.Element {
  if (!mail.time) return <span>Time unavailable</span>;
  const date = mail.time.slice(0, 10);
  const clock = mail.time.slice(11, 16);
  const today = new Date().toISOString().slice(0, 10);
  const short = today === date ? clock : Date.parse(today) - Date.parse(date) === 86400000 ? "Yesterday" : date;
  return (
    <time datetime={mail.time} data-full={full ? "yes" : "no"}>
      {full ? mail.time.slice(0, 19).replace("T", " ") : short} UTC
    </time>
  );
}

export function Preview({ mail }: Props): JSX.Element {
  const [first, second] = visibleBody(mail.text).split("\n", 2);
  return (
    <>
      <Avatar mail={mail} />
      <span class="mail-copy">
        <span class="mail-line">
          <span class="mail-sender">
            {mail.status === "Returned" && "To "}
            {mail.sender}
          </span>
          <Time mail={mail} />
          {mail.status === "New" && <span class="new-dot" aria-hidden="true" />}
        </span>
        <span class="mail-site">
          {mail.where}
          {mail.closed && " · Closed"}
          {mail.reason && " · Returned"}
          {mail.directive && " · Directive"}
        </span>
        <b>{first}</b>
        {second && <span class="mail-second">{second}</span>}
      </span>
    </>
  );
}

export function Message({ mail }: Props): JSX.Element {
  return (
    <article class={mail.reason ? "outgoing" : "incoming"}>
      <header>
        {mail.from}
        {mail.directive && " · Directive"}
        {mail.closed && " · Closed"}
      </header>
      <div class="mail-content">
        <Avatar mail={mail} />
        <div class={mail.reason ? "bubble own-message" : "bubble"}>
          <Body text={mail.text} />
          {mail.reference && (
            <p>
              <ExternalLink href={mail.reference} text="Reference" />
            </p>
          )}
        </div>
      </div>
      <footer>
        <strong>{mail.status}</strong> · <Time mail={mail} />
        {mail.reason && <p>{visibleLine(mail.reason)}</p>}
        {mail.closed && (
          <p>
            Closed workspace. People can still read and choose mail. Sessions can collect it when the workspace reopens.
            Replies wait until then.{mail.reason && " This returned delivery won’t resume."}
          </p>
        )}
        <details>
          <summary>Details</summary>
          <div>{mail.where}</div>
          {mail.generation !== undefined && <div>Session generation {mail.generation}</div>}
          {mail.role && <div>Received as {visibleLine(mail.role)}</div>}
          <Time mail={mail} full />
        </details>
      </footer>
    </article>
  );
}
