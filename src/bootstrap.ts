import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = dirname(fileURLToPath(import.meta.url));
const management = new Set(["install", "remove", "uninstall", "list", "update", "config"]);

function ownExtension(value: string) {
  if (value === "npm:@7resp4ss/pi-sandbox") return true;
  try {
    const path = realpathSync(value.startsWith("file://") ? fileURLToPath(value) : value);
    return path === dirname(dist) || path === join(dist, "extension.js");
  } catch {
    return false;
  }
}

// Pi applies --agent-dir to PI_CODING_AGENT_DIR before loading extensions.
// The inner Pi always gets a private profile; never forward this host flag.
export function commandLine(argv: string[]) {
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (arg === "--agent-dir") {
      if (!argv[++i]) throw new Error("Expected a directory after --agent-dir");
      continue;
    }
    args.push(arg);
  }
  if (management.has(args[0] ?? "")) return;
  const flags: string[] = [];
  const piArgs: string[] = [];
  let mode: string | undefined;
  // Only leading options belong to the sandbox. Never turn a Pi argument
  // or a prompt into a new filesystem grant or a host configuration path.
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-ne" || arg === "--no-extensions") piArgs.push(arg);
    else if ((arg === "-e" || arg === "--extension") && args[i + 1] && ownExtension(args[i + 1]!)) i++;
    else if (arg === "--sandbox-doctor") flags.push("--doctor");
    else if (arg === "--sandbox" || arg.startsWith("--sandbox=")) {
      const value = arg === "--sandbox" ? args[++i] : arg.slice("--sandbox=".length);
      if (mode) throw new Error("Specify --sandbox only once");
      if (value === "r" || value === "read-only") mode = "--read-only";
      else if (value === "w" || value === "workspace-write") mode = "--workspace-write";
      else if (value === "yolo") mode = "--yolo";
      else throw new Error("Use --sandbox r, --sandbox w or --sandbox yolo");
    } else if (arg === "--sandbox-config") {
      if (flags.includes("--config")) throw new Error("Specify --sandbox-config only once");
      const config = args[++i];
      if (!config || config.startsWith("-")) throw new Error("Expected a path after --sandbox-config");
      flags.push("--config", config);
    } else break;
    i++;
  }
  const rest = args.slice(i);
  const end = rest.indexOf("--");
  const options = end < 0 ? rest : rest.slice(0, end);
  if (options.some((arg) => /^--sandbox(?:[-=]|$)/.test(arg)))
    throw new Error("Place --sandbox options immediately after pi");
  if (mode) flags.push(mode);
  // A one-off -e may also follow regular Pi options. Remove only this
  // package, leaving all other extensions and all literal prompts intact.
  for (let j = 0; j < rest.length; j++) {
    const item = rest[j]!;
    if (item === "--") {
      piArgs.push(...rest.slice(j));
      break;
    }
    if ((item === "-e" || item === "--extension") && rest[j + 1] && ownExtension(rest[j + 1]!)) {
      j++;
      continue;
    }
    piArgs.push(item);
  }
  return [...flags, "--", ...piArgs];
}

// The Pi CLI loads extension factories sequentially, before it handles an
// agent request or reads piped prompts. Replace that CLI, preserving fds,
// process group and status. Never replace an application embedding the SDK.
export function bootstrap() {
  const script = process.argv[1];
  if (!script || process.env.PI_CODING_AGENT !== "true") return false;
  let entry: string;
  try {
    entry = realpathSync(script);
  } catch {
    return false;
  }
  if (entry === join(dist, "inside.js")) return true;
  if (
    !/\/pi-coding-agent\/dist\/(?:bundle\/)?cli\.js$/.test(entry) &&
    !/\/packages\/coding-agent\/(?:src\/cli\.ts|dist\/(?:bundle\/)?cli\.js)$/.test(entry)
  )
    return false;
  try {
    const args = commandLine(process.argv.slice(2));
    if (!args) return true;
    if (!process.execve || !["darwin", "linux"].includes(process.platform))
      throw new Error("Requires the Node.js Pi CLI on macOS or Linux with process.execve");
    const node = process.execPath;
    process.execve(node, [node, join(dist, "cli.js"), ...args], process.env);
  } catch (error) {
    // A thrown extension error is recoverable to Pi. Do not let the CLI
    // continue as an ordinary, unsandboxed agent after a failed handoff.
    console.error("pi-sandbox:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
