import type { Secret } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { type MailProps, Message } from "./mail.tsx";

type Choice = { readonly command: string; readonly csrf: Secret<string> };
export type ThreadItem = {
  readonly mail: MailProps;
  readonly current: boolean;
  readonly done?: Choice;
  readonly retry?: Choice;
};
export type ThreadProps = {
  readonly action: string;
  readonly where: string;
  readonly closed: boolean;
  readonly receive?: Choice;
  readonly notice?: string;
  readonly retries: readonly { readonly delivery: string; readonly choice: Choice }[];
  readonly pinned?: ThreadItem;
  readonly entries: readonly ThreadItem[];
  readonly older?: string;
  readonly latest?: string;
};

function Action({
  path,
  choice,
  label,
  context,
}: {
  readonly path: string;
  readonly choice: Choice;
  readonly label: string;
  readonly context?: string;
}): JSX.Element {
  return (
    <form method="post" action={path}>
      <input type="hidden" name="command" value={choice.command} />
      <input type="hidden" name="csrf" value={choice.csrf.reveal()} />
      <button type="submit" aria-label={context ? `${label} · ${context}` : label}>
        {label}
      </button>
    </form>
  );
}

function Copy({
  item,
  path,
  position,
}: {
  readonly item: ThreadItem;
  readonly path: string;
  readonly position: string;
}): JSX.Element {
  const context = `${position} · ${item.mail.from}`;
  return (
    <div class="thread-item" id={item.current ? "selected-copy" : undefined} tabindex={item.current ? -1 : undefined}>
      {item.current && <h2>{position}</h2>}
      <Message mail={item.mail} conversation />
      {item.done && <Action path={path} choice={item.done} label="Done with this message" context={context} />}
      {item.retry && <Action path={path} choice={item.retry} label="Retry receipt" context={context} />}
    </div>
  );
}

export function Thread({ model: m }: { readonly model: ThreadProps }): JSX.Element {
  return (
    <div class="thread">
      <div class="thread-scope">
        {m.where}
        {m.closed && " · Closed"}
      </div>
      {m.closed && (
        <p>
          People can still read and acknowledge mail. Sessions can collect it when the workspace reopens. Returned
          copies won’t resume.
        </p>
      )}
      {m.notice && <p role="status">{m.notice}</p>}
      <div class="thread-links">
        <a href="#selected-copy">Selected message</a>
        {m.latest && <a href={m.latest}>Latest messages</a>}
        {m.older && <a href={m.older}>Older messages</a>}
      </div>
      {m.receive && <Action path={m.action} choice={m.receive} label="Mark new messages received" />}
      {m.retries.map(({ delivery, choice }) => (
        <Action key={delivery} path={m.action} choice={choice} label={`Retry receipt for delivery ${delivery}`} />
      ))}
      {m.pinned && <Copy item={m.pinned} path={m.action} position="Selected message outside this page" />}
      {!m.entries.length && <p>No messages on this page.</p>}
      {m.entries.map((item, i) => (
        <Copy
          key={item.mail.id}
          item={item}
          path={m.action}
          position={item.current ? "Selected message" : `Message ${i + 1}`}
        />
      ))}
    </div>
  );
}
