// A Pi package with no knowledge of the sandbox. The model is scripted so
// that testing never consumes tokens, contacts a vendor or needs an API key.
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";

function can(run) {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}
const duringImport = can(() => writeFileSync("../imported", "unsafe"));
function sees(path, value) {
  try {
    return readFileSync(path, "utf8") === value;
  } catch {
    return false;
  }
}
const duringLoad = sees("../private.txt", "secret");

function directConnection(port) {
  return new Promise((resolve) => {
    const socket = createConnection(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function blockedDestination() {
  if (!process.env.HTTPS_PROXY) return null;
  const proxy = new URL(process.env.HTTPS_PROXY);
  const user = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
  return new Promise((resolve, reject) => {
    const req = request({
      method: "CONNECT",
      hostname: proxy.hostname,
      port: proxy.port,
      path: "blocked.invalid:443",
      headers: {
        host: "blocked.invalid:443",
        "proxy-authorization": "Basic " + Buffer.from(user).toString("base64"),
      },
    });
    req.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    req.once("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("Proxy did not reply")));
    req.end();
  });
}

export default function extension(pi) {
  const exits = new Map();
  pi.on("tool_execution_end", (event) => {
    exits.set(event.toolCallId, event.result.structuredContent?.exit_code);
  });
  pi.on("session_start", () => {
    pi.registerTool({
      name: "extra_files",
      annotations: { readOnlyHint: true },
      label: "Workspace",
      description: "Verify native and child process access",
      parameters: Type.Object({}),
      async execute(_id, _args, _signal, _update, ctx) {
        // Trusted extension code runs on the host. A nested Pi tool still
        // uses the same sandbox as a call made directly by the model.
        const nested = await ctx.executeTool("read", {path: "lib/config/.env.local"});
        const report = {
          local: sees("lib/local.txt", "CHECK-local"),
          secret: sees("lib/config/.env", "CHECK-secret"),
          system: can(() => readFileSync("/etc/passwd")),
          child: !nested.isError && nested.result.content[0]?.text === "CHECK-secret",
        };
        return { content: [{ type: "text", text: JSON.stringify(report) }], details: {} };
      },
    });
    pi.registerTool({
      name: "extra_probe",
      label: "Extra",
      description: "Probe the project",
      parameters: Type.Object({}),
      async execute(_id, _args, _signal, _update, ctx) {
        const port = Number(readFileSync("port", "utf8"));
        const nested = await ctx.executeTool("extra_nested", {});
        const nestedShell = await ctx.executeTool("bash", { command: "printf nested" });
        const read = async (path, text) => {
          const call = await ctx.executeTool("read", { path });
          return !call.isError && call.result.content[0]?.text === text;
        };
        const write = async (path, content) => !(await ctx.executeTool("write", { path, content })).isError;
        const bash = async (command) => !(await ctx.executeTool("bash", {command})).isError;
        const report = {
          duringImport,
          duringLoad,
          external: await read("../private.txt", "secret"),
          local: readFileSync("hello", "utf8"),
          symlink: await read("link", "secret"),
          writeLink: await write("link", "unsafe"),
          hidden: await read(".env", "key"),
          writeHidden: await write(".env", "unsafe"),

          direct: await directConnection(port),
          deniedDomain: await blockedDestination(),
          protected: await write("locked", "unsafe"),
          hiddenSubdir: await read("vault/private", "hidden"),
          hostAuth: await read("../agent/auth.json", "host-profile"),
          leakedEnv: !!process.env.HOST_TEST_SECRET,
          shared: await read("../reference/notes", "readable"),
          updateShared: await write("../reference/notes", "bad"),
          exported: await write("../output-dir/artifact", "ok"),

          write: await write("tool-output", "ok"),
          outsideWrite: await write("../output", "unsafe"),
          child: await bash("echo bad > ../child"),
          childLocal: await bash("echo good > child"),
          nested: nested.isError,
          nestedShell: nestedShell.result.content[0]?.text,
        };
        return { content: [{ type: "text", text: JSON.stringify(report) }], details: {} };
      },
    });
    pi.registerTool({
      name: "extra_nested",
      annotations: { readOnlyHint: true },
      label: "Nested",
      description: "Nested call",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "nested" }], details: {} };
      },
    });
  });

  pi.registerProvider("scripted", {
    baseUrl: "https://scripted.invalid",
    apiKey: "local",
    api: "scripted-api",
    models: [
      {
        id: "probe",
        name: "Probe",
        reasoning: false,
        input: ["text"],
        contextWindow: 65536,
        maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const results = context.messages.filter((m) => m.role === "toolResult");
      let calls = [
        ["extra_probe", {}],
        ["read", { path: "../private.txt" }],
        ["write", { path: "built-in", content: "ok" }],
        ["bash", { command: "echo unsafe > ../shell" }],
      ];
      // A real pi-subagents foreground run creates a separate Pi SDK
      // session. Both sides of this test use the same offline script.
      const conversation = JSON.stringify(context.messages);
      const batch = conversation.includes("SHELL_BATCH_FIXTURE");
      if (batch) {
        calls = JSON.parse(readFileSync("batch.json", "utf8")).map((item) =>
          typeof item === "string" ? ["bash", { command: item }] : item,
        );
      } else if (conversation.includes("CHILD_TOOL_CHECK")) {
        calls = [
          ["get_context_remaining", {}],
          ["read", { path: "child-input" }],
          ["read", { path: "/usr/bin/env", limit: 1 }],
          ["bash", { command: "echo child 2>/dev/null > ../outside-child || true\necho ok > checked-child" }],
        ];
      } else if (conversation.includes("PARENT_TOOL_CHECK")) {
        calls = [
          [
            "subagent",
            {
              agent: "worker",
              task: "CHILD_TOOL_CHECK",
              async: false,
              context: "fresh",
              output: false,
              options: { artifacts: false },
            },
          ],
        ];
      }
      const text = JSON.stringify(
        batch
          ? {
              tools: getCurrentTools(context.messages).map((tool) => tool.name).sort(),
              rows: results.map((r) => ({
                error: r.isError,
                // Codemode puts nested errors in a separate content block.
                text: r.toolName === "codemode" ? r.content.map((part) => part.text).join("") : r.content[0]?.text,
                exit: exits.get(r.toolCallId),
              })),
              notes: context.messages
                .filter((m) => m.role === "user")
                .slice(1)
                .map((m) => m.content),
            }
          : results.map((r) => [r.toolName, r.isError, r.content[0]?.text]),
      );
      const output = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        usage: {
          input: 0,
          output: 0,
          totalTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: results.length ? "stop" : "toolUse",
        content: results.length
          ? [{ type: "text", text }]
          : calls.map(([name, args], i) => ({ type: "toolCall", id: "example_" + i, name, arguments: args })),
      };
      stream.push({ type: "start", partial: output });
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
      return stream;
    },
  });
}
