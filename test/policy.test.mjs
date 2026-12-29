import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { commandLine } from "../dist/bootstrap.js";
import { childGuardPath } from "../dist/child-extensions.js";
import { forMode, parseConfig, parseOptions } from "../dist/config.js";
import standalone, { decide, install } from "../dist/extension.js";
import { decisions } from "../dist/tool-policy.js";
import { project } from "./support.mjs";

test("only explicit leading sandbox flags affect permissions or host configuration", () => {
  const entry = join(import.meta.dirname, "../dist/extension.js");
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
    { network: { allowAll: true } },
  ]) {
    assert.throws(() => parseConfig(raw), /Invalid sandbox policy/);
  }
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
  assert.equal(check("read", childGuardPath), "allow");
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
  ] };
  const check = (mode, tools) => decisions(pi, parseConfig({ mode, tools }));
  const rules = { readOnly: ["plugin:test"], ask: ["inspect"], allow: ["*"] };
  assert.equal(check("read-only", rules)("inspect"), "ask");
  assert.equal(check("read-only", rules)("update"), "deny");
  assert.equal(check("read-only", rules)("clear"), "deny");
  assert.equal(check("read-only", { readOnly: ["inspect"], default: "deny" })("inspect"), "deny");
  assert.equal(check("workspace-write", {})("clear"), "ask");
  assert.equal(check("workspace-write", { deny: ["plugin:*"] })("clear"), "deny");
  assert.equal(check("workspace-write", { allow: ["plugin:test"] })("clear"), "allow");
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
