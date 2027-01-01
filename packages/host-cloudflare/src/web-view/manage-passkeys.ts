import { Secret } from "@politburo/core";
import { landingPage, PAGE_HEADERS, passkeysPage } from "@politburo/web";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { readBody } from "../request-body/request-body.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { BUNDLED_ASSETS } from "./bundled-assets.ts";

const assets = {
  passkeys: BUNDLED_ASSETS.passkeys.path,
  stylesheet: BUNDLED_ASSETS.stylesheet.path,
  turbo: BUNDLED_ASSETS.turbo.path,
};
const failure = (status: number) => new Response(null, { status, headers: PAGE_HEADERS });

function matches(proof: string, supplied: string | null) {
  if (!supplied || !/^[a-f0-9]{64}$/.test(supplied)) return false;
  const encoder = new TextEncoder();
  return crypto.subtle.timingSafeEqual(encoder.encode(proof), encoder.encode(supplied));
}

export async function managePasskeys(request: Request, env: Cloudflare.Env): Promise<Response> {
  try {
    return await answer(request, env);
  } catch {
    // A library error may carry ceremony data. Never put it on the page or in logs.
    return failure(503);
  }
}

async function answer(request: Request, env: Cloudflare.Env): Promise<Response> {
  const url = new URL(request.url);
  const origin = webOrigin(env, url);
  if (url.origin !== origin || (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)))
    return failure(403);
  const page = url.pathname === "/passkeys";
  if (request.method !== (page ? "GET" : "POST")) return failure(405);
  if (url.search) return failure(400);
  if (!page && request.headers.get("origin") !== origin) return failure(403);
  if (!env.DIRECTORY) return failure(503);
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const cookie = request.headers.get("cookie") ?? "";
  const read = new Request(origin, { headers: { cookie } });
  const form = await directory.passkeyForm(read);
  const signedOut = () => landingPage("signed-out", assets);
  if (!form) {
    if (page) return signedOut();
    if (url.pathname !== "/passkeys/remove") return failure(403);
    const expired = signedOut();
    return new Response(expired.body, { status: 403, headers: expired.headers });
  }
  if (page) {
    const keys = await directory.listPasskeys(new Request(origin, { headers: { cookie } }));
    return keys ? passkeysPage({ person: form.person, csrf: new Secret(form.proof), keys }, assets) : signedOut();
  }
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const post = (body?: Uint8Array) =>
    new Request(origin, { method: "POST", headers: { cookie, origin }, ...(body ? { body } : {}) });
  if (url.pathname === "/passkeys/remove") {
    if (type !== "application/x-www-form-urlencoded") return failure(400);
    const body = await readBody(request);
    if (!body || body.length > 512) return failure(400);
    const fields = new URLSearchParams(new TextDecoder().decode(body));
    const id = fields.get("id");
    if (!id || fields.size !== 2 || !fields.has("csrf")) return failure(400);
    if (!matches(form.proof, fields.get("csrf"))) return failure(403);
    const removed = await directory.removePasskey(post(), id);
    return new Response(null, {
      status: 303,
      headers: { ...PAGE_HEADERS, Location: removed ? "/passkeys" : "/passkeys#not-removed" },
    });
  }
  if (type !== "application/json") return failure(400);
  if (!matches(form.proof, request.headers.get("x-passkey-proof"))) return failure(403);
  if (url.pathname === "/passkeys/options") {
    if ((await readBody(request))?.length) return failure(400);
    const options = await directory.registrationOptions(post());
    const challenge = options.headers.get("set-cookie");
    if (!options.ok || !challenge) return failure(400);
    return new Response(options.body, {
      headers: { ...PAGE_HEADERS, "Content-Type": "application/json", "Set-Cookie": challenge },
    });
  }
  if (url.pathname !== "/passkeys/register") return failure(404);
  const body = await readBody(request);
  if (!body) return failure(400);
  const result = await directory.registerPasskey(post(body));
  return new Response(null, { status: result.status, headers: PAGE_HEADERS });
}
