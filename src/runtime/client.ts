import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import {
  createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition,
  createLocalBashOperations, createLsToolDefinition, createPowerShellToolDefinition, createReadToolDefinition,
  createWriteToolDefinition, type AgentToolResult, type BashOperations, type ExtensionAPI, type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { expandPath, type Mode, type Policy } from "../policy/config.ts";

export function builtins(cwd: string, host?: NodeJS.ProcessEnv): ToolDefinition<any, any>[] {
  const options = {
    exposeSessionEnvironment: false,
    spawnHook: host ? (ctx: { command: string; cwd: string }) => ({ ...ctx, env: host }) : undefined,
  };
  return [
    createReadToolDefinition(cwd), createLsToolDefinition(cwd), createFindToolDefinition(cwd),
    createGrepToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd),
    createBashToolDefinition(cwd, options), createPowerShellToolDefinition(cwd, options),
  ];
}

type Restricted = Exclude<Mode, "yolo">;
export interface Launch {
  argv: Record<Restricted, string[]>;
  env: NodeJS.ProcessEnv;
  host: NodeJS.ProcessEnv;
}

export interface Call {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  model?: Pick<NonNullable<ExtensionToolContext["model"]>, "id" | "input" | "inputLimits">;
}
export type Request = { id: number; call?: Call };
export type Reply = { id: number } & (
  | { error: string }
  | { update: AgentToolResult<unknown> }
  | { data: string }
  | { result: AgentToolResult<unknown> }
  | { exitCode: number | null }
);

// The only IPC target is a *less* privileged, fixed Pi tool set. Never send
// an extension, environment, model credentials, or a host execution request.
function connect(argv: string[], env: NodeJS.ProcessEnv) {
  // Relay diagnostics without handing the worker a host file descriptor.
  const child = spawn(argv[0]!, argv.slice(1), { env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  child.stderr?.pipe(process.stderr, { end: false });
  if (child.stderr instanceof Socket) child.stderr.unref();
  let next = 0;
  const pending = new Map<number, (message: Reply) => void>();
  function fail() {
    for (const [id, finish] of pending) finish({ id, error: "Sandbox tool process stopped" });
  }
  child.on("error", fail);
  child.on("disconnect", fail);
  child.on("exit", fail);
  child.on("message", (reply: Reply) => pending.get(reply.id)?.(reply));
  function send(message: Request) {
    if (!child.connected) return fail();
    child.send(message, (error) => { if (error) fail(); });
  }
  return {
    child,
    execute(call: Call, signal?: AbortSignal, update?: (value: AgentToolResult<unknown>) => void, data?: (chunk: Buffer) => void) {
      return new Promise<AgentToolResult<unknown> | { exitCode: number | null }>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("aborted"));
        const id = ++next;
        const cancel = () => send({ id });
        signal?.addEventListener("abort", cancel, { once: true });
        child.ref();
        pending.set(id, (reply) => {
          if ("update" in reply) return update?.(reply.update);
          if ("data" in reply) return data?.(Buffer.from(reply.data, "base64"));
          pending.delete(id);
          signal?.removeEventListener("abort", cancel);
          if (!pending.size) child.unref();
          if ("error" in reply) reject(new Error(reply.error));
          else resolve("result" in reply ? reply.result : { exitCode: reply.exitCode });
        });
        send({ id, call });
        child.channel?.unref();
      });
    },
  };
}

export interface Dispatch {
  authorize(id: string, mode: Mode): void;
  finish(id: string): void;
  bash(mode: Mode): BashOperations;
}

// A launcher owns a single control directory per process. Foreground SDK
// children can share both workers and the native file mutation queue.
const workers = new Map<Restricted, ReturnType<typeof connect>>();

export function registerTools(pi: ExtensionAPI, policy: Policy, control: string, main: boolean): Dispatch {
  const launch: Launch = JSON.parse(readFileSync(join(control, "..", "private", "launch.json"), "utf8"));

  const grants = new Map<string, Mode>();
  function worker(mode: Restricted) {
    let client = workers.get(mode);
    if (!client?.child.connected) {
      client = connect(launch.argv[mode], { ...launch.env, PI_SANDBOX_TOOL_MODE: mode });
      workers.set(mode, client);
    }
    return client;
  }
  for (const def of builtins(policy.workspace, launch.host)) {
    pi.registerTool({
      ...def, defaultActive: false,
      async execute(id, input, signal, update, ctx) {
        const mode = grants.get(id);
        grants.delete(id);
        if (!mode || mode !== policy.mode) throw new Error("Sandbox mode changed. Retry the tool call.");
        if (mode === "yolo") return def.execute(id, input, signal, update, ctx);
        const args = input as Record<string, unknown>;
        // The worker has a private HOME. Resolve host-relative grants before
        // sending the request, then recheck the final path inside the OS policy.
        const path = args.path;
        const params = typeof path === "string" && (path === "~" || path.startsWith("~/"))
          ? { ...args, path: expandPath(path, ctx.cwd) } : args;
        const call: Call = { tool: def.name, input: params, cwd: ctx.cwd };
        // Preserve Pi's image support checks without forwarding provider data.
        if (def.name === "read" && ctx.model) {
          const { id, input, inputLimits } = ctx.model;
          call.model = { id, input, inputLimits };
        }
        const response = await worker(mode).execute(call, signal, update);
        if ("exitCode" in response) throw new Error("Invalid sandbox tool result");
        return response;
      },
    });
  }
  pi.on("session_shutdown", () => {
    grants.clear();
    if (!main) return;
    for (const { child } of workers.values()) if (child.connected) child.disconnect();
    workers.clear();
  });
  const local = createLocalBashOperations();
  return {
    authorize: (id, mode) => grants.set(id, mode),
    finish: (id) => { grants.delete(id); },
    bash: (mode) => ({
      async exec(command, cwd, options) {
        if (mode !== policy.mode || mode === "read-only") throw new Error("Shell access changed");
        if (mode === "yolo") return local.exec(command, cwd, { ...options, env: launch.host });
        const input = { command, timeout: options.timeout };
        const response = await worker(mode).execute({ tool: "user_bash", input, cwd }, options.signal, undefined, options.onData);
        if (!("exitCode" in response)) throw new Error("Invalid shell result");
        return response;
      },
    }),
  };
}
