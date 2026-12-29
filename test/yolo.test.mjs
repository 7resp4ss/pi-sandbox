import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listen, project } from "./support.mjs";

const args = ["--no-session", "--provider", "scripted", "--model", "probe"];

function fixture(t) {
  const p = project(t);
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(p.cwd, "scenario.ts"));
  writeFileSync(join(p.agent, "sandbox.json"), JSON.stringify({
    extensions: ["./scenario.ts"], network: { model: false },
  }));
  async function batch(commands, flags = ["--yolo"], tools = []) {
    writeFileSync(join(p.cwd, "batch.json"), JSON.stringify(commands));
    const { stdout } = await p.run([...flags, "--", ...args, ...tools, "-p", "SHELL_BATCH_FIXTURE"]);
    const result = JSON.parse(stdout);
    assert.equal(result.rows.length, commands.length);
    return result;
  }
  return { ...p, batch };
}

test("main, nested and plugin tools have host access in yolo", async (t) => {
  const { root, cwd, batch } = fixture(t);
  let connections = 0;
  const port = await listen(t, createServer((socket) => {
    connections++;
    socket.end();
  }));
  writeFileSync(join(cwd, "hello"), "hello");
  writeFileSync(join(cwd, "port"), String(port));
  writeFileSync(join(root, "private.txt"), "secret");
  const command = 'printf ok > ../marker && printf "%s#%s#%s#%s" "$HOME" "$HOST_TEST_SECRET" "$PI_SANDBOX_CONTROL" "$SANDBOX_RUNTIME"';
  await batch([command], []);
  assert.equal(existsSync(join(root, "marker")), false);
  const { rows } = await batch([
    command,
    'node -e \'require("node:net").connect(' + port + ', "127.0.0.1")\'',
    ["write", { path: "../native", content: "unexpected" }],
    ["extra_probe", {}],
  ]);
  assert.deepEqual(rows[0], { error: false, exit: 0, text: root + "###" });
  assert.equal(rows[1].exit, 0, rows[1].text);
  assert.equal(connections, 2);
  assert.equal(rows[2].error, false);
  const report = JSON.parse(rows[3].text);
  assert.equal(report.direct, true);
  assert.equal(report.external, true);
  assert.equal(report.leakedEnv, false);
  assert.equal(report.childLocal, true);
  assert.equal(report.nestedShell, "nested");
  assert.equal(readFileSync(join(root, "marker"), "utf8"), "ok");
  for (const path of ["native", "child", "output", "imported"])
    assert.equal(existsSync(join(root, path)), true, path);
});

test("host Bash preserves concurrent output, failure status, timeouts and Pi truncation", async (t) => {
  const { batch, root } = fixture(t);
  const { rows } = await batch([
    "printf stdout; printf stderr >&2; exit 7",
    ["bash", { command: "sleep 0.5; printf bad > ../late", timeout: 0.1 }],
    ["bash", { command: "printf bad > ../invalid", timeout: 0 }],
    "head -c 2000000 /dev/zero | tr '\\000' x; printf tail",
    "printf '你好\\n'; printf done",
  ]);
  assert.equal(rows[0].error, true);
  assert.equal(rows[0].exit, 7);
  assert.match(rows[0].text, /stdout/);
  assert.match(rows[0].text, /stderr/);
  assert.match(rows[1].text, /timed out after 0.1 seconds/);
  assert.match(rows[2].text, /Invalid timeout/);
  assert.equal(rows[3].exit, 0);
  assert.match(rows[3].text, /tail\s+\[Showing last .*Full output/);
  assert.deepEqual(rows[4], { error: false, exit: 0, text: "你好\ndone" });
  await delay(550);
  assert.equal(existsSync(join(root, "late")), false);
  assert.equal(existsSync(join(root, "invalid")), false);
});

test("yolo ignores sandbox rules and respects the model tool selection", async (t) => {
  const { batch, root } = fixture(t);
  for (const flag of ["--deny-tool", "--ask-tool"]) {
    const result = await batch(["printf ok"], ["--yolo", flag, "ba*"]);
    assert.equal(result.rows[0].text, "ok");
  }
  for (const [flags, tools, expected] of [
    [[], ["--exclude-tools", "bash"], /Tool bash not found/],
    [[], ["--no-builtin-tools"], /Tool bash not found/],
    [[], ["--tools", "read"], /Tool bash not found/],
  ]) {
    const result = await batch(["printf bad > ../marker"], ["--yolo", ...flags], tools);
    const row = result.rows[0];
    assert.equal(row.error, true);
    assert.match(row.text, expected);
    if (tools.length) assert.ok(!result.tools.includes("bash"));
    assert.equal(existsSync(join(root, "marker")), false);
  }
});

test("RPC abort and worker shutdown stop active host Bash process groups", { timeout: 30000 }, async (t) => {
  const { root, cwd, agent } = fixture(t);
  const worker = spawn(process.execPath, [
    join(import.meta.dirname, "../dist/cli.js"), "--yolo", "--", ...args, "--mode", "rpc", "--no-tools",
  ], { cwd, env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agent } });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  const closed = once(worker, "close");
  const output = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  const send = (id, command) => worker.stdin.write(JSON.stringify({
    id, type: command ? "bash" : "abort_bash", command,
  }) + "\n");
  async function response(id) {
    for (;;) {
      const { value, done } = await output.next();
      assert.ok(!done, "RPC worker closed before " + id);
      const event = JSON.parse(value);
      if (event.id === id && event.type === "response") {
        assert.equal(event.success, true, event.error);
        return event.data;
      }
    }
  }
  async function start(name) {
    send(name, "printf ok > ../" + name + "; (sleep 1; printf bad > ../late-" + name + ") & wait");
    const deadline = Date.now() + 10000;
    while (!existsSync(join(root, name))) {
      if (Date.now() > deadline) assert.fail("RPC Bash did not start");
      await delay(30);
    }
  }
  await start("cancel");
  send("abort");
  assert.equal((await response("cancel")).cancelled, true);
  send("next", "printf recovered");
  assert.equal((await response("next")).output, "recovered");
  await start("shutdown");
  worker.stdin.end();
  assert.equal((await closed)[0], 0);
  await delay(1050);
  for (const name of ["cancel", "shutdown"]) assert.equal(existsSync(join(root, "late-" + name)), false);
});
