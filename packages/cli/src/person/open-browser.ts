import { spawn } from "node:child_process";
import type { Secret } from "@politburo/core";

// Only the desktop settings needed to find the browser. In particular,
// pass no Politburo credentials, command overrides or shell startup files.
const DESKTOP = [
  "PATH",
  "HOME",
  "USER",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "XDG_CONFIG_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
];

export function openBrowser(link: Secret<string>): Promise<boolean> {
  const env = Object.fromEntries(DESKTOP.map((name) => [name, process.env[name]]));
  const url = link.reveal();
  const windows = process.platform === "win32";
  const program = windows ? "rundll32.exe" : process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  const args = windows ? ["url.dll,FileProtocolHandler", url] : [url];
  return new Promise((resolve) => {
    const child = spawn(program, args, { env, stdio: "ignore", shell: false, windowsHide: true });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}
