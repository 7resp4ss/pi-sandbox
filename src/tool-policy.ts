import { basename, dirname, extname } from "node:path";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { childGuardPath } from "./child-extensions.ts";
import { contains } from "./paths.ts";
import { decide, matches, readOnlyBlockedTools, type Policy } from "./config.ts";

const resources = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

// Selectors supplement Pi tool names, including tools registered after startup.
// Keep precedence global: an exact allow cannot override a denied source.
function selectors(name: string, info?: ToolInfo, input?: Record<string, unknown>) {
  // Pi normalizes hyphens and may truncate a tool name. The namespace
  // keeps the original mcp.json server ID as its first alias.
  const namespace = info?.namespace;
  const server = namespace?.name.startsWith("mcp__")
    ? namespace.aliases?.[0] ?? namespace.name.slice(5)
    : /^mcp__(.+?)__/.exec(name)?.[1];
  const path = info?.sourceInfo?.path;
  const aliases: string[] = [];
  if (server) aliases.push("mcp:" + server);
  else if (resources.has(name) || path === "builtin:mcp")
    aliases.push("mcp:" + (typeof input?.server === "string" ? input.server.trim() : ""));
  if (!path) return aliases.length ? aliases : ["plugin:unknown"];
  if (path.startsWith("builtin:") || path === "<inline:sandbox>" || path === childGuardPath) return aliases;
  // A plugin can provide MCP-shaped tools. Keep both sources in the decision.
  const stem = basename(path, extname(path));
  const parent = dirname(path);
  const id = stem === "index" ? basename(["dist", "src", "bundle"].includes(basename(parent)) ? dirname(parent) : parent) : stem;
  return [...aliases, "plugin:" + id, "plugin:" + path];
}

// These adapters predate Pi tool annotations. Restrict compatibility to
// selected packages and their specific queries or guarded delegation tools.
const integrations = new Map([
  ["pi-subagents", new Set(["subagent", "subagent_agents", "subagent_status", "subagent_wait"])],
  ["pi-token-budget", new Set([
    "get_context_remaining", "history_list_windows", "history_list_items", "history_read_item",
    "history_search_contents", "notes_list_files_by_prefix", "notes_read_file", "notes_search_contents",
  ])],
  ["pi-web-access", new Set(["web_enable", "web_search", "fetch_content", "get_search_content", "source_check"])],
  ["rpiv-ask-user-question", new Set(["ask_user_question"])],
  ["pi-plan-mode", new Set(["plan_mode_question", "plan_mode_complete"])],
]);

function readOnlyTool(policy: Policy, name: string, aliases: string[], info?: ToolInfo) {
  const hints = info?.annotations;
  if (hints?.destructiveHint === true || hints?.readOnlyHint === false) return false;
  if (hints?.readOnlyHint === true || matches(policy.tools.readOnly, name, aliases)) return true;
  const path = info?.sourceInfo?.path;
  if (!path || !aliases[0]?.startsWith("plugin:")) return false;
  return policy.extensions.some((root) => {
    const id = basename(root);
    if (!integrations.get(id)?.has(name)) return false;
    // Token budget generates a dedicated entry for each required child.
    return contains(root, path) || (id === "pi-token-budget" && path === policy.budgetChild);
  });
}

export function decisions(pi: ExtensionAPI, policy: Policy) {
  const mode = policy.mode;
  const tools = new Map(pi.getAllTools?.().map((info) => [info.name, info]));
  return (name: string, input?: Record<string, unknown>) => {
    if (mode === "yolo") return "allow";
    if (mode === "read-only" && readOnlyBlockedTools.includes(name)) return "deny";
    const info = tools.get(name);
    const aliases = selectors(name, info, input);
    if (policy.budgetChild && info?.sourceInfo?.path === policy.budgetChild) aliases.push("plugin:pi-token-budget");
    const rules = policy.tools;
    if (mode === "read-only" && aliases.length && !readOnlyTool(policy, name, aliases, info)) return "deny";
    if (resources.has(name) && aliases[0] === "mcp:") {
      // At declaration time a shared resource tool must stay available if
      // any named server is allowed. Calls without a server reach all of
      // them, so apply every configured restriction to those calls.
      const patterns = input ? [...rules.deny, ...rules.ask] : [...rules.ask, ...rules.allow];
      for (const pattern of patterns) {
        if (!pattern.startsWith("mcp:")) continue;
        const selector = pattern.replace(/\*$/, "");
        if (input) aliases.push(selector);
        else {
          const action = decide(rules, name, [...aliases, selector]);
          if (action !== "deny") return action;
        }
      }
    }
    const action = decide(rules, name, aliases);
    if (action === "allow" && aliases.length && info?.annotations?.destructiveHint &&
        !matches(rules.allow, name, aliases)) return "ask";
    return action;
  };
}
