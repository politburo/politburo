import { Secret } from "@politburo/core";
import { landingPage, PAGE_HEADERS, signInPage } from "@politburo/web";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { readBody } from "../request-body/request-body.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import { BUNDLED_ASSETS } from "./bundled-assets.ts";
import { matchesForm, preSession } from "./pre-session.ts";

const assets = {
  passkeys: BUNDLED_ASSETS.passkeys.path,
  stylesheet: BUNDLED_ASSETS.stylesheet.path,
  turbo: BUNDLED_ASSETS.turbo.path,
};

function failure(status: number): Response {
  return new Response(null, { status, headers: PAGE_HEADERS });
}

function tokenFrom(params: URLSearchParams): Secret<string> | undefined {
  const value = params.get("token");
  return params.size === 1 && value && /^[a-zA-Z0-9]{32}$/.test(value) ? new Secret(value) : undefined;
}

/** No raw URL, body, upstream error or caller headers go into a diagnostic. */
export async function serveSignIn(request: Request, env: Cloudflare.Env): Promise<Response> {
  try {
    return await answer(request, env);
  } catch {
    return failure(503);
  }
}

async function answer(request: Request, env: Cloudflare.Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const origin = webOrigin(env, url);
  if (pathname === "/workspaces" && url.origin !== origin) return failure(403);
  const cookie = request.headers.get("cookie") ?? "";
  const live = pathname === "/workspaces" && url.searchParams.has("live");
  if (live && !cookie) return failure(401);
  const landing = () => landingPage(pathname === "/workspaces" ? "signed-out" : "landing", assets);
  const root = pathname === "/" && (request.method === "GET" || request.method === "HEAD");
  if (
    (root || (!live && pathname === "/workspaces" && request.method === "GET")) &&
    !/(?:^|;\s*)__Secure-better-auth\.session_token=[^;]+/.test(cookie)
  )
    return landing();
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return failure(400);
  if (pathname.startsWith("/sign-in/passkey/")) {
    if (url.origin !== origin || url.search) return failure(403);
    // Give the passkey button a separate form purpose, never a redeemable link.
    const purpose = new Secret(`passkey-sign-in:${origin}`);
    if (pathname === "/sign-in/passkey/form") {
      if (request.method !== "GET") return failure(405);
      const { cookies, csrf } = await preSession(request, purpose);
      const response = Response.json({ proof: csrf.reveal() }, { headers: PAGE_HEADERS });
      for (const item of cookies) response.headers.append("Set-Cookie", item.reveal());
      return response;
    }
    if (request.method !== "POST") return failure(405);
    if (request.headers.get("origin") !== origin) return failure(403);
    if (request.headers.get("content-type") !== "application/json") return failure(400);
    if (!(await matchesForm(request, { token: purpose, csrf: request.headers.get("x-passkey-proof") })))
      return failure(403);
    if (!env.DIRECTORY) return failure(503);
    const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
    const body = await readBody(request);
    const headers = { cookie, origin };
    if (pathname === "/sign-in/passkey/options") {
      if (body?.length) return failure(400);
      const result = await directory.authenticationOptions(new Request(origin, { method: "POST", headers }));
      const challenge = result.headers.get("set-cookie");
      if (!result.ok || !challenge) return failure(401);
      return new Response(result.body, {
        headers: { ...PAGE_HEADERS, "Content-Type": "application/json", "Set-Cookie": challenge },
      });
    }
    if (pathname !== "/sign-in/passkey/complete" || !body) return failure(400);
    const result = await directory.signInWithPasskey(new Request(origin, { method: "POST", headers, body }));
    const session = result.headers.get("set-cookie");
    if (!result.ok || !session) return failure(401);
    return new Response(null, {
      status: 204,
      headers: { ...PAGE_HEADERS, "Set-Cookie": session, "Clear-Site-Data": '"storage"' },
    });
  }
  const again = () => signInPage({ kind: "again" }, assets);
  if (pathname === "/sign-in" && request.method === "GET") {
    const token = tokenFrom(url.searchParams);
    if (!token) return url.searchParams.has("token") ? again() : landing();
    const { cookies, csrf } = await preSession(request, token);
    const page = signInPage({ kind: "continue", token, csrf }, assets);
    for (const cookie of cookies) page.headers.append("Set-Cookie", cookie.reveal());
    return page;
  }
  if (!env.DIRECTORY) return failure(503);
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  if (root) {
    const viewer = await directory.browserViewer(new Request(origin, { headers: { cookie } }));
    return viewer
      ? new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: "/workspaces" } })
      : landing();
  }
  if (pathname === "/sign-in/link") {
    if (
      request.method !== "POST" ||
      url.search ||
      request.headers.has("origin") ||
      (await readBody(request))?.byteLength
    )
      return failure(400);
    const authorization = request.headers.get("authorization");
    if (!authorization) return failure(401);
    const issued = await directory.issueBrowserLink(new Request(origin, { headers: { authorization } }));
    if (!issued.ok) return failure(401);
    const token = new Secret(await issued.text());
    return Response.json({ path: `/sign-in?token=${encodeURIComponent(token.reveal())}` }, { headers: PAGE_HEADERS });
  }
  if (pathname === "/workspaces") {
    if (request.method !== "GET" && request.method !== "POST") return failure(405);
    if (request.method === "POST" && request.headers.get("origin") !== origin) return failure(403);
    if (url.searchParams.get("live") === "socket") {
      const name = workspaceId(url.searchParams.get("workspace") ?? "");
      if (
        request.method !== "GET" ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
        request.headers.get("origin") !== origin
      )
        return failure(403);
      if (!name.ok || url.searchParams.size !== 2) return failure(400);
      const capacity = /^inbox-live[ \t]*,[ \t]*inbox-full$/.test(request.headers.get("sec-websocket-protocol") ?? "");
      const headers = new Headers({ cookie, origin, upgrade: "websocket" });
      if (capacity) headers.set("Sec-WebSocket-Protocol", "inbox-live");
      const answer = await env.WORKSPACE.getByName(name.value).fetch(
        new Request(new URL("/private/page-socket", origin), { headers }),
      );
      // Browsers hide the status of a failed upgrade. Only an authenticated
      // capacity refusal may open the transient socket, never a generic 429.
      if (!capacity || answer.status !== 429 || answer.headers.get("Page-Capacity") !== "full") return answer;
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].close(4429);
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
        headers: { "Sec-WebSocket-Protocol": "inbox-full" },
      });
    }
    const headers = new Headers({ cookie });
    if (request.method === "POST") {
      headers.set("origin", origin);
      headers.set("content-type", request.headers.get("content-type") ?? "");
    }
    return directory.browserInbox(new Request(url, { method: request.method, headers, body: request.body }));
  }
  if (pathname !== "/sign-in" || request.method !== "POST") return failure(405);
  if (request.headers.get("origin") !== origin) return failure(403);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" || url.search) return failure(400);
  const bytes = await readBody(request);
  if (!bytes || bytes.length > 256) return failure(400);
  const params = new URLSearchParams(new TextDecoder().decode(bytes));
  const proofs = params.getAll("csrf");
  if (proofs.length !== 1) return failure(403);
  params.delete("csrf");
  const token = tokenFrom(params);
  if (!token) return again();
  if (!(await matchesForm(request, { token, csrf: proofs[0] ?? null }))) {
    // The pre-session can expire while Continue is open. Never redeem an unverified form.
    const recovery = again();
    return new Response(recovery.body, { status: 403, headers: recovery.headers });
  }
  const result = await directory.redeemBrowserLink(
    new Request(origin, { headers: { authorization: token.reveal(), cookie } }),
  );
  const session = result.headers.get("set-cookie");
  if (!result.ok || !session) return again();
  return new Response(null, {
    status: 303,
    headers: {
      ...PAGE_HEADERS,
      Location: "/workspaces",
      "Set-Cookie": session,
      "Clear-Site-Data": '"storage"',
    },
  });
}
