import { landingPage, PAGE_HEADERS, readTreeQuery, treePage, withMePath } from "@politburo/web";
import { readBody } from "../request-body/request-body.ts";
import { BUNDLED_ASSETS } from "../web-view/bundled-assets.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import type { Session } from "./browser-inbox.ts";
import { proof } from "./form-proof.ts";
import type { InboxReports } from "./reports.ts";
import { type Attempt, compose, recovery, submitSend } from "./tree-send.ts";

const assets = { stylesheet: BUNDLED_ASSETS.stylesheet.path, turbo: BUNDLED_ASSETS.turbo.path };
function failure(status: number): Response {
  return new Response(null, { status, headers: PAGE_HEADERS });
}

type Directory = {
  session: () => Promise<Session | undefined>;
  reports: InboxReports;
  workspaces: Cloudflare.Env["WORKSPACE"];
};

export async function renderTree(request: Request, directory: Directory): Promise<Response> {
  const url = new URL(request.url);
  const params = url.searchParams;
  const sent = params.get("sent");
  if (sent !== null) {
    if (request.method !== "GET" || params.getAll("sent").length !== 1 || !/^[a-f0-9-]{36}$/.test(sent))
      return failure(400);
    params.delete("sent");
  }
  const workspace = workspaceId(params.get("workspace") ?? "");
  const query = readTreeQuery(params);
  if (!workspace.ok || !query) return failure(400);
  const { scope, before } = query;
  const address =
    scope?.position && scope.topology && !before
      ? {
          workspace: workspace.value,
          topology: scope.topology,
          position: scope.position,
          numbered: query.address === "position",
        }
      : undefined;
  if (!address && (sent || request.method === "POST")) return failure(400);
  const session = await directory.session();
  if (!session) return landingPage("signed-out", assets);
  const object = directory.workspaces.getByName(workspace.value);
  const latest = withMePath(workspace.value, scope ?? {});
  const numbered = `${latest}&address=position`;
  const location = address?.numbered ? numbered : latest;
  const binding = async () => (await proof(session, ["tree-sent", location])).reveal();
  let attempt: Attempt | undefined;
  if (request.method === "POST" && address) {
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded"
    )
      return failure(400);
    const bytes = await readBody(request);
    if (!bytes || bytes.length > 512 * 1024) return failure(400);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    if ((await directory.session())?.id !== session.id) return landingPage("signed-out", assets);
    const result = await submitSend(form, session, address, object);
    if (result instanceof Response) return result;
    attempt = result;
    if (result.state === "sent" && ["send", "retry"].includes(form.get("action") ?? "")) {
      const report = directory.reports.save({
        action: "sent",
        binding: await binding(),
        id: result.id,
        source: result.destination,
        notice: result.notice,
      });
      return new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: `${location}&sent=${report}` } });
    }
  }
  const tree = await object.treeFor(session.person, scope, before);
  if (attempt && (await directory.session())?.id !== session.id) return landingPage("signed-out", assets);
  if (!tree) return new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: "/workspaces" } });
  const report = sent ? directory.reports.sent(sent, await binding()) : undefined;
  if (report)
    attempt = {
      state: "sent",
      destination: report.source,
      id: report.id,
      notice: report.notice,
      kind: "inform",
      body: "",
      reference: "",
    };
  const target = address?.numbered ? tree.numbered : tree.target;
  const form = address && tree.conversation ? await compose(session, address, target, attempt) : undefined;
  const send =
    address && tree.conversation
      ? {
          form: form && { ...form, action: location },
          ...((!address.numbered || !target) && !attempt ? { recovery: await recovery(session, address) } : {}),
          direct: target?.actions.includes("direct") ?? false,
          alternate: address.numbered ? latest : tree.numbered ? numbered : undefined,
          latest,
          unconfirmed: !!sent && !report,
        }
      : undefined;
  return treePage(
    { person: session.person, workspace: workspace.value, tree, ...query, send },
    { ...assets, turbo: BUNDLED_ASSETS.tree.path },
  );
}
