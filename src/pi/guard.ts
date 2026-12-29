import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { install } from "../extension.ts";
import type { Policy } from "../policy/config.ts";
import { decisions } from "../policy/tools.ts";
import { readActivity } from "../runtime/activity.ts";
import { registerTools } from "../runtime/client.ts";
import { configureProxy, readMode, type SwitchMode } from "./mode-switch.ts";

const control = process.env.PI_SANDBOX_CONTROL;
if (!control || process.env.SANDBOX_RUNTIME)
  throw new Error("Start pi with the sandbox extension enabled");
export const startup: Policy = JSON.parse(readFileSync(join(control, "policy.json"), "utf8"));

export function sessionPolicy(owner = process.env.PI_SANDBOX_SESSION): Policy {
  if (!owner) throw new Error("Missing sandbox session");
  return {
    ...startup,
    budgetChild: process.env.PI_SANDBOX_BUDGET_CHILD,
    get mode() { return readMode(control!, owner); },
  };
}

export function guard(pi: ExtensionAPI, policy: Policy, switchMode?: SwitchMode, main = true) {
  if (!main) pi.on("tool_call", () => {
    try { configureProxy(policy.mode, true); }
    catch { return { block: true, reason: "Sandbox session is no longer active" }; }
  });
  const tools = registerTools(pi, policy, control!, main);
  install(pi, policy, () => readActivity(control!), switchMode, tools);
}

// pi-subagents validates the child's *active* tools against its declarations.
// Remember just the tools we hid so a later grant respects the original role.
export default function childGuard(pi: ExtensionAPI) {
  const policy = sessionPolicy();
  const hidden = new Set<string>();
  function sync() {
    const names = pi.getActiveTools();
    const decide = decisions(pi, policy);
    const active = [...new Set([...names, ...hidden])];
    hidden.clear();
    for (const name of active) if (decide(name) === "deny") hidden.add(name);
    const next = active.filter((name) => !hidden.has(name));
    if (next.join() !== names.join()) pi.setActiveTools(next);
  }
  pi.on("session_start", sync);
  pi.on("turn_start", sync);
  guard(pi, policy, undefined, false);
}
