import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import type { DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";

export const origin = "https://example.invalid";

export function directory(): DurableObjectStub<DirectoryObject> {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

export async function signIn(
  stub: DurableObjectStub<DirectoryObject>,
  person: string,
  generation = 1,
): Promise<string> {
  const key = await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET ?? ""));
  const token = await key.sign({ person, generation });
  const link = await stub.issueBrowserLink(
    new Request(origin, { headers: { authorization: `Person ${token.reveal()}` } }),
  );
  const opened = await stub.redeemBrowserLink(new Request(origin, { headers: { authorization: await link.text() } }));
  const cookie = opened.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  return cookie;
}

export function post(cookie: string, body?: string): Request {
  return new Request(origin, { method: "POST", headers: { cookie, origin }, ...(body === undefined ? {} : { body }) });
}
