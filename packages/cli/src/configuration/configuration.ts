import { join } from "node:path";
import { err, type Id, type IdConstructor, idConstructor, ok, type Result } from "@politburo/core";

// Where the server is, and where state is kept. Nothing is built in: the
// server's base URL and the workspace come from the environment, and a flag
// overrides each.

/** The environment's names, each read in one place. */
export const ENV = {
  url: "POLITBURO_URL",
  workspace: "POLITBURO_WORKSPACE",
  enrolmentCode: "POLITBURO_ENROLMENT_CODE",
  home: "POLITBURO_HOME",
  position: "POLITBURO_POSITION",
  listenWait: "POLITBURO_LISTEN_WAIT",
  ownerToken: "POLITBURO_OWNER_TOKEN",
  topology: "POLITBURO_TOPOLOGY",
} as const;

/** A command used wrongly, with a message for the person or agent who ran it. It never holds a secret. */
export type UsageError = { readonly code: "usage"; readonly message: string };

export function usage(message: string): Result<never, UsageError> {
  return err({ code: "usage", message });
}

/** A workspace's id, with the core's id syntax, as the host's path names it. */
export type WorkspaceId = Id<"WorkspaceId">;

export const workspaceId: IdConstructor<"WorkspaceId"> = idConstructor("WorkspaceId");

/** The server a command calls: its base URL, without `/w/...`, and the workspace. */
export type Server = { readonly base: string; readonly workspace: WorkspaceId };

/**
 * The server from the flags, else the environment, else `kept`: where a
 * `join` reported in, for a session whose environment names nothing. Each of
 * the URL and the workspace is taken from the first that gives it. The base is an `https:`
 * URL with no credentials, query or fragment, or an `http:` one whose host is
 * the loopback (see {@link isLoopback}); a trailing slash is dropped, and a
 * path is kept, so a server behind a prefix works.
 */
export function serverFrom(given: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly url: string | undefined;
  readonly workspace: string | undefined;
  readonly kept?: { readonly server: string; readonly workspace: string } | undefined;
}): Result<Server, UsageError> {
  const url = nonEmpty(given.url) ?? nonEmpty(given.env[ENV.url]) ?? given.kept?.server;
  if (url === undefined) return usage(`No server: set ${ENV.url} or pass --url.`);
  const base = URL.parse(url);
  if (base === null || (base.protocol !== "http:" && base.protocol !== "https:")) {
    return usage(`The server's URL must be an http: or https: URL, such as https://politburo.example.org.`);
  }
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
    return usage("The server's URL must hold no user name, password, query or fragment.");
  }
  // Plain HTTP carries the token in the clear, and a host that redirects it to
  // HTTPS has been sent the token before the redirect, which the client does not
  // follow: so it is for a server on this machine alone.
  if (base.protocol === "http:" && !isLoopback(base.hostname)) {
    return usage(
      "The server's URL must be https:, such as https://politburo.example.org; plain http: is for a server on the loopback (localhost, 127.0.0.0/8 or [::1]) only.",
    );
  }
  const workspaceText = nonEmpty(given.workspace) ?? nonEmpty(given.env[ENV.workspace]) ?? given.kept?.workspace;
  if (workspaceText === undefined) return usage(`No workspace: set ${ENV.workspace} or pass --workspace.`);
  const workspace = workspaceId(workspaceText);
  if (!workspace.ok) {
    return usage("A workspace is 1 to 64 ASCII letters, digits, '_' and '-', starting with a letter or a digit.");
  }
  return ok({ base: base.href.replace(/\/+$/, ""), workspace: workspace.value });
}

// An address in 127.0.0.0/8 as the URL parser writes it, which turns `127.1` and the like into four decimal parts.
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Whether a URL's host, as `URL` gives it, is this machine's loopback: `localhost`, 127.0.0.0/8 or `[::1]`. */
export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || LOOPBACK_V4.test(hostname);
}

/** The folder state is kept in: `POLITBURO_HOME`, else `.politburo` in the user's home folder. */
export function stateHome(given: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}): string {
  return nonEmpty(given.env[ENV.home]) ?? join(given.home, ".politburo");
}

function nonEmpty(text: string | undefined): string | undefined {
  return text === undefined || text === "" ? undefined : text;
}
