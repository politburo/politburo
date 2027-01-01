import { Secret } from "@politburo/core";
import { PAGE_HEADERS, signInPage } from "@politburo/web";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { readBody } from "../request-body/request-body.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { BUNDLED_ASSETS } from "./bundled-assets.ts";
import { matchesForm, preSession } from "./pre-session.ts";

const assets = { stylesheet: BUNDLED_ASSETS.stylesheet.path, turbo: BUNDLED_ASSETS.turbo.path };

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
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return failure(400);
  const again = () => signInPage({ kind: "again" }, assets);
  if (pathname === "/sign-in" && request.method === "GET") {
    const token = tokenFrom(url.searchParams);
    if (!token) return again();
    const { cookies, csrf } = await preSession(request, token);
    const page = signInPage({ kind: "continue", token, csrf }, assets);
    for (const cookie of cookies) page.headers.append("Set-Cookie", cookie.reveal());
    return page;
  }
  if (!env.DIRECTORY) return failure(503);
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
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
  const cookie = request.headers.get("cookie") ?? "";
  if (pathname === "/workspaces" && request.method === "GET") {
    const retry = url.search === "?retry=1" ? "?retry=1" : "";
    const result = await directory.browserWorkspaces(new Request(`${origin}/${retry}`, { headers: { cookie } }));
    return result ? signInPage({ kind: "signed-in", ...result }, assets) : again();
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
  if (!(await matchesForm(request, { token, csrf: proofs[0] ?? null }))) return failure(403);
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
