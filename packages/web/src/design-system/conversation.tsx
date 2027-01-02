import type { Secret } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
export function BackArrow(): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width="22"
      height="22"
      viewBox="0 0 22 22"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
    >
      <path d="M14 4l-7 7 7 7" />
    </svg>
  );
}

import { type MailProps, Message } from "./mail.tsx";
import { Reply, type ReplyView } from "./reply.tsx";

type Choice = { readonly command: string; readonly csrf: Secret<string> };
export type ThreadItem = {
  readonly mail: MailProps;
  readonly current: boolean;
  readonly done?: Choice;
  readonly retry?: Choice;
};
export type ThreadProps = {
  readonly reply?: ReplyView;
  readonly cannotReply?: string;
  readonly action: string;
  readonly where: string;
  readonly title: string;
  readonly wider?: { readonly label: string; readonly href: string };
  readonly closed: boolean;
  readonly receive?: Choice;
  readonly fresh?: number;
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
  receipt,
}: {
  readonly path: string;
  readonly choice: Choice;
  readonly label: string;
  readonly context?: string;
  readonly receipt?: number;
}): JSX.Element {
  return (
    <form method="post" action={path} data-receipt={receipt ? "" : undefined}>
      <input type="hidden" name="command" value={choice.command} />
      <input type="hidden" name="csrf" value={choice.csrf.reveal()} />
      <button type="submit" aria-label={receipt ? label : context ? `${label} · ${context}` : label}>
        {label === "Mark done" && <span aria-hidden="true">✓ </span>}
        {receipt ? `${receipt} new · Mark received` : label}
      </button>
    </form>
  );
}

export function ThreadFace({
  name,
  colour,
  listening,
}: {
  readonly name: string;
  readonly colour?: number | undefined;
  readonly listening?: boolean | undefined;
}): JSX.Element {
  return (
    <span class="mail-avatar thread-face" data-role-colour={colour || undefined} aria-hidden="true">
      {Array.from(name)[0]?.toUpperCase()}
      {listening !== undefined && <span class="thread-dot" data-listening={listening ? "yes" : "no"} />}
    </span>
  );
}

export function Exchange({
  item,
  previous,
  newest,
  path = "",
  position = "",
}: {
  readonly item: ThreadItem;
  readonly newest?: boolean;
  readonly previous?: MailProps | undefined;
  readonly path?: string;
  readonly position?: string;
}): JSX.Element {
  const { mail } = item;
  const day = mail.time.slice(0, 10);
  const starts = day !== previous?.time.slice(0, 10);
  const same = mail.author && mail.author === previous?.author;
  const context = `${position} · ${mail.from}`;
  const done =
    !item.current && item.done ? (
      <Action path={path} choice={item.done} label="Done with this message" context={context} />
    ) : undefined;
  const retry = item.retry && <Action path={path} choice={item.retry} label="Try again" context={context} />;
  return (
    <div
      class="thread-item"
      id={item.current ? "selected-copy" : newest ? "newest-copy" : undefined}
      data-same={same ? "yes" : undefined}
    >
      {day && (
        <div class="thread-day" hidden={!starts} data-instant={mail.time}>
          {day} UTC
        </div>
      )}
      <Message mail={mail} thread={{ current: item.current, done, retry }} />
    </div>
  );
}

export function Thread({ model: m, back }: { readonly model: ThreadProps; readonly back: string }): JSX.Element {
  const chosen = m.pinned ?? m.entries.find((item) => item.current);
  const role = chosen?.mail.currentSenderRole;
  const fresh = m.fresh ?? 0;
  return (
    <div class="thread">
      <header class="thread-bar">
        <a class="mail-back" href={back} aria-label="Back to inbox">
          <BackArrow />
        </a>
        <ThreadFace name={m.title} colour={role && (role.index % 8) + 1} />
        <div>
          <h1 id="thread-title" class="mail-address" data-role-colour={role && (role.index % 8) + 1}>
            {m.title}
          </h1>
          <div class="thread-scope">
            {m.wider ? (
              <a href={m.wider.href} aria-label={m.wider.label}>
                {m.where}
              </a>
            ) : (
              m.where
            )}
            {m.closed && " · Closed"}
          </div>
        </div>
        {chosen?.done && (
          <Action
            path={m.action}
            choice={chosen.done}
            label="Mark done"
            context={`Chosen message · ${chosen.mail.from}`}
          />
        )}
        {m.receive && fresh > 0 && (
          <Action receipt={fresh} path={m.action} choice={m.receive} label="Mark new messages received" />
        )}
      </header>
      {m.closed && (
        <p>
          People can still acknowledge mail. Sessions can collect it when the workspace reopens. Returned copies won’t
          resume.
        </p>
      )}
      {m.notice && <p role="status">{m.notice}</p>}
      {m.retries.map(({ delivery, choice }) => (
        <Action key={delivery} path={m.action} choice={choice} label={`Try again for delivery ${delivery}`} />
      ))}
      {m.pinned && <Exchange item={m.pinned} path={m.action} position="Chosen message outside this page" />}
      {m.older && (
        <a class="thread-page" href={m.older}>
          Older messages
        </a>
      )}
      {!m.entries.length && <p>{m.latest ? "No older messages on this page." : "No other messages on this page."}</p>}
      {m.entries.map((item, i) => (
        <Exchange
          previous={m.entries[i - 1]?.mail}
          key={item.mail.id}
          item={item}
          path={m.action}
          position={item.current ? "Chosen message" : `Message ${i + 1}`}
        />
      ))}
      {m.latest && (
        <a class="thread-page" href={m.latest}>
          Latest messages
        </a>
      )}
      {m.pinned && (
        <a class="thread-page" href="#message">
          Back to chosen message
        </a>
      )}
      {m.reply ? (
        <Reply model={m.reply} colour={role && (role.index % 8) + 1} />
      ) : m.cannotReply ? (
        <p class="cannot-reply">{m.cannotReply}</p>
      ) : null}
    </div>
  );
}
