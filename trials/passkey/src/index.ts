import { DurableObject } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { type AuthSettings, type LinkSink, makeAuth, personEmail } from "./auth.ts";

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

    // A link is asked for only through /trial/link, which checks a person's
    // token: Better Auth's own route would make one for any address.
    if (path === "/api/auth/sign-in/magic-link") return json({ error: "route_unknown" }, 404);
    if (path.startsWith("/api/auth/")) return auth.handler(request);

    if (path === "/") {
      return new Response("<!doctype html><title>Politburo trial</title><p>trial</p>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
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

    if (bearer(request, "Owner") !== this.env.OWNER_TOKEN) return json({ error: "not_owner" }, 401);
    const context = await auth.$context;

    if (path === "/trial/people" && request.method === "POST") {
      const body = await request.json<{ id: string; token: string }>();
      this.ctx.storage.sql.exec("INSERT INTO trial_people (id, token) VALUES (?, ?)", body.id, body.token);
      // Adding a person to the directory is the one place a user is made:
      // sign-in finds them and never makes one.
      const user = await context.internalAdapter.createUser(
        {
          email: personEmail(body.id),
          emailVerified: true,
          name: body.id,
        },
        // The owner adds a person, as an admin would; no sign-in method makes one.
        { method: "admin" },
      );
      return json({ userId: user.id }, 200);
    }

    const renew = /^\/trial\/people\/([^/]+)\/renew$/.exec(path);
    if (renew?.[1] !== undefined && request.method === "POST") {
      const body = await request.json<{ token: string }>();
      this.ctx.storage.sql.exec("UPDATE trial_people SET token = ? WHERE id = ?", body.token, renew[1]);
      await this.endSessions(context, renew[1]);
      return json({ renewed: renew[1] }, 200);
    }

    const remove = /^\/trial\/people\/([^/]+)$/.exec(path);
    if (remove?.[1] !== undefined && request.method === "DELETE") {
      this.ctx.storage.sql.exec("DELETE FROM trial_people WHERE id = ?", remove[1]);
      await this.forget(context, remove[1]);
      return json({ removed: remove[1] }, 200);
    }

    return json({ error: "route_unknown" }, 404);
  }

  // Removing a person ends every way back in. Ending their sessions alone
  // left their passkeys, which signed them in again with no link (the
  // browser run showed it); deleting the user takes its sessions and its
  // passkeys with it.
  private async forget(context: Awaited<ReturnType<typeof makeAuth>["$context"]>, personId: string): Promise<void> {
    const found = await context.internalAdapter.findUserByEmail(personEmail(personId));
    if (found === null) return;
    await context.internalAdapter.deleteUser(found.user.id);
  }

  private async endSessions(
    context: Awaited<ReturnType<typeof makeAuth>["$context"]>,
    personId: string,
  ): Promise<void> {
    const found = await context.internalAdapter.findUserByEmail(personEmail(personId));
    if (found !== null) await context.internalAdapter.deleteUserSessions(found.user.id);
  }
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
