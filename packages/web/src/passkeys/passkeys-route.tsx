import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { Document } from "../design-system/document.tsx";
import { PasskeySettings } from "../design-system/passkey-settings.tsx";
import { type Passkeys, presentPasskeys } from "./passkeys-presenter.ts";

export function passkeysPage(state: Passkeys, assets: AssetPaths): Response {
  const page = (
    <Document title="Manage passkeys" disableSnapshots assets={{ ...assets, turbo: assets.passkeys ?? assets.turbo }}>
      <PasskeySettings model={presentPasskeys(state)} />
    </Document>
  );
  return new Response(`<!doctype html>${page}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}
