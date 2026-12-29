import type { Platform } from "./platform-run.ts";

// The account's Workers through the platform's API, which the platform run
// lists and deletes with. A delete is the call the Wrangler the host pins
// sends for `delete --force`, `/workers/services/<name>` with `force`; the
// list is the API's list of an account's Workers, `/workers/scripts`, which
// that Wrangler has no command for. The third is the account's details,
// `/accounts/<id>`, read for the account's name, which Wrangler prints and
// the record must not, so the run can hide it. All three answer in the shape
// that Wrangler reads, `success`, `result` and `errors`. The token's one
// permission, Workers Scripts Edit, covers the first two, and may be refused
// the third; the run then drops the lines of a deploy's output that name the
// account, as platform-run's withoutAccount says. None has been called from
// here: the first run on the account is the first, as the design's page on
// runtime and deployment says. The token goes in the header alone and is
// never printed, nor is the account's id.

const API = "https://api.cloudflare.com/client/v4";

/** What the platform run needs of `fetch`, so a test gives its own. */
export type ApiFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Headers; readonly signal: AbortSignal },
) => Promise<Response>;

/** The longest one call may take, answer read included, so a call that hangs cannot keep the deletes past the job's limit. */
export const API_CALL_MS = 15_000;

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
    const signal = AbortSignal.timeout(API_CALL_MS);
    const answer = await fetch(`${API}/accounts/${encodeURIComponent(account)}${path}`, { method, headers, signal });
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
    accountName: async () => {
      const { status, body } = await call("GET", "");
      // A token without the permission to read the account is no fault: the run hides the name another way.
      if (status === 401 || status === 403) return undefined;
      const name = Reflect.get(Object(Reflect.get(Object(body), "result")), "name");
      if (status !== 200 || Reflect.get(Object(body), "success") !== true || typeof name !== "string")
        throw refused("the account's details", status, body);
      return name;
    },
  };
}
