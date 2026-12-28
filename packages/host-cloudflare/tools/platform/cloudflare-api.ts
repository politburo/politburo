import type { Platform } from "./platform-run.ts";

// The account's Workers through the platform's API, which the platform run
// lists and deletes with. A delete is the call the Wrangler the host pins
// sends for `delete --force`, `/workers/services/<name>` with `force`; the
// list is the API's list of an account's Workers, `/workers/scripts`, which
// that Wrangler has no command for. Both answer in the shape that Wrangler
// reads, `success`, `result` and `errors`, and the token's one permission,
// Workers Scripts Edit, covers both. Neither has been called from here: the
// first run on the account is the first, as the decision file for #502 says.
// The token goes in the header alone and is never printed, nor is the
// account's id.

const API = "https://api.cloudflare.com/client/v4";

/** What the platform run needs of `fetch`, so a test gives its own. */
export type ApiFetch = (url: string, init: { readonly method: string; readonly headers: Headers }) => Promise<Response>;

/** The account's Workers, reached with an API token of the account's. */
export function cloudflareWorkers({
  fetch,
  account,
  token,
}: {
  readonly fetch: ApiFetch;
  readonly account: string;
  readonly token: string;
}): Platform {
  const call = async (method: string, path: string): Promise<{ readonly status: number; readonly body: unknown }> => {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const answer = await fetch(`${API}/accounts/${encodeURIComponent(account)}${path}`, { method, headers });
    const text = await answer.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: answer.status, body };
  };
  const refused = (what: string, status: number, body: unknown): Error => {
    const errors = Reflect.get(Object(body), "errors");
    const codes = Array.isArray(errors)
      ? errors.map((error: unknown) => String(Reflect.get(Object(error), "code"))).join(", ")
      : "";
    return new Error(`the platform answered ${what} with ${status}${codes === "" ? "" : `, codes ${codes}`}`);
  };
  return {
    workers: async () => {
      const { status, body } = await call("GET", "/workers/scripts");
      const result = Reflect.get(Object(body), "result");
      if (status !== 200 || Reflect.get(Object(body), "success") !== true || !Array.isArray(result))
        throw refused("the list of Workers", status, body);
      return result.map((worker: unknown) => {
        const id = Reflect.get(Object(worker), "id");
        if (typeof id !== "string") throw new Error("the platform listed a Worker with no name");
        return id;
      });
    },
    remove: async (name) => {
      const { status, body } = await call("DELETE", `/workers/services/${encodeURIComponent(name)}?force=true`);
      // Gone already, as a Worker whose deploy failed before its upload may be.
      if (status === 404) return;
      if (status !== 200 || Reflect.get(Object(body), "success") !== true)
        throw refused(`the deletion of ${name}`, status, body);
    },
  };
}
