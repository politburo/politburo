import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { Document } from "../design-system/document.tsx";
import { InboxList, ReloadInbox } from "../design-system/inbox.tsx";
import { Inbox } from "./combined.ts";
import { type InboxView, presentInbox } from "./inbox-presenter.ts";
export function inboxFragment(view: InboxView): string {
  return String(<InboxList model={presentInbox(view, new Date())} />);
}
export function inboxPage(view: InboxView, assets: AssetPaths, now: Date = new Date()): Response {
  const model = presentInbox(view, now);
  const page = (
    <Document
      disableSnapshots
      assets={{ ...assets, turbo: assets.inbox ?? assets.turbo }}
      title={model.thread ? `${model.thread.title} · Inbox` : model.selected ? "Message · Inbox" : "Inbox"}
    >
      <InboxList model={model} />
    </Document>
  );
  return new Response(`<!doctype html>${page}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

export function reloadInboxPage(href: string, assets: AssetPaths): Response {
  const page = (
    <Document disableSnapshots assets={assets} title="Reload inbox">
      <ReloadInbox href={href} />
    </Document>
  );
  return new Response(`<!doctype html>${page}`, {
    status: 409,
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

// A pending attempt can outlive its inbox snapshot. Construct the page
// without any rows, identities or controls from the invalidated read.
export function recoveryPage(
  view: Pick<InboxView, "person" | "scope"> & { recovery: NonNullable<InboxView["recovery"]> },
  assets: AssetPaths,
): Response {
  return inboxPage(
    {
      ...view,
      page: new Inbox({ scope: view.scope, settled: false, candidates: new Map() }).page(),
      choices: new Map(),
      selection: "unavailable",
    },
    assets,
  );
}
