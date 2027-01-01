import { visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ExternalLink } from "./external-link.tsx";
import { Body } from "./text.tsx";

export type MailProps = {
  readonly id: string;
  readonly from: string;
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
export function Message({ mail }: { readonly mail: MailProps }): JSX.Element {
  return (
    <>
      <div class="mail-meta">
        <strong>{mail.status}</strong>
        {mail.directive && <b>Directive</b>}
        {mail.closed && <b>Closed</b>}
        <span>{mail.time}</span>
      </div>
      <p class="correspondent">{mail.from}</p>
      <small>{mail.where}</small>
      {mail.reason && <p>{visibleLine(mail.reason)}</p>}
      <Body text={mail.text} />
      {mail.reference && (
        <p>
          <ExternalLink href={mail.reference} text="Reference" />
        </p>
      )}
      {mail.role && (
        <details>
          <summary>Details</summary>Received as {visibleLine(mail.role)}
        </details>
      )}
    </>
  );
}
