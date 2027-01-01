import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { Document } from "../design-system/document.tsx";
import { Inbox } from "../design-system/inbox.tsx";
import { type InboxView, presentInbox } from "./inbox-presenter.ts";
export function inboxPage(view: InboxView, assets: AssetPaths): Response {
  const model = presentInbox(view, new Date());
  const page = (
    <Document
      disableSnapshots
      assets={{ ...assets, turbo: assets.inbox ?? assets.turbo }}
      title={model.thread ? `${model.thread.title} · Inbox` : model.selected ? "Message · Inbox" : "Inbox"}
    >
      <Inbox model={model} />
    </Document>
  );
  return new Response(`<!doctype html>${page}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}
