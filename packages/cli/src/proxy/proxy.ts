// Calls through the proxy the environment names. Node's `fetch` ignores
// `HTTPS_PROXY` unless the process was started with `NODE_USE_ENV_PROXY=1`
// or `--use-env-proxy`, and a cloud session's traffic must pass its proxy.
// Node reads either only at start-up, and offers a way to turn it on from
// inside a running process (`http.setGlobalProxyFromEnv`) only from 24.14,
// so the entry point starts the CLI once more, with the setting, when a
// proxy is named and the setting is not on. Tried on 22.19.0, 22.20.0,
// 22.21.0, 22.24.0, 24.0.0, 24.4.1, 24.5.0, 24.24.0 and 26.15.0: with the
// setting, `fetch` goes through the proxy from 22.21 and from 24.0; 22.19 and
// 22.20 ignore it, as they do every other way, which is why `engines` admits
// no 22 before 22.21.

/** What the entry point does before running a command. */
export type ProxyLaunch =
  /** Run here: no proxy is named, or Node already honours it. */
  | { readonly kind: "direct" }
  /** Start again with `NODE_USE_ENV_PROXY=1`, so `fetch` honours the proxy named. */
  | { readonly kind: "relaunch" };

/** The variables a proxy is named by, as Node reads them, either case. */
export const PROXY_VARIABLES: readonly string[] = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** The setting that makes Node's `fetch` honour the proxy variables, read at start-up. */
export const USE_ENV_PROXY = "NODE_USE_ENV_PROXY";

/**
 * Set to `1` by the entry point in the CLI it starts again for a proxy, which
 * it starts with a channel between the two: told by this that it was started so,
 * the second process knows the channel is there to say when the first has gone,
 * even when it went before the second could listen.
 */
export const RESTARTED = "POLITBURO_RESTARTED";

export function proxyLaunch(given: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execArgv: readonly string[];
}): ProxyLaunch {
  const { env, execArgv } = given;
  const named = PROXY_VARIABLES.some((name) => (env[name] ?? "") !== "");
  if (!named) return { kind: "direct" };
  if (env[USE_ENV_PROXY] === "1" || execArgv.includes("--use-env-proxy")) return { kind: "direct" };
  return { kind: "relaunch" };
}
