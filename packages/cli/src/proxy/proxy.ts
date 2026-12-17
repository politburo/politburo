// Calls through the proxy the environment names. Node's `fetch` ignores
// `HTTPS_PROXY` unless the process was started with `NODE_USE_ENV_PROXY=1`
// or `--use-env-proxy`, and a cloud session's traffic must pass its proxy.
// Node reads either only at start-up, and offers a way to turn it on from
// inside a running process (`http.setGlobalProxyFromEnv`) only from 24.14,
// so the entry point starts the CLI once more, with the setting, when a
// proxy is named and the setting is not on. Tried on 22.19.0, 22.20.0,
// 22.21.0, 22.24.0, 24.0.0, 24.4.1, 24.5.0, 24.24.0 and 26.15.0: with the
// setting, `fetch` goes through the proxy from 22.21 and from 24.0; 22.19 and
// 22.20 ignore it, as they do every other way, so there the CLI refuses to
// run rather than call around the proxy.

/** What the entry point does before running a command. */
export type ProxyLaunch =
  /** Run here: no proxy is named, or Node already honours it. */
  | { readonly kind: "direct" }
  /** Start again with `NODE_USE_ENV_PROXY=1`, so `fetch` honours the proxy named. */
  | { readonly kind: "relaunch" }
  /** This Node cannot send `fetch` through a proxy named in the environment. */
  | { readonly kind: "unsupported"; readonly version: string };

/** The variables a proxy is named by, as Node reads them, either case. */
export const PROXY_VARIABLES: readonly string[] = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** The setting that makes Node's `fetch` honour the proxy variables, read at start-up. */
export const USE_ENV_PROXY = "NODE_USE_ENV_PROXY";

export function proxyLaunch(given: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execArgv: readonly string[];
  /** Node's version without the `v`, as `process.versions.node` gives it. */
  readonly version: string;
}): ProxyLaunch {
  const { env, execArgv, version } = given;
  const named = PROXY_VARIABLES.some((name) => (env[name] ?? "") !== "");
  if (!named) return { kind: "direct" };
  // Checked first: an older Node ignores the setting, so with it on the call would still go around the proxy.
  if (!honoursEnvProxy(version)) return { kind: "unsupported", version };
  if (env[USE_ENV_PROXY] === "1" || execArgv.includes("--use-env-proxy")) return { kind: "direct" };
  return { kind: "relaunch" };
}

/** Whether `NODE_USE_ENV_PROXY=1` sends `fetch` through the proxy: 22.21 and later in the 22 line, and 24 and later. */
export function honoursEnvProxy(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}
