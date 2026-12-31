import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { expect, it } from "vitest";
import type { DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { redeem, viewer } from "./directory-sign-in.ts";

type Directory = DurableObjectStub<DirectoryObject>;
function directory(): Directory {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  return env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
}

function request(authorization: string): Request {
  return new Request("https://example.invalid/", { headers: { authorization } });
}

function withCookie(response: Response): Request {
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session cookie");
  return new Request("https://example.invalid/", { headers: { cookie } });
}

async function link(stub: Directory, credential: Request): Promise<Secret<string>> {
  const response = await stub.issueBrowserLink(credential);
  if (!response.ok) throw new Error("Expected a link");
  return new Secret(await response.text());
}

async function personRequest(person: string, generation: number): Promise<Request> {
  const key = await PersonTokenKey.derive(new Secret(env.DEPLOYMENT_SECRET ?? ""));
  const token = await key.sign({ person, generation });
  return request(`Person ${token.reveal()}`);
}

it("makes one owner user on concurrent first use and redeems a link only once", async () => {
  const stub = directory();
  const links = await Promise.all(Array.from({ length: 3 }, () => link(stub, request(`Owner ${env.OWNER_TOKEN}`))));
  const first = links[0];
  if (!first) throw new Error("Expected a link");
  const answers = await Promise.all(links.map(() => stub.redeemBrowserLink(request(first.reveal()))));
  expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401, 401]);
  const found = answers.find((answer) => answer.ok);
  if (!found) throw new Error("Expected a session");
  expect(await stub.browserViewer(withCookie(found))).toBe(env.OWNER_PERSON_ID);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(1);
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(2);
  });
});

it.each(["renew", "remove"])("ends links and sessions on %s and refuses the previous credential", async (action) => {
  const stub = directory();
  const { id } = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  const used = await link(stub, await personRequest(id, 1));
  const spare = await link(stub, await personRequest(id, 1));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  expect(await stub.browserViewer(withCookie(opened))).toBe(id);
  if (action === "renew") await stub.renewPerson({ person: id, commandId: "renew" });
  else await stub.removePerson(id);
  expect(await stub.browserViewer(withCookie(opened))).toBeUndefined();
  expect((await stub.redeemBrowserLink(request(spare.reveal()))).status).toBe(401);
  expect((await stub.issueBrowserLink(await personRequest(id, 1))).status).toBe(401);
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT count(*) AS n FROM browser_link").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_session").one().n).toBe(0);
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(action === "renew" ? 1 : 0);
  });
  if (action === "renew") expect((await stub.issueBrowserLink(await personRequest(id, 2))).ok).toBe(true);
});

it("checks the current owner credential even for records written under the old one", async () => {
  const stub = directory();
  const used = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const spare = await link(stub, request(`Owner ${env.OWNER_TOKEN}`));
  const opened = await stub.redeemBrowserLink(request(used.reveal()));
  await runInDurableObject(stub, async (_instance, state) => {
    const directory = { sql: state.storage.sql, env: { ...env, OWNER_TOKEN: crypto.randomUUID() } };
    expect(await viewer(directory, withCookie(opened))).toBeUndefined();
    expect(await redeem(directory, request(spare.reveal()))).toBeUndefined();
  });
});
