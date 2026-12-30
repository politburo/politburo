import { DurableObject } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { type AuthSettings, type LinkSink, makeAuth, OWNER_EMAIL, personEmail } from "./auth.ts";

type Env = Cloudflare.Env;

/**
 * The trial's stand-in for the deployment's directory: one object holding
 * the people, each with a token, and Better Auth's tables beside them, as
 * the directory object would hold them if the trial's answer is yes.
 */
export class TrialObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS trial_people (id TEXT PRIMARY KEY, token TEXT NOT NULL)");
    // The deployment's owner, whom the directory never holds: their user, and
    // a fingerprint of the owner token that made it and all it signs in with.
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS trial_owner (one INTEGER PRIMARY KEY CHECK (one = 1), user_id TEXT NOT NULL, fingerprint TEXT NOT NULL)",
    );
    void ctx.blockConcurrencyWhile(async () => {
      const { runMigrations } = await getMigrations(this.authOptions("http://localhost"));
      await runMigrations();
    });
  }

  private authOptions(baseURL: string): Parameters<typeof getMigrations>[0] {
    return makeAuth(this.settings(baseURL, {})).options;
  }

  private settings(baseURL: string, sink: LinkSink): AuthSettings {
    return { sql: this.ctx.storage.sql, baseURL, secret: this.env.AUTH_SECRET, sink };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sink: LinkSink = {};
    const auth = makeAuth(this.settings(url.origin, sink));
    const path = url.pathname;

    // Before anything reads a session, a link or a passkey: the server gets
    // no call when the owner token changes, so each request compares.
    this.endOwnerOfOldToken(await fingerprint(this.env.OWNER_TOKEN));

    // A link is asked for only through /trial/link, which checks a person's
    // token: Better Auth's own route would make one for any address.
    if (path === "/api/auth/sign-in/magic-link") return json({ error: "route_unknown" }, 404);
    if (path.startsWith("/api/auth/")) return auth.handler(request);

    if (path === "/") {
      return new Response("<!doctype html><title>Politburo trial</title><p>trial</p>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/trial/link" && request.method === "POST" && ownerAdmits(request, this.env.OWNER_TOKEN)) {
      // The owner's first link makes the one user `person add` does not;
      // every later one finds it.
      const context = await auth.$context;
      const found = await context.internalAdapter.findUserByEmail(OWNER_EMAIL);
      const user =
        found?.user ??
        (await context.internalAdapter.createUser(
          { email: OWNER_EMAIL, emailVerified: true, name: "owner" },
          { method: "admin" },
        ));
      this.ctx.storage.sql.exec(
        "INSERT INTO trial_owner (one, user_id, fingerprint) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET user_id = excluded.user_id",
        user.id,
        await fingerprint(this.env.OWNER_TOKEN),
      );
      await auth.api.signInMagicLink({ body: { email: OWNER_EMAIL, callbackURL: "/" }, headers: request.headers });
      if (sink.url === undefined) throw new Error("Better Auth made no link");
      return json({ url: sink.url }, 200);
    }

    if (path === "/trial/link" && request.method === "POST") {
      const token = bearer(request, "Person");
      const person =
        token === undefined
          ? undefined
          : this.ctx.storage.sql
              .exec<{ id: string }>("SELECT id FROM trial_people WHERE token = ?", token)
              .toArray()[0];
      if (person === undefined) return json({ error: "person_unknown" }, 401);
      await auth.api.signInMagicLink({
        body: { email: personEmail(person.id), callbackURL: "/" },
        headers: request.headers,
      });
      if (sink.url === undefined) throw new Error("Better Auth made no link");
      return json({ url: sink.url }, 200);
    }

    if (!ownerAdmits(request, this.env.OWNER_TOKEN)) return json({ error: "not_owner" }, 401);
    const context = await auth.$context;

    if (path === "/trial/people" && request.method === "POST") {
      const body = await request.json<{ id: string; token: string }>();
      // Better Auth lowers an address's case, so "ADA" beside "ada" would
      // share ada's user, and ADA's token would sign in as ada: an id not in
      // lower case is refused before anything is written.
      if (body.id !== body.id.toLowerCase()) return json({ error: "id_not_lower_case" }, 400);
      // Adding a person to the directory is the one place a user is made:
      // sign-in finds them and never makes one. The user comes before the
      // row, so an add that fails leaves no token that asks for a link.
      const user = await context.internalAdapter.createUser(
        {
          email: personEmail(body.id),
          emailVerified: true,
          name: body.id,
        },
        // The owner adds a person, as an admin would; no sign-in method makes one.
        { method: "admin" },
      );
      try {
        this.ctx.storage.sql.exec("INSERT INTO trial_people (id, token) VALUES (?, ?)", body.id, body.token);
      } catch (error) {
        // A user left with no row could be neither added again, since its
        // address is taken, nor removed, since no row names it.
        await context.internalAdapter.deleteUser(user.id);
        throw error;
      }
      return json({ userId: user.id }, 200);
    }

    const renew = /^\/trial\/people\/([^/]+)\/renew$/.exec(path);
    if (renew?.[1] !== undefined && request.method === "POST") {
      const body = await request.json<{ token: string }>();
      // An owner who mistypes the id must not believe a leaked token ended.
      const renewed = this.ctx.storage.sql.exec("UPDATE trial_people SET token = ? WHERE id = ?", body.token, renew[1]);
      if (renewed.rowsWritten === 0) return json({ error: "person_unknown" }, 404);
      await this.endWaysIn(context, renew[1]);
      return json({ renewed: renew[1] }, 200);
    }

    const remove = /^\/trial\/people\/([^/]+)$/.exec(path);
    if (remove?.[1] !== undefined && request.method === "DELETE") {
      // The row is looked up by its exact id before anything goes: the user
      // is found by an address whose case Better Auth lowers, so removing
      // "ADA" would otherwise end ada's sign-in and answer that no such
      // person exists. The user then goes before the row, so a removal that
      // fails between the two is retried in full: with the row gone first,
      // the retry found no person and left the user, whose passkey still
      // signed them in.
      const known = this.ctx.storage.sql.exec("SELECT 1 FROM trial_people WHERE id = ?", remove[1]).toArray();
      if (known.length === 0) return json({ error: "person_unknown" }, 404);
      await this.forget(context, remove[1]);
      this.ctx.storage.sql.exec("DELETE FROM trial_people WHERE id = ?", remove[1]);
      // The row admitted the token while the removal awaited the user, so a
      // link asked for then is ended here, with no await between the row's
      // delete and this one; the first, in forget, covers a removal that
      // fails before it gets here.
      this.endLinks(personEmail(remove[1]));
      return json({ removed: remove[1] }, 200);
    }

    return json({ error: "route_unknown" }, 404);
  }

  // Removing a person ends every way back in. Ending their sessions alone
  // left their passkeys, which signed them in again with no link (the
  // browser run showed it); deleting the user takes its sessions and its
  // passkeys with it. It leaves their unused links, which are keyed by the
  // address and opened a session for a person added again with the same id,
  // so those go first, before the lookup, which a retry may find empty.
  private async forget(context: Awaited<ReturnType<typeof makeAuth>["$context"]>, personId: string): Promise<void> {
    this.endLinks(personEmail(personId));
    const found = await context.internalAdapter.findUserByEmail(personEmail(personId));
    if (found === null) return;
    await context.internalAdapter.deleteUser(found.user.id);
  }

  // Renewing a token ends everything the old one could have made (the
  // owners' ruling on PR #576): whoever held a leaked token could have opened
  // a link and added a passkey of their own. So a renewal ends the person's
  // sessions, deletes every link not yet used and deletes their passkeys; the
  // person opens a new link with the new token and adds their passkey again.
  private async endWaysIn(context: Awaited<ReturnType<typeof makeAuth>["$context"]>, personId: string): Promise<void> {
    const email = personEmail(personId);
    this.endLinks(email);
    const found = await context.internalAdapter.findUserByEmail(email);
    if (found === null) return;
    await context.internalAdapter.deleteUserSessions(found.user.id);
    await context.adapter.deleteMany({ model: "passkey", where: [{ field: "userId", value: found.user.id }] });
  }

  // Changing the owner token ends every session, unused link and passkey the
  // old one made (the owners' ruling on PR #576): the owner's records belong
  // to a user that keeps the fingerprint of the token that made it, and on a
  // mismatch they are deleted before the request reads any of them. It runs
  // with no await, so no other request sees them in between. A token put
  // back finds nothing to make valid again.
  private endOwnerOfOldToken(current: string): void {
    const sql = this.ctx.storage.sql;
    const owner = sql
      .exec<{ user_id: string; fingerprint: string }>("SELECT user_id, fingerprint FROM trial_owner")
      .toArray()[0];
    if (owner === undefined || owner.fingerprint === current) return;
    sql.exec('DELETE FROM session WHERE "userId" = ?', owner.user_id);
    sql.exec('DELETE FROM passkey WHERE "userId" = ?', owner.user_id);
    this.endLinks(OWNER_EMAIL);
    sql.exec("UPDATE trial_owner SET fingerprint = ?", current);
  }

  // Deletes every unused link for an address, with no await, so the
  // owner-token check above stays one step. A link's row is keyed by a hash
  // of its token, and holds the address.
  private endLinks(email: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM verification WHERE json_extract(value, '$.type') = 'magic-link' AND json_extract(value, '$.email') = ?",
      email,
    );
  }
}

/**
 * Whether a request carries the owner token. An unset token admits nobody,
 * as the host's does: when the variable is absent, a request with no
 * credential would otherwise match it.
 */
export function ownerAdmits(request: Request, ownerToken: string | undefined): boolean {
  const owner = bearer(request, "Owner");
  return ownerToken !== undefined && ownerToken !== "" && owner !== undefined && owner === ownerToken;
}

/** A fingerprint of a token that cannot be turned back into it. */
async function fingerprint(token: string | undefined): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token ?? ""));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bearer(request: Request, scheme: string): string | undefined {
  const header = request.headers.get("authorization");
  const prefix = `${scheme} `;
  return header?.startsWith(prefix) === true ? header.slice(prefix.length) : undefined;
}

function json(body: unknown, status: number): Response {
  return Response.json(body, { status });
}

const worker: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    return env.TRIAL.get(env.TRIAL.idFromName("trial")).fetch(request);
  },
};

export default worker;
