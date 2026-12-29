import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fetch, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { registerRequiredChildExtensions, requiredChildren } from "../../dist/pi/child-extensions.js";
import { forMode, parseOptions } from "../../dist/policy/config.js";
import { install } from "../../dist/extension.js";
import { overview, updateStatus } from "../../dist/ui/status.js";
import { configureProxy, modeSwitcher, readMode, sessionModes } from "../../dist/pi/mode-switch.js";
import { listen, project } from "../support.mjs";

test("switching restores the trusted grants and preserves explicit denials", () => {
  const { config } = parseOptions(
    ["--read-only", "--deny-tool", "edit", "--ask-tool", "bash", "--allow-domain", "example.org"],
    "/nonexistent-agent",
  );
  const read = forMode(config, "read-only", "custom");
  assert.deepEqual(read.tools.deny, ["edit", "write", "bash", "powershell"]);
  assert.deepEqual(read.network.allowedDomains, ["example.org"]);
  const offline = parseOptions(["--no-network"], "/nonexistent-agent").config;
  for (const mode of ["read-only", "workspace-write"])
    assert.ok(forMode(offline, mode, "custom").tools.deny.includes("web_search"));
  const write = forMode(config, "workspace-write", "custom");
  assert.deepEqual(write.network.allowedDomains, ["example.org"]);
  assert.deepEqual(write.tools.deny, ["edit"]);
  assert.deepEqual(write.tools.ask, ["bash"]);
  assert.deepEqual(forMode(config, "yolo", "custom").tools, {
    default: "allow", deny: [], ask: [], allow: [], readOnly: [], capabilities: {},
  });
  assert.deepEqual(forMode(config, "read-only", "pi").network.allowedDomains, ["example.org"]);
  assert.deepEqual(forMode(config, "read-only", "custom"), read);
});

function sessions(t, policy = { mode: "workspace-write", defaultMode: "workspace-write" }) {
  const { root } = project(t);
  const bind = sessionModes(root, policy);
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["PI_SANDBOX_SESSION", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  return (id, file) => {
    const events = {};
    const owner = bind({ on: (type, handler) => { events[type] = handler; } });
    const start = () => events.session_start({}, { sessionManager: { getSessionId: () => id, getSessionFile: () => file } });
    start();
    return {
      start, stop: events.session_shutdown, change: modeSwitcher(root, owner),
      read: () => readMode(root, owner), root, owner,
    };
  };
}

test("a live mode change never needs a persistent session or idle agent and cancels stale confirmations", async (t) => {
  const { root, owner, read, change } = sessions(t)("temporary");
  let confirm;
  const ctx = { isIdle: () => false, hasPendingMessages: () => true,
    ui: { input: () => new Promise((resolve) => { confirm = resolve; }) } };
  const pending = change("yolo", ctx);
  assert.equal(read(), "workspace-write");
  await change("read-only", ctx);
  confirm("yolo");
  await pending;
  assert.equal(read(), "read-only");
  await change("workspace-write", ctx);
  assert.equal(read(), "workspace-write");
  for (const answer of [undefined, "yes", "w", ""]) {
    await change("yolo", { ui: { input: async () => answer } });
    assert.equal(read(), "workspace-write");
  }
  await change("yolo", { ui: { input: async () => "yolo" } });
  assert.equal(read(), "yolo");
  writeFileSync(join(root, "mode"), owner + "\nunknown");
  assert.throws(read, /Cannot determine/);
});

test("YOLO belongs to one session in one launch, including reloads, copies and late confirmations", async (t) => {
  const { agent } = project(t);
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ mode: "read-only" }));
  const options = parseOptions(["--yolo"], agent);
  assert.equal(options.config.mode, "read-only");
  assert.equal(parseOptions(["--workspace-write"], agent).config.mode, "workspace-write");
  const open = sessions(t, { mode: options.initialMode, defaultMode: options.config.mode });
  const first = open("a", "/a.jsonl");
  assert.equal(first.read(), "yolo");
  first.start();
  first.stop();
  const copied = open("a", "/copy.jsonl");
  assert.equal(copied.read(), "read-only");
  assert.throws(first.read, /no longer active/);
  let confirm;
  const pending = copied.change("yolo", { ui: { input: () => new Promise((done) => { confirm = done; }) } });
  copied.stop();
  const other = open("b", "/b.jsonl");
  await other.change("workspace-write", {});
  confirm("yolo");
  await pending;
  assert.equal(other.read(), "workspace-write");
  other.stop();
  const resumed = open("a", "/a.jsonl");
  assert.equal(resumed.read(), "yolo");
  assert.throws(other.read, /no longer active/);
  assert.throws(first.read, /no longer active/);
  await resumed.change("read-only", {});
  resumed.stop();
  const again = open("b", "/b.jsonl");
  assert.equal(again.read(), "workspace-write");
  again.stop();
  assert.equal(sessions(t)("a", "/a.jsonl").read(), "workspace-write");
});

test("an invalid control record revokes the session grant and cannot be saved as YOLO", async (t) => {
  const open = sessions(t);
  const session = open("a", "/a.jsonl");
  writeFileSync(join(session.root, "mode"), session.owner + "\nyolo\ninvalid");
  assert.throws(session.read, /Cannot determine/);
  await assert.rejects(session.change("workspace-write", {}), /Cannot determine/);
  session.stop();
  assert.equal(process.env.PI_SANDBOX_SESSION, undefined);
  assert.throws(session.read, /no longer active/);
  assert.equal(open("a", "/a.jsonl").read(), "read-only");
});

test("stale sessions fail closed for host tools and interactive shell calls", async (t) => {
  const open = sessions(t);
  const current = open("a");
  const events = {};
  const pi = { on: (name, handler) => { events[name] = handler; }, registerCommand() {} };
  const policy = { ...parseOptions([], "/nonexistent-agent").config, get mode() { return current.read(); } };
  install(pi, policy);
  current.stop();
  const next = open("b");
  await next.change("yolo", { ui: { input: async () => "yolo" } });
  const result = await events.tool_call({ toolName: "third_party", input: {} }, {});
  assert.equal(result.block, true);
  assert.match(result.reason, /verify the active session/);
  assert.equal((await events.user_bash({ command: "pwd" }, {})).result.exitCode, 1);
});

test("/sandbox changes only the interactive parent and treats the current mode as a no-op", async () => {
  let command;
  const notices = [];
  const modes = [];
  const pi = {
    on() {},
    registerCommand: (_, definition) => { command = definition; },
    getActiveTools: () => ["read", "bash"],
    getAllTools: () => ["read", "bash"].map((name) => ({ name, sourceInfo: { path: "<inline:sandbox>" } })),
  };
  const ctx = { mode: "tui", ui: { notify: (message) => notices.push(message) } };
  const policy = {
    ...parseOptions([], "/nonexistent-agent").config,
    workspace: "/project", write: [], read: [], hidden: [], protected: [],
  };
  install(pi, policy);
  assert.deepEqual(command.getArgumentCompletions("").map((option) => option.value), ["details"]);
  await command.handler("r", ctx);
  assert.match(notices.pop(), /main interactive terminal/);
  install(pi, policy, undefined, async (mode) => modes.push(mode));
  await command.handler("", ctx);
  assert.deepEqual(notices.pop().split("\n"), [
    "sandbox · workspace-write", "  Files    Writable · cwd + /tmp", "  Shell    Sandboxed", "  Network  No extra domains",
  ]);
  assert.match(command.getArgumentCompletions("w")[0].description, /current/);
  await command.handler("details", { ...ctx, mode: "rpc" });
  assert.match(notices.pop(), /Sandbox workspace-write in \/project[\s\S]+Active · allow → bash · exec\nActive · allow → read · read/);
  await command.handler("off", ctx);
  assert.match(notices.pop(), /Use \/sandbox r/);
  await command.handler("w", ctx);
  assert.match(notices.pop(), /already/);
  await command.handler("r", { ...ctx, mode: "rpc" });
  assert.match(notices.pop(), /interactive terminal/);
  await command.handler(" r ", ctx);
  await command.handler("read-only", ctx);
  await command.handler("yolo", ctx);
  policy.noNetwork = true;
  await command.handler("yolo", ctx);
  assert.match(notices.pop(), /--no-network/);
  assert.deepEqual(command.getArgumentCompletions("y"), []);
  policy.noNetwork = false;
  assert.deepEqual(modes, ["read-only", "read-only", "yolo"]);
});

test("overview stays at four lines and distinguishes active tools, tool rules and the OS boundary", () => {
  const { config } = parseOptions(["--ask-tool", "bash"], "/nonexistent-agent");
  const policy = {
    ...config, read: ["/data"], write: ["/project", "/export"], hidden: Array(200).fill("/project/.env"),
    network: { ...config.network, allowedDomains: ["one.invalid", "two.invalid"] },
  };
  const workspace = overview(policy, ["read"]);
  assert.equal(workspace.split("\n").length, 4);
  assert.match(workspace, /Writable · cwd \+ \/tmp/);
  assert.match(workspace, /Sandboxed · Approval required · Agent tool off/);
  assert.match(workspace, /2 allowlist entries/);
  assert.doesNotMatch(workspace, /\.env|invalid|\/data|\/export/);
  const read = overview({ ...policy, ...forMode(config, "read-only", "pi"), write: [], noNetwork: true }, []);
  assert.match(read, /Read only · cwd \+ \/tmp\n +Shell +Disabled\n +Network +Disabled/);
  const host = overview({ ...policy, mode: "yolo" }, ["bash"]);
  assert.match(host, /YOLO ⚠/);
  assert.match(host, /Network +Host access/);
  assert.doesNotMatch(host, /Approval required/);
});

test("the YOLO warning fits in a compact footer", () => {
  const statuses = [];
  const ctx = {
    mode: "tui",
    ui: {
      setStatus(key, value) { assert.equal(key, "sandbox"); statuses.push(value); },
      theme: { fg(color, text) { assert.equal(color, "warning"); return text; } },
    },
  };
  const policy = { ...parseOptions([], "/nonexistent-agent").config, distribution: "custom" };
  updateStatus(ctx, policy);
  updateStatus(ctx, { ...policy, mode: "yolo" });
  updateStatus(ctx, { ...policy, mode: "yolo", distribution: "pi" });
  assert.deepEqual(statuses, ["sandbox · w", "YOLO ⚠", "sandbox · YOLO ⚠"]);
});

test("shell capability checks agree across the summary, interactive commands and agent calls", async () => {
  const { config } = parseOptions([], "/nonexistent-agent");
  config.tools.capabilities.bash = ["network"];
  config.network.allowedTools.push("*");
  const events = {};
  install({
    on: (name, handler) => { events[name] = handler; }, registerCommand() {},
    getAllTools: () => [{ name: "bash", sourceInfo: { path: "<inline:sandbox>" } }],
  }, config);
  const status = overview(config, ["bash"]);
  assert.equal(status.split("\n").length, 4);
  assert.match(status, /Disabled by policy/);
  assert.match(status, /1 tool grant/);
  const input = { command: "pwd" };
  const { result } = await events.user_bash(input, {});
  const denied = await events.tool_call({ toolName: "bash", input }, {});
  assert.equal(result.output, denied.reason);
  assert.match(denied.reason, /requires network.allowedDomains/);
  config.network.allowedDomains.push("example.org");
  assert.match(overview(config, ["bash"]), /Sandboxed/);
  assert.equal(await events.tool_call({ toolName: "bash", input }, {}), undefined);
});

test("child registration isolates sessions and disposes only its own recovery entry on reload", () => {
  const sessionId = "parent";
  const entry = { id: "pi-token-budget", path: "/first" };
  const handle = registerRequiredChildExtensions({ sessionId, extensions: [entry] });
  assert.throws(() => registerRequiredChildExtensions({ sessionId, extensions: [entry] }), /Duplicate/);
  assert.equal(requiredChildren(sessionId).requireForAllRunners, true);
  assert.deepEqual(requiredChildren(sessionId).extensions.map((item) => item.id), ["pi-sandbox", "pi-token-budget"]);
  assert.deepEqual(requiredChildren("another").extensions.map((item) => item.id), ["pi-sandbox"]);
  handle.dispose();
  const next = registerRequiredChildExtensions({ sessionId, extensions: [{ ...entry, path: "/second" }] });
  handle.dispose();
  assert.equal(requiredChildren(sessionId).extensions[1].path, "/second");
  next.dispose();
  assert.deepEqual(requiredChildren(sessionId).extensions.map((item) => item.id), ["pi-sandbox"]);
});

test("HTTP requests from proxy-aware extensions follow a live yolo grant and revocation", async (t) => {
  const env = { ...process.env };
  const original = getGlobalDispatcher();
  t.after(async () => {
    const current = getGlobalDispatcher();
    setGlobalDispatcher(original);
    if (current !== original) await current.close();
    for (const name of ["PI_SANDBOX_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"]) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  let requests = 0, denials = 0;
  const server = createServer((_, res) => { requests++; res.end("ok"); });
  const url = "http://127.0.0.1:" + await listen(t, server);
  const proxy = createServer();
  proxy.on("connect", (_, socket) => {
    denials++;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  process.env.no_proxy = process.env.NO_PROXY = "";
  process.env.PI_SANDBOX_PROXY = "http://127.0.0.1:" + await listen(t, proxy);
  configureProxy("workspace-write", true);
  await assert.rejects(fetch(url));
  configureProxy("yolo", true);
  assert.equal(await (await fetch(url)).text(), "ok");
  configureProxy("read-only", true);
  await assert.rejects(fetch(url));
  assert.equal(denials, 2);
  assert.equal(requests, 1);
});
