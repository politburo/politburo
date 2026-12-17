import { describe, expect, it } from "vitest";
import { proxyLaunch } from "./proxy.ts";

describe("reaching the network through a proxy", () => {
  const proxy = { HTTPS_PROXY: "http://proxy.example.org:3128" };

  it("runs here when no proxy is named", () => {
    expect(proxyLaunch({ env: {}, execArgv: [] })).toEqual({ kind: "direct" });
    expect(proxyLaunch({ env: { HTTPS_PROXY: "" }, execArgv: [] })).toEqual({ kind: "direct" });
  });

  it("starts again with the setting when any proxy variable is named and the setting is off", () => {
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      expect(proxyLaunch({ env: { [name]: "http://proxy.example.org:3128" }, execArgv: [] })).toEqual({
        kind: "relaunch",
      });
    }
  });

  it("runs here when Node already honours the proxy, by the setting or the flag", () => {
    expect(proxyLaunch({ env: { ...proxy, NODE_USE_ENV_PROXY: "1" }, execArgv: [] })).toEqual({
      kind: "direct",
    });
    expect(proxyLaunch({ env: proxy, execArgv: ["--use-env-proxy"] })).toEqual({ kind: "direct" });
    expect(proxyLaunch({ env: { ...proxy, NODE_USE_ENV_PROXY: "0" }, execArgv: [] })).toEqual({
      kind: "relaunch",
    });
  });
});
