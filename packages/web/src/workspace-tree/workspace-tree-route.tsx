import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { Document } from "../design-system/document.tsx";
import { TeamTree } from "../design-system/workspace-tree.tsx";
import { presentTree, type TreeView } from "./workspace-tree-presenter.ts";
export function treePage(view: TreeView, assets: AssetPaths): Response {
  const model = presentTree(view);
  const page = (
    <Document disableSnapshots assets={assets} title={`Teams · ${model.workspace}`}>
      <TeamTree model={model} />
    </Document>
  );
  return new Response(`<!doctype html>${page}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}
