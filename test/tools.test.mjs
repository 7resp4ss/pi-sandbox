import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { localExtensions } from "../dist/filesystem.js";
import { project } from "./support.mjs";

function fixture(t) {
  const p = project(t);
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(p.cwd, "scenario.ts"));
  const batch = async (mode, calls, tools = {}, flags = [], network = {}) => {
    writeFileSync(join(p.agent, "sandbox.json"), JSON.stringify({
      network: { model: false, ...network }, tools, extensions: ["./scenario.ts"],
    }));
    writeFileSync(join(p.cwd, "batch.json"), JSON.stringify(calls));
    const { stdout } = await p.run([mode, "--", "--no-session", "--provider", "scripted", "--model", "probe", ...flags, "-p", "SHELL_BATCH_FIXTURE"]);
    return JSON.parse(stdout);
  };
  return { ...p, batch };
}

test("real /tmp is readable in r, writable in w, and cannot redirect file tools outside their grants", async (t) => {
  const { root, batch } = fixture(t);
  const dir = mkdtempSync("/tmp/pi-sandbox-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "input");
  // Pi may execute reads and edits concurrently in the same batch.
  const editable = join(dir, "edit");
  const writable = join(dir, "sub", "inventory.py");
  const outside = join(root, "outside");
  writeFileSync(data, "test-data");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(dir, "alias"));
  const content = "a".repeat(23750);
  const calls = [
    ["read", { path: data }], ["read", { path: realpathSync(data) }],
    ["write", { path: writable, content }],
    ["edit", { path: editable, edits: [{ oldText: "test-data", newText: "edited" }] }],
    "printf shell > " + join(dir, "shell"),
    ["read", { path: join(dir, "alias") }], ["write", { path: join(dir, "alias"), content: "outside-edit" }],
  ];
  for (const mode of ["--read-only", "--workspace-write", "--yolo"]) {
    writeFileSync(editable, "test-data");
    const { rows } = await batch(mode, calls);
    assert.deepEqual(rows.slice(0, 2).map((r) => r.text), ["test-data", "test-data"]);
    if (mode === "--read-only") {
      for (const r of rows.slice(2)) assert.ok(r.error, JSON.stringify(r));
      assert.equal(readFileSync(editable, "utf8"), "test-data");
      assert.equal(existsSync(writable), false);
      assert.equal(existsSync(join(dir, "shell")), false);
    } else if (mode === "--workspace-write") {
      for (const r of rows.slice(0, 5)) assert.ok(!r.error, JSON.stringify(r));
      assert.equal(readFileSync(editable, "utf8"), "edited");
      assert.equal(readFileSync(writable, "utf8"), content);
      assert.equal(readFileSync(join(dir, "shell"), "utf8"), "shell");
      assert.equal(readFileSync(outside, "utf8"), "outside");
      assert.ok(rows[5].error && rows[6].error);
    } else {
      for (const row of rows) assert.equal(row.error, false, row.text);
      assert.equal(readFileSync(editable, "utf8"), "edited");
      assert.equal(readFileSync(outside, "utf8"), "outside-edit");
    }
  }
});

test("MCP and plugin capabilities apply to declarations, direct calls and codemode", async (t) => {
  const { agent, root, batch } = fixture(t);
  const log = join(root, "calls");
  const config = { command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp.mjs"), log], exposure: "direct" };
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { "dev-lab": config } }));
  const query = "mcp__dev_lab__unmarked";
  const update = "mcp__dev_lab__update";
  const calls = [
    [query, {}], [update, {}], ["extra_nested", {}],
    ["codemode", { code: "text(await tools." + query + "({}))" }],
  ];
  const capabilities = {
    "mcp:dev-lab": ["network"], [query]: ["read"], [update]: ["remoteWrite"], "plugin:scenario": ["write"],
  };
  const network = { allowedDomains: ["unrelated.invalid"], allowedTools: ["mcp:dev-lab"] };
  const flags = ["--tools", "+codemode"];
  const blocked = await batch("--read-only", calls, { capabilities, allow: ["*"] }, flags, {
    ...network, allowedTools: ["mcp:other"],
  });
  for (const name of [query, update, "extra_nested"]) assert.ok(!blocked.tools.includes(name));
  for (const i of [0, 3]) assert.match(blocked.rows[i].text, /requires network.allowedTools/);
  assert.match(blocked.rows[1].text, /remoteWrite disabled/);
  assert.match(blocked.rows[2].text, /write disabled/);
  assert.equal(existsSync(log), false);

  const read = await batch("--read-only", calls, { capabilities }, flags, network);
  assert.ok(read.tools.includes(query) && !read.tools.includes(update));
  for (const i of [0, 3]) assert.match(read.rows[i].text, /pong/);
  assert.equal(readFileSync(log, "utf8"), "unmarked\nunmarked\n");
  const write = await batch("--workspace-write", calls.slice(1, 3), { capabilities }, [], network);
  assert.match(write.rows[0].text, /requires interactive approval/);
  assert.equal(write.rows[1].text, "nested");
  assert.equal(readFileSync(log, "utf8"), "unmarked\nunmarked\n");
  const allowed = await batch("--workspace-write", [calls[1]], { capabilities, allow: [update] }, [], network);
  assert.match(allowed.rows[0].text, /pong/);
  const host = await batch("--yolo", [calls[1]], { capabilities, deny: ["mcp:*"] });
  assert.match(host.rows[0].text, /pong/);
  assert.equal(readFileSync(log, "utf8"), "unmarked\nunmarked\nupdate\nupdate\n");
});

test("shared resource listings check every server without combining their network grants", async (t) => {
  const { agent, root, batch } = fixture(t);
  const server = (name) => ({
    command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp.mjs"), join(root, name)], exposure: "direct",
  });
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { first: server("one"), second: server("two") } }));
  const list = "list_mcp_resources";
  const result = await batch("--read-only", [
    [list, {}], [list, { server: " " }], [list, { server: "first" }], [list, { server: "second" }],
  ], { capabilities: { "mcp:first": ["network"], "mcp:second": ["network"] }, allow: ["*"] }, [], {
    allowedTools: ["mcp:first"],
  });
  assert.ok(result.tools.includes(list));
  for (const i of [0, 1, 3]) assert.match(result.rows[i].text, /requires network.allowedTools/);
  assert.match(result.rows[2].text, /lab:\/\/notes/);
  assert.equal(readFileSync(join(root, "one"), "utf8"), "list\n");
  assert.equal(existsSync(join(root, "two")), false);
});

test("a host Pi profile inside shared /tmp stays private from file tools and Bash", async (t) => {
  const { run, cwd } = project(t);
  const profile = mkdtempSync("/tmp/pi-profile-test-");
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const path = join(profile, "private.txt");
  writeFileSync(path, "profile secret");
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(cwd, "scenario.ts"));
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([
    ["read", { path }], ["write", { path: realpathSync(path), content: "changed" }],
    "cat " + path + "; printf changed > " + path,
  ]));
  const { stdout } = await run([
    "--workspace-write", "--no-network", "--", "-e", "./scenario.ts", "--no-session",
    "--provider", "scripted", "--model", "probe", "-p", "SHELL_BATCH_FIXTURE",
  ], { PI_CODING_AGENT_DIR: profile });
  const { rows } = JSON.parse(stdout);
  assert.ok(rows[0].error && rows[1].error);
  assert.doesNotMatch(stdout, /profile secret/);
  assert.equal(readFileSync(path, "utf8"), "profile secret");
});

test("w protects local extension entries selected with Pi flags in both writable roots", async (t) => {
  const { cwd, batch } = fixture(t);
  const dir = mkdtempSync("/tmp/pi-sandbox-plugin-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(cwd, "helper.ts");
  const shared = join(dir, "shared.ts");
  const original = "export default function extension() {}\n";
  for (const file of [entry, shared]) writeFileSync(file, original);
  const flags = ["-e", "./helper.ts", "--extension", pathToFileURL(shared).href];
  const calls = [
    ["write", { path: "helper.ts", content: "updated" }],
    "printf updated > " + shared,
    ["write", { path: "business.ts", content: "ok" }],
  ];
  const restricted = await batch("--workspace-write", calls, {}, flags);
  assert.match(restricted.rows[0].text, /write-protected/);
  for (const file of [entry, shared]) assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(join(cwd, "business.ts"), "utf8"), "ok");
  const allowed = await batch("--yolo", calls, {}, flags);
  for (const row of allowed.rows) assert.equal(row.error, false, row.text);
  for (const file of [entry, shared]) assert.equal(readFileSync(file, "utf8"), "updated");
  assert.deepEqual(await localExtensions(["--system-prompt", "-e", "--", "--extension", entry]), []);
});

test("plugin and MCP selectors block real calls, while yolo bypasses deny, ask and the default", async (t) => {
  const { agent, root, batch } = fixture(t);
  const log = join(root, "calls");
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({
    mcpServers: { lab: { command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp.mjs"), log], exposure: "direct" } },
  }));
  const tools = { deny: ["plugin:scenario", "mcp:lab"], allow: ["*"], ask: ["extra_nested"], default: "deny" };
  const calls = [["mcp__lab__ping", {}], ["extra_nested", {}]];
  const denied = await batch("--workspace-write", calls, tools);
  assert.ok(!denied.tools.includes("extra_nested"));
  assert.ok(!denied.tools.includes("mcp__lab__ping"));
  for (const r of denied.rows) assert.match(r.text, /Sandbox denied tool/);
  assert.equal(existsSync(log), false);
  const prompt = await batch("--read-only", calls, { ask: ["plugin:*", "mcp:*"] });
  for (const r of prompt.rows) assert.match(r.text, /requires interactive approval/);
  assert.equal(existsSync(log), false);
  const enabled = await batch("--yolo", calls, tools);
  assert.match(enabled.rows[0].text, /pong/);
  assert.equal(enabled.rows[1].text, "nested");
  assert.equal(readFileSync(log, "utf8"), "ping\n");
});

test("MCP and extension annotations gate declarations, direct calls and nested calls", async (t) => {
  const { agent, root, batch } = fixture(t);
  const log = join(root, "calls");
  const calls = ["mcp__lab__ping", "mcp__lab__unmarked", "mcp__lab__update", "mcp__lab__overwrite",
    "list_mcp_resources", "extra_nested", "extra_probe"].map((name) => [name, {}]);
  calls.push(["codemode", { code: "text(await tools.mcp__lab__update({}))" }]);
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({
    mcpServers: { lab: { command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp.mjs"), log], exposure: "direct" } },
  }));
  const records = () => readFileSync(log, "utf8").trim().split("\n").sort();
  const flags = ["--tools", "+codemode"];
  const restricted = await batch("--read-only", calls, { allow: ["*"] }, flags);
  for (const i of [0, 4, 5]) {
    assert.ok(restricted.tools.includes(calls[i][0]));
    assert.equal(restricted.rows[i].error, false);
  }
  for (const i of [1, 2, 3, 6]) {
    assert.ok(!restricted.tools.includes(calls[i][0]));
    assert.match(restricted.rows[i].text, /Sandbox denied tool .* in read-only mode/);
  }
  assert.match(restricted.rows[7].text, /Sandbox denied tool mcp__lab__update/);
  assert.deepEqual(records(), ["list", "ping"]);

  const trusted = await batch("--read-only", calls.slice(0, 4), {
    readOnly: ["mcp:lab"], deny: ["mcp__lab__ping"], allow: ["*"],
  });
  assert.ok(trusted.tools.includes("mcp__lab__unmarked"));
  assert.match(trusted.rows[1].text, /pong/);
  for (const i of [0, 2, 3]) assert.match(trusted.rows[i].text, /Sandbox denied tool/);
  assert.deepEqual(records(), ["list", "ping", "unmarked"]);

  const writable = await batch("--workspace-write", calls.slice(1, 4));
  assert.match(writable.rows[0].text, /pong/);
  assert.match(writable.rows[1].text, /pong/);
  assert.match(writable.rows[2].text, /requires interactive approval/);
  assert.deepEqual(records(), ["list", "ping", "unmarked", "unmarked", "update"]);
  const permitted = await batch("--workspace-write", [calls[3]], { allow: ["mcp__lab__overwrite"] });
  assert.match(permitted.rows[0].text, /pong/);
  const host = await batch("--yolo", [calls[3]], { deny: ["mcp:*"] });
  assert.match(host.rows[0].text, /pong/);
  assert.equal(records().filter((name) => name === "overwrite").length, 2);
});

test("MCP rules use the configured ID for normalized names, nested calls and resource listings", async (t) => {
  const { agent, root, batch } = fixture(t);
  const log = join(root, "calls");
  const server = "dev-lab";
  const config = { command: process.execPath, args: [join(import.meta.dirname, "fixtures/mcp.mjs"), log], exposure: "direct" };
  writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { [server]: config } }));
  const calls = [
    ["mcp__dev_lab__ping", {}],
    ["codemode", { code: "text(await tools.mcp__dev_lab__ping({}))" }],
    ["list_mcp_resources", {}],
    ["list_mcp_resources", { server: " " }],
    ["read_mcp_resource", { server: " dev-lab ", uri: "lab://notes" }],
  ];
  const flags = ["--tools", "+codemode"];
  const denied = await batch("--workspace-write", calls, { deny: ["mcp:dev-lab"] }, flags);
  for (const row of denied.rows) assert.match(row.text, /Sandbox denied tool/);
  assert.equal(existsSync(log), false);
  const allowed = await batch("--workspace-write", calls, { allow: ["mcp:dev-lab"] }, flags);
  for (const row of allowed.rows) assert.ok(!row.error, row.text);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").sort(), ["list", "list", "ping", "ping", "read"]);
  const limited = await batch("--workspace-write", [
    ["list_mcp_resources", {}], ["list_mcp_resources", { server }], ["read_mcp_resource", { server, uri: "lab://notes" }],
  ], { default: "deny", allow: ["mcp:dev-lab"] });
  assert.ok(limited.tools.includes("list_mcp_resources") && limited.tools.includes("read_mcp_resource"));
  assert.match(limited.rows[0].text, /Sandbox denied tool/);
  assert.match(limited.rows[1].text, /lab:\/\/notes/);
  assert.match(limited.rows[2].text, /sample/);
});

test("explicit /tmp protections cover public and real paths, with yolo bypassing both", async (t) => {
  const { agent, run, cwd } = fixture(t);
  const dir = mkdtempSync("/tmp/pi-sandbox-deny-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secret = join(dir, "private");
  const locked = join(dir, "locked");
  writeFileSync(secret, "secret");
  writeFileSync(locked, "protected");
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({
    network: { model: false }, extensions: ["./scenario.ts"],
    filesystem: { denyRead: [secret], denyWrite: [locked] },
  }));
  const calls = [
    ["read", { path: secret }], ["read", { path: realpathSync(secret) }],
    ["write", { path: locked, content: "edited" }], ["write", { path: realpathSync(locked), content: "edited" }],
    "printf edited > " + locked,
  ];
  writeFileSync(join(cwd, "batch.json"), JSON.stringify(calls));
  for (const mode of ["--workspace-write", "--yolo"]) {
    const { stdout } = await run([mode, "--", "--no-session", "--provider", "scripted", "--model", "probe", "-p", "SHELL_BATCH_FIXTURE"]);
    const rows = JSON.parse(stdout).rows;
    for (const r of rows.slice(0, 4)) assert.equal(r.error, mode !== "--yolo", JSON.stringify(r));
    assert.equal(readFileSync(locked, "utf8"), mode === "--yolo" ? "edited" : "protected");
  }
});
