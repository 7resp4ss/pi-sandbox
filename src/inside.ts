#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requiredChildren } from "./child-extensions.ts";
import { configureProxy, modeSwitcher, sessionModes } from "./mode-switch.ts";
import { workspacePreferences } from "./preferences.ts";
import { guard, sessionPolicy, startup } from "./guard.ts";

// Foreground pi-subagents children are separate SDK sessions. The package
// provides a public hook for requiring an extension even with extensions: [].
function protectChildren(pi: ExtensionAPI, root: string) {
  const load = createRequire(join(root, "package.json"));
  const modulePath = fileURLToPath(new URL("./child-extensions.js", import.meta.url));
  pi.events.emit("pi-token-budget:installation:v1", { configure: { subagents: { modulePath } } });
  let registration: { dispose(): void } | undefined;
  function dispose() {
    registration?.dispose();
    registration = undefined;
    delete process.env.PI_SANDBOX_BUDGET_CHILD;
  }
  pi.on("session_start", (_, ctx) => {
    dispose();
    const api: {
      registerRequiredChildExtensions(input: ReturnType<typeof requiredChildren>): { dispose(): void };
    } = load("pi-subagents/required-child-extensions");
    const required = requiredChildren(ctx.sessionManager.getSessionId());
    registration = api.registerRequiredChildExtensions(required);
    const budget = required.extensions.find((entry) => entry.id === "pi-token-budget");
    if (budget) process.env.PI_SANDBOX_BUDGET_CHILD = budget.path;
  });
  pi.on("session_shutdown", dispose);
  pi.on("tool_call", (event) => {
    if (!registration && /^subagent(?:_|$)/.test(event.toolName))
      return {
        block: true,
        reason: "Sandbox could not register the guard for pi-subagents. Check the package version.",
      };
  });
}

const initial = process.env.PI_SANDBOX_INITIAL;
delete process.env.PI_SANDBOX_INITIAL;
const control = process.env.PI_SANDBOX_CONTROL!;
const policy = initial ? startup : sessionPolicy();
const bindSession = initial ? sessionModes(control, startup) : undefined;
configureProxy(policy.mode);
const args: string[] = initial
  ? JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "args.json"), "utf8"))
  : process.argv.slice(2);
process.title = "pi";
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = "pi";
if (initial && policy.sessions) {
  try {
    const save = workspacePreferences(process.env.PI_CODING_AGENT_DIR!, policy.sessions, policy);
    if (initial === "interactive") process.once("exit", (code) => {
      if (code !== 0) return;
      try { save(); } catch { console.error("Could not save workspace preferences."); }
    });
  } catch {
    console.error("Ignoring invalid workspace preferences.");
  }
}
const { main, parseArgs } = await import("@earendil-works/pi-coding-agent");
// Keep native search available when a running session switches to read-only.
const selection = parseArgs(args);
if ((initial === "interactive" || policy.mode === "read-only") &&
    !selection.tools && !selection.noTools && !selection.noBuiltinTools)
  args.unshift("--tools", "+ls,+find,+grep");
process.argv.splice(2, Infinity, ...args);
const extensions = initial ? policy.extensions : [];
const subagents = extensions.find((path) => path.endsWith("/pi-subagents"));
await main([...extensions.flatMap((path) => ["-e", path]), ...args], {
  extensionFactories: [
    {
      name: "sandbox",
      factory: (pi) => {
        pi.registerFlag("sandbox", {
          type: "string",
          description: "Session mode (r, w or yolo for unrestricted tools)",
        });
        pi.registerFlag("sandbox-config", {
          type: "string",
          description: "Use a trusted sandbox policy file",
        });
        pi.registerFlag("sandbox-doctor", {
          type: "boolean",
          description: "Check sandbox isolation and show the policy",
        });
        const owner = bindSession?.(pi);
        const change = initial === "interactive" && owner ? modeSwitcher(control, owner) : undefined;
        guard(pi, sessionPolicy(owner), change, !!initial);
        if (subagents) protectChildren(pi, subagents);
      },
    },
  ],
});
