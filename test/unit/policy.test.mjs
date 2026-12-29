import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { commandLine } from "../../dist/launcher/bootstrap.js";
import { entries } from "../../dist/entrypoints.js";
import { forMode, parseConfig, parseOptions } from "../../dist/policy/config.js";
import standalone, { decide, install } from "../../dist/extension.js";
import { decisions, inspectTools } from "../../dist/policy/tools.js";
import { project } from "../support.mjs";

test("only explicit leading sandbox flags affect permissions or host configuration", () => {
  const entry = join(import.meta.dirname, "../../dist/extension.js");
  const literal = [
    "--",
    "--sandbox",
    "w",
    "--sandbox-config",
    "other.json",
    "-e",
    entry,
    "--agent-dir",
    "x",
    "--no-session",
  ];
  const mapped = commandLine(["--agent-dir", "profile", "--sandbox=r", "-p", ...literal]);
  assert.deepEqual(mapped, ["--read-only", "--", "-p", ...literal]);
  const parsed = parseOptions(mapped, "/nonexistent-agent");
  assert.equal(parsed.config.mode, "read-only");
  assert.equal(parsed.noSession, false);
  assert.deepEqual(commandLine(["--agent-dir", "dir", "list"]), undefined);
  assert.deepEqual(commandLine(["-p", "list"]), ["--", "-p", "list"]);
  assert.deepEqual(commandLine(["-p", "auth"]), ["--", "-p", "auth"]);
  assert.deepEqual(commandLine(["-ne", "--extension", entry, "--sandbox", "w", "-e", "./other.ts"]), [
    "--workspace-write",
    "--",
    "-ne",
    "-e",
    "./other.ts",
  ]);
  for (const args of [
    ["--sandbox"],
    ["--sandbox", "off"],
    ["--sandbox=r", "--sandbox=w"],
    ["-p", "prompt", "--sandbox", "w"],
    ["--sandbox-config"],
    ["--sandbox-config", "--sandbox-doctor"],
    ["--sandbox-config", "first", "--sandbox-config", "second"],
    ["--system-prompt", "--sandbox=w"],
  ])
    assert.throws(() => commandLine(args), /sandbox/);
  assert.throws(() => parseOptions(["--read-only", "--workspace-write"], "/nonexistent-agent"), /only one/);
});

test("leading options only, read-only wins and prompts do not grant access", () => {
  const { config: base, piArgs } = parseOptions(
    [
      "--read-only",
      "--no-network",
      "--ask-tool",
      "bash",
      "--deny-tool",
      "remote_*",
      "--",
      "-p",
      "--",
      "--allow-write",
      "/tmp",
    ],
    "/nonexistent-agent",
  );
  const config = forMode(base, base.mode, "pi");
  assert.deepEqual(piArgs, ["-p", "--", "--allow-write", "/tmp"]);
  assert.equal(config.network.model, false);
  assert.equal(config.mode, "read-only");
  assert.equal(decide(config.tools, "write"), "deny");
  assert.equal(decide(config.tools, "remote_run"), "deny");
  assert.equal(decide(config.tools, "bash"), "deny");
  assert.equal(decide(config.tools, "powershell"), "deny");
  assert.deepEqual(config.filesystem.allowWrite, []);
  assert.throws(() => parseOptions(["-p", "run", "--read-only"], "/nonexistent-agent"), /before Pi/);
  assert.throws(() => parseOptions(["--api-key", "dummy"], "/nonexistent-agent"), /credentials/);
  assert.throws(
    () => parseOptions(["--read-only", "--allow-write", "dir"], "/nonexistent-agent"),
    /conflicts/,
  );
});

test("only an explicit leading mode flag can authorize YOLO at startup", () => {
  const parse = (args) => parseOptions(args, "/nonexistent-agent");
  for (const args of [["--sandbox", "yolo"], ["--sandbox=yolo"]]) {
    const mapped = commandLine([...args, "-p", "hello"]);
    assert.deepEqual(mapped, ["--yolo", "--", "-p", "hello"]);
    assert.equal(parse(mapped).initialMode, "yolo");
    assert.equal(parse(mapped).config.mode, "workspace-write");
  }
  for (const option of ["--read-only", "--workspace-write", "--yolo", "--no-network"])
    assert.throws(() => parse(["--yolo", option]), /only one|conflicts/);
  assert.throws(() => commandLine(["-p", "hello", "--sandbox=yolo"]), /immediately after pi/);
  assert.throws(() => parse(["-p", "hello", "--yolo"]), /before Pi/);
  assert.equal(parse(commandLine(["-p", "--", "--sandbox=yolo", "--yolo"])).initialMode, "workspace-write");
  assert.equal(parse(["--", "-p", "--", "--yolo"]).initialMode, "workspace-write");
});

test("unknown keys, invalid tool globs and unsupported policy modes are errors", () => {
  for (const raw of [
    { mode: "off" },
    { mode: "yolo" },
    { newMode: "deny" },
    { tools: { ask: ["a*b"] } },
    { tools: { readOnly: ["a*b"] } },
    { tools: { capabilities: { "a*b": ["read"] } } },
    { tools: { capabilities: { query: [] } } },
    { tools: { capabilities: { query: "read" } } },
    { tools: { capabilities: { query: ["read", "upload"] } } },
    { tools: { capabilities: { ["__proto__"]: ["write"] } } },
    { tools: { capabilities: Object.fromEntries(Array.from({ length: 257 }, (_, i) => ["tool" + i, ["read"]])) } },
    { network: { allowedTools: ["a*b"] } },
    { network: { allowAll: true } },
  ]) {
    assert.throws(() => parseConfig(raw), /Invalid sandbox policy/);
  }
});

test("capabilities set mode limits before tool rules and keep unknown tools compatible", () => {
  const capabilities = {
    lookup: ["read"], draft: ["write"], script: ["exec"], contact: ["network"], query: ["network", "read"],
    publish: ["network", "remoteWrite"], erase: ["destructive"], clear: ["read", "write", "destructive"],
  };
  const names = [...Object.keys(capabilities), "unknown"];
  const pi = { getAllTools: () => names.map((name) => ({ name, sourceInfo: { path: "/plugins/notes.ts" } })) };
  const check = (mode, tools = {}, allowedTools = ["plugin:notes"]) => {
    const config = parseConfig({
      tools: { capabilities, ...tools }, network: { allowedTools, allowedDomains: ["unrelated.invalid"] },
    });
    const action = decisions(pi, { ...config, mode });
    return names.map((name) => action(name, {}));
  };
  assert.deepEqual(check("read-only", { allow: ["*"] }),
    ["allow", "deny", "deny", "deny", "allow", "deny", "deny", "deny", "deny"]);
  assert.deepEqual(check("workspace-write"),
    ["allow", "allow", "ask", "allow", "allow", "ask", "ask", "ask", "allow"]);
  assert.deepEqual(check("workspace-write", { allow: ["*"], deny: ["clear"], ask: ["script"] }, []),
    ["allow", "allow", "ask", "deny", "deny", "deny", "allow", "deny", "allow"]);
  assert.deepEqual(check("workspace-write", { default: "deny", ask: ["query"], allow: ["script", "publish"] }),
    ["deny", "deny", "allow", "deny", "ask", "allow", "deny", "deny", "deny"]);
  assert.deepEqual(check("yolo", { deny: ["*"] }, []), names.map(() => "allow"));
});

test("capabilities accumulate across plugin, server, prefix, exact name and hints", () => {
  const name = "mcp__dev_lab__inspect";
  const info = {
    name, sourceInfo: { path: "/plugins/bridge.ts" }, namespace: { name: "mcp__dev_lab", aliases: ["dev-lab"] },
    annotations: { readOnlyHint: true, destructiveHint: true },
  };
  const pi = { getAllTools: () => [info] };
  const tools = {
    capabilities: {
      "mcp:dev-lab": ["network"], "plugin:bridge": ["write"], "mcp__dev_lab__*": ["remoteWrite"], [name]: ["read"],
    },
  };
  const inspect = (mode, changes, allowedTools = ["mcp:dev-lab"]) => inspectTools(pi, parseConfig({
    mode, tools: { ...tools, ...changes }, network: { allowedTools },
  }))(name, {});
  assert.deepEqual(new Set(inspect("workspace-write").capabilities),
    new Set(["write", "read", "network", "remoteWrite", "destructive"]));
  assert.equal(inspect("read-only", { allow: [name] }).action, "deny");
  assert.equal(inspect("workspace-write").action, "ask");
  assert.equal(inspect("workspace-write", { allow: [name] }).action, "allow");
  assert.equal(inspect("workspace-write", { allow: [name] }, ["mcp:dev_lab"]).action, "deny");
  assert.equal(inspect("workspace-write", { allow: [name], deny: ["plugin:bridge"] }).action, "deny");
});

test("built-in limits survive read declarations and only selected queries inherit proxy access", () => {
  const paths = ["read", "write", "edit", "bash", "powershell"].map((name) => [name, "<inline:sandbox>"]);
  paths.push(["web_search", "/modules/pi-web-access/index.ts"], ["fetch_content", "/other/index.ts"]);
  const pi = { getAllTools: () => paths.map(([name, path]) => ({ name, sourceInfo: { path } })) };
  const policy = parseConfig({
    mode: "read-only", extensions: ["/modules/pi-web-access"],
    tools: { capabilities: { "*": ["read"], fetch_content: ["network"] }, allow: ["*"] },
  });
  const check = decisions(pi, policy);
  assert.equal(check("read"), "allow");
  for (const name of ["write", "edit", "bash", "powershell", "web_search", "fetch_content"])
    assert.equal(check(name), "deny", name);
  policy.network.allowedDomains.push("search.invalid");
  assert.equal(decisions(pi, policy)("web_search"), "allow");
  assert.equal(decisions(pi, policy)("fetch_content"), "deny");
  const writable = inspectTools(pi, { ...policy, mode: "workspace-write" });
  assert.deepEqual(writable("edit").capabilities, ["read", "write"]);
  assert.deepEqual(writable("bash").capabilities, ["read", "exec"]);
});

test("deny wins over ask, then allow and the default, including dynamically named tools", () => {
  const rules = parseConfig({
    tools: {
      default: "deny",
      allow: ["mcp__*", "read"],
      ask: ["mcp__git__*"],
      deny: ["mcp__git__push"],
    },
  }).tools;
  assert.equal(decide(rules, "mcp__git__push"), "deny");
  assert.equal(decide(rules, "mcp__git__status"), "ask");
  assert.equal(decide(rules, "mcp__another__search"), "allow");
  assert.equal(decide(rules, "read"), "allow");
  assert.equal(decide(rules, "read_etc"), "deny");
});

test("read-only integration support is confined to the selected package and registered child entry", () => {
  const budgetChild = "/task/private/child-extension.ts";
  const check = (name, path, annotations, rules = {}, extensions = ["/modules/pi-token-budget", "/modules/pi-subagents"]) => {
    const pi = { getAllTools: () => [{ name, sourceInfo: { path }, annotations }] };
    const policy = parseConfig({ mode: "read-only", extensions, tools: rules });
    return decisions(pi, { ...policy, budgetChild })(name, {});
  };
  assert.equal(check("read", entries.guard), "allow");
  assert.equal(check("read", "/other/guard.js"), "deny");
  assert.equal(check("read", "/other/guard.js", { readOnlyHint: true }, { deny: ["plugin:*"] }), "deny");
  assert.equal(check("mcp__lab__query", "/other/bridge.ts", { readOnlyHint: true },
    { allow: ["mcp:lab"], deny: ["plugin:bridge"] }), "deny");
  assert.equal(check("unknown", undefined), "deny");
  assert.equal(check("subagent", "/modules/pi-subagents/bundle/index.js"), "allow");
  assert.equal(check("subagent", "/other/pi-subagents/bundle/index.js"), "deny");
  assert.equal(check("get_context_remaining", budgetChild), "allow");
  assert.equal(check("get_context_remaining", budgetChild, undefined, {}, []), "deny");
  assert.equal(check("get_context_remaining", budgetChild, undefined, { deny: ["plugin:pi-token-budget"] }), "deny");
  assert.equal(check("get_context_remaining", "/other/child-extension.ts"), "deny");
  assert.equal(check("notes_append_to_file", budgetChild), "deny");
});

test("readOnly supplies missing metadata without overriding other decisions", () => {
  const pi = { getAllTools: () => [
    { name: "inspect", sourceInfo: { path: "/modules/test.ts" } },
    { name: "update", sourceInfo: { path: "/modules/test.ts" }, annotations: { readOnlyHint: false } },
    { name: "clear", sourceInfo: { path: "/modules/test.ts" }, annotations: { readOnlyHint: true, destructiveHint: true } },
    { name: "query", sourceInfo: { path: "/modules/test.ts" }, annotations: { readOnlyHint: true, openWorldHint: true } },
    { name: "retry", sourceInfo: { path: "/modules/test.ts" }, annotations: { idempotentHint: true } },
  ] };
  const check = (mode, tools) => decisions(pi, parseConfig({ mode, tools }));
  const rules = { readOnly: ["plugin:test"], ask: ["inspect"], allow: ["*"] };
  assert.equal(check("read-only", rules)("inspect"), "ask");
  assert.equal(check("read-only", rules)("update"), "deny");
  assert.equal(check("read-only", rules)("clear"), "deny");
  assert.equal(check("read-only", {})("query"), "allow");
  assert.equal(check("read-only", {})("retry"), "deny");
  assert.equal(check("read-only", { capabilities: { update: ["read"] } })("update"), "deny");
  assert.equal(check("read-only", { readOnly: ["inspect"], default: "deny" })("inspect"), "deny");
  assert.equal(check("workspace-write", {})("clear"), "ask");
  assert.equal(check("workspace-write", { deny: ["plugin:*"] })("clear"), "deny");
  assert.equal(check("workspace-write", { allow: ["plugin:test"] })("clear"), "allow");
});

test("server rules can enable a specific resource target without authorizing an unscoped call", () => {
  const name = "list_mcp_resources";
  const pi = { getAllTools: () => [
    { name, sourceInfo: { path: "builtin:mcp" }, annotations: { readOnlyHint: true } },
  ] };
  const check = decisions(pi, parseConfig({
    mode: "read-only",
    network: { allowedTools: ["mcp:dev-one"] },
    tools: { capabilities: { "mcp:*": ["network"] } },
  }));
  assert.equal(check(name), "allow");
  assert.equal(check(name, {}), "deny");
  assert.equal(check(name, { server: "dev-one" }), "allow");
  assert.equal(check(name, { server: "dev-two" }), "deny");
  const review = decisions(pi, parseConfig({
    tools: { capabilities: { "mcp:dev*": ["destructive"] }, allow: ["mcp:dev"] },
  }));
  assert.equal(review(name, { server: "dev" }), "allow");
  assert.equal(review(name, { server: "dev-two" }), "ask");
  assert.equal(review(name, {}), "ask");
  const batch = inspectTools(pi, parseConfig({
    tools: { capabilities: { "mcp:first": ["remoteWrite"], "mcp:second": ["destructive"] } },
  }))(name, {});
  assert.equal(batch.action, "ask");
  assert.equal(batch.warning, "Remote write · Destructive change");
});

function harness() {
  const actions = {};
  return {
    actions,
    pi: {
      on: (name, func) => {
        actions[name] = func;
      },
      registerCommand: (name, command) => {
        actions[name] = command.handler;
      },
    },
  };
}

test("read-only blocks Pi shell calls and user commands before any prompt", async () => {
  const { pi, actions } = harness();
  const base = parseConfig({ tools: { allow: ["*"], ask: ["bash"] } });
  install(pi, forMode(base, "read-only", "pi"));
  const ctx = { hasUI: true, ui: { confirm: () => assert.fail("unexpected prompt") } };
  for (const toolName of ["bash", "powershell"]) {
    const blocked = await actions.tool_call({ toolName, input: { command: "pwd" } }, ctx);
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /read-only/);
  }
  for (const excludeFromContext of [false, true]) {
    const { result } = await actions.user_bash({ command: "pwd", excludeFromContext }, ctx);
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /denied tool bash in read-only mode/);
  }
  const writable = forMode(base, "workspace-write", "pi");
  assert.equal(decide(writable.tools, "bash"), "ask");
  assert.equal(decide(writable.tools, "powershell"), "allow");
});

test("concurrent approvals are serialized, single use and fail closed on cancellation or error", async () => {
  const { pi, actions } = harness();
  install(pi, parseConfig({ tools: { default: "ask" } }));
  const dialogs = [];
  const ctx = {
    hasUI: true,
    ui: { confirm: (title) => new Promise((resolve, reject) => dialogs.push({ title, resolve, reject })) },
  };
  const call = (name) => actions.tool_call({ toolName: name, input: { id: 1 } }, ctx);
  const first = call("first");
  const second = call("second");
  await Promise.resolve();
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].title, /first/);
  dialogs[0].resolve(true);
  assert.equal(await first, undefined);
  assert.match(dialogs[1].title, /second/);
  dialogs[1].reject(new Error("UI lost"));
  assert.equal((await second).block, true);
  const again = call("first");
  await Promise.resolve();
  dialogs[2].resolve(false);
  assert.equal((await again).block, true);
  const blocked = await actions.user_bash({ command: "echo hi" }, { hasUI: false });
  assert.equal(blocked.result.exitCode, 1);
  assert.match(blocked.result.output, /interactive approval/);
});

test("capability approvals explain the effects, cover one call and respect a mode change", async () => {
  const { pi, actions } = harness();
  const policy = parseConfig({
    tools: { capabilities: { deploy: ["network", "exec", "remoteWrite", "destructive"] } },
  });
  install(pi, policy);
  const dialogs = [];
  const ctx = { hasUI: true, mode: "tui", ui: {
    async confirm(title, body) {
      dialogs.push({ title, body });
      if (dialogs.length === 2) policy.mode = "read-only";
      return true;
    },
  } };
  const deploy = () => actions.tool_call({ toolName: "deploy", input: { project: "test" } }, ctx);
  assert.match((await deploy()).reason, /requires network.allowedTools/);
  assert.equal(dialogs.length, 0);
  policy.network.allowedTools.push("deploy");
  assert.equal(await deploy(), undefined);
  assert.match(dialogs[0].body, /Host execution · Remote write · Destructive change\n[\s\S]*"project": "test"/);
  assert.match((await deploy()).reason, /mode changed/);
  assert.match((await deploy()).reason, /read-only mode/);
  assert.equal(dialogs.length, 2);
});

test("each bash call gets one approval for the full command, including all lines", async () => {
  const { pi, actions } = harness();
  install(pi, parseConfig({ tools: { ask: ["bash"] } }));
  const command = "printf one; printf two\nprintf three";
  const seen = [];
  const ctx = {
    hasUI: true,
    ui: {
      async confirm(title, body) {
        assert.match(title, /entire bash command/);
        seen.push(JSON.parse(body).command);
        return seen.length === 1;
      },
    },
  };
  const call = (toolCallId) => actions.tool_call({ toolCallId, toolName: "bash", input: { command } }, ctx);
  assert.equal(await call("first"), undefined);
  actions.tool_execution_end({ toolCallId: "first" });
  assert.equal((await call("second")).block, true);
  assert.deepEqual(seen, [command, command]);
});

test("file access is checked before approval and rechecked when the user accepts", async (t) => {
  const { cwd } = project(t);
  const { pi, actions } = harness();
  const config = parseConfig({ tools: { default: "ask" } });
  install(pi, { ...config, workspace: cwd, read: [], write: [cwd], hidden: [], protected: [] });
  let asked = 0;
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      async confirm() {
        asked++;
        if (asked === 1) symlinkSync("/usr/bin", join(cwd, "new-folder"));
        return true;
      },
    },
  };
  const call = (path) => actions.tool_call({ toolName: "read", input: { path } }, ctx);
  assert.equal((await call("/usr/bin/env")).block, true);
  assert.equal((await call("sub/.env.production")).block, true);
  assert.equal(asked, 0);
  assert.equal((await call("new-folder/env")).block, true);
  assert.equal(asked, 1);
  writeFileSync(join(cwd, "ok"), "local");
  assert.equal(await call("ok"), undefined);
  assert.equal(asked, 2);
});

test("SDK loading without an OS sandbox blocks both execution paths without replacing the host", async () => {
  const { pi, actions } = harness();
  standalone(pi);
  assert.match((await actions.tool_call({ toolName: "extra_tool" }, {})).reason, /No OS sandbox/);
  assert.match((await actions.user_bash({ command: "ls" }, {})).result.output, /No OS sandbox/);
});
