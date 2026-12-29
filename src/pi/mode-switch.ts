import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import type { Mode, Policy } from "../policy/config.ts";

export type SwitchMode = (mode: Mode, ctx: ExtensionCommandContext) => Promise<void>;

export const warning = "YOLO gives all tools, extensions and subagents host file, credential and network access.";

// Publish the owner and mode together. A child keeps its launch owner even
// when Pi replaces the foreground session in the same process.
export function readMode(control: string, owner: string): Mode {
  const [active, mode, extra] = readFileSync(join(control, "mode"), "utf8").split("\n");
  if (!owner || active !== owner) throw new Error("Sandbox session is no longer active");
  if (extra === undefined && (mode === "read-only" || mode === "workspace-write" || mode === "yolo")) return mode;
  throw new Error("Cannot determine sandbox mode");
}

function publishMode(control: string, owner: string, mode: Mode) {
  const file = join(control, "mode");
  writeFileSync(file + ".new", owner + "\n" + mode, { mode: 0o600 });
  renameSync(file + ".new", file);
}

let previousClient: EnvHttpProxyAgent | undefined;

// Trusted host extensions may honor these proxies. The OS enforces the
// allowlist in the tool workers independently of these environment hints.
export function configureProxy(mode: Mode, refresh = false) {
  const proxy = process.env.PI_SANDBOX_PROXY;
  const changed = process.env.HTTP_PROXY !== (mode === "yolo" ? undefined : proxy);
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    if (mode === "yolo" || !proxy) delete process.env[key];
    else process.env[key] = proxy;
  }
  // Pi constructs its HTTP client at startup. Refresh it when the proxy
  // changes so fetch() follows the live mode as well as new subprocesses.
  if (proxy && refresh && changed) {
    const next = new EnvHttpProxyAgent({ proxyTunnel: true });
    setGlobalDispatcher(next);
    void previousClient?.close().catch(() => {});
    previousClient = next;
  }
}

// One map per Pi launch. A copied transcript or a reused ID alone must never
// restore a grant. Only the initial session may use a CLI YOLO authorization.
export function sessionModes(control: string, policy: Pick<Policy, "mode" | "defaultMode">) {
  const saved = new Map<string, Mode>();
  let first = true;
  return (pi: ExtensionAPI) => {
    const owner = randomUUID();
    let key: string | undefined;
    pi.on("session_start", (_, ctx) => {
      const session = ctx.sessionManager;
      const next = JSON.stringify([session.getSessionId(), session.getSessionFile()]);
      if (key === next) return;
      const mode = first ? policy.mode : saved.get(next) ?? policy.defaultMode;
      publishMode(control, owner, mode);
      first = false;
      key = next;
      process.env.PI_SANDBOX_SESSION = owner;
      configureProxy(mode, true);
    });
    pi.on("session_shutdown", () => {
      if (!key || process.env.PI_SANDBOX_SESSION !== owner) return;
      try { saved.set(key, readMode(control, owner)); }
      catch { saved.set(key, "read-only"); }
      key = undefined;
      delete process.env.PI_SANDBOX_SESSION;
      configureProxy("read-only", true);
      publishMode(control, "", "read-only");
    });
    return owner;
  };
}

export function modeSwitcher(control: string, owner: string): SwitchMode {
  let generation = 0;
  return async (mode, ctx) => {
    const request = ++generation;
    if (mode === "yolo") {
      const answer = await ctx.ui.input("Type yolo and press Enter to allow host access for ALL tools", "Enter to cancel");
      if (request !== generation || answer?.trim() !== "yolo") return;
    }
    if (process.env.PI_SANDBOX_SESSION !== owner) return;
    readMode(control, owner);
    publishMode(control, owner, mode);
    configureProxy(mode, true);
  };
}
