import { describe, expect, it } from "vitest";
import { honoursEnvProxy, proxyLaunch } from "./proxy.ts";

describe("reaching the network through a proxy", () => {
  const proxy = { HTTPS_PROXY: "http://proxy.example.org:3128" };

  it("runs here when no proxy is named", () => {
    expect(proxyLaunch({ env: {}, execArgv: [], version: "22.19.0" })).toEqual({ kind: "direct" });
    expect(proxyLaunch({ env: { HTTPS_PROXY: "" }, execArgv: [], version: "22.19.0" })).toEqual({ kind: "direct" });
  });

  it("starts again with the setting when any proxy variable is named and the setting is off", () => {
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      expect(
        proxyLaunch({ env: { [name]: "http://proxy.example.org:3128" }, execArgv: [], version: "24.0.0" }),
      ).toEqual({
        kind: "relaunch",
      });
    }
  });

  it("runs here when Node already honours the proxy, by the setting or the flag", () => {
    expect(proxyLaunch({ env: { ...proxy, NODE_USE_ENV_PROXY: "1" }, execArgv: [], version: "24.0.0" })).toEqual({
      kind: "direct",
    });
    expect(proxyLaunch({ env: proxy, execArgv: ["--use-env-proxy"], version: "24.5.0" })).toEqual({ kind: "direct" });
    expect(proxyLaunch({ env: { ...proxy, NODE_USE_ENV_PROXY: "0" }, execArgv: [], version: "24.0.0" })).toEqual({
      kind: "relaunch",
    });
  });

  it("refuses on a Node that cannot honour it, with the setting on or off", () => {
    for (const given of [
      { env: proxy, execArgv: [] },
      { env: { ...proxy, NODE_USE_ENV_PROXY: "1" }, execArgv: [] },
      { env: proxy, execArgv: ["--use-env-proxy"] },
    ]) {
      expect(proxyLaunch({ ...given, version: "22.20.0" })).toEqual({ kind: "unsupported", version: "22.20.0" });
    }
  });

  it("knows which Node versions honour NODE_USE_ENV_PROXY in fetch: 22.21 on in the 22 line, and 24 on", () => {
    const versions = ["22.19.0", "22.20.0", "22.21.0", "22.24.0", "23.11.0", "24.0.0", "24.24.0", "25.0.0", "26.15.0"];
    expect(versions.filter(honoursEnvProxy)).toEqual(["22.21.0", "22.24.0", "24.0.0", "24.24.0", "25.0.0", "26.15.0"]);
  });
});
