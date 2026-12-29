import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { project, listen } from "./support.mjs";

const scenario = join(import.meta.dirname, "fixtures", "scenario.ts");
const invocation = ["--no-session", "--provider", "scripted", "--model", "probe", "-p", "run"];

test("a custom profile in read-only mode retains authorized research and hides denied tools", async (t) => {
  const { cwd, agent, profile } = project(t);
  let hits = 0;
  const port = await listen(t, httpServer((_, res) => { hits++; res.end("allowed research"); }));
  const domain = "127.0.0.1:" + port;
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  writeFileSync(join(cwd, "research.ts"), [
    'import { request } from "node:http";',
    'import { Type } from "typebox";',
    'export default function(pi) {',
    '  pi.registerTool({name:"web_search",label:"Research",description:"Read test fixture",parameters:Type.Object({}),',
    '    async execute() {',
    '      const proxy = new URL(process.env.HTTP_PROXY);',
    '      const domain = ' + JSON.stringify(domain) + ';',
    '      const text = await new Promise((resolve, reject) => {',
    '        const auth = Buffer.from(decodeURIComponent(proxy.username)+":"+decodeURIComponent(proxy.password)).toString("base64");',
    '        request({hostname:proxy.hostname,port:proxy.port,path:"http://"+domain+"/",',
    '          headers:{host:domain,"proxy-authorization":"Basic "+auth}}, (res) => {',
    '          let body=""; res.on("data",c=>body+=c); res.on("end",()=>resolve(body));',
    '        }).on("error",reject).end();',
    '      });',
    '      return {content:[{type:"text",text}],details:{}};',
    '    }});',
    '}',
  ].join("\n"));
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([["web_search", {}], ["extra_files", {}]]));
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({
    network: { model: false, allowedDomains: [domain], allowedTools: ["plugin:research"] },
    tools: {
      default: "deny", allow: ["web_search", "read", "extra_*"], deny: ["extra_f*"], ask: ["grep"],
      capabilities: { web_search: ["read", "network"] },
    },
  }));
  const args = ["--read-only", "--", "-e", "./scenario.ts", "-e", "./research.ts", ...invocation.slice(0, -1), "SHELL_BATCH_FIXTURE"];
  const online = JSON.parse((await profile(args)).stdout);
  assert.equal(online.rows[0].text, "allowed research");
  assert.match(online.rows[1].text, /denied tool extra_files/);
  assert.ok(online.tools.includes("web_search") && online.tools.includes("grep"));
  for (const tool of ["extra_files", "subagent", "write", "bash"]) assert.ok(!online.tools.includes(tool));
  const offline = JSON.parse((await profile(["--no-network", ...args])).stdout);
  assert.ok(!offline.tools.includes("web_search"));
  assert.match(offline.rows[0].text, /denied tool web_search .*network disabled/);
  assert.equal(hits, 1);
});

test("read-only blocks the RPC bash command independently of the model's tools", async (t) => {
  const { cwd, run } = project(t);
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  const input = JSON.stringify({ type: "bash", id: "shell", command: "printf launched" }) + "\n";
  const { stdout } = await run([
    "--read-only", "--no-network", "--", "-e", "./scenario.ts", "--no-session", "--no-tools",
    "--provider", "scripted", "--model", "probe", "--mode", "rpc",
  ], {}, input);
  const response = stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.id === "shell");
  assert.equal(response.data.exitCode, 1);
  assert.match(response.data.output, /denied tool bash in read-only mode/);
});

function redirect(t, flags, input = "") {
  const { cwd, root, agent } = project(t);
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ tools: { default: "deny", allow: ["read"] } }));
  writeFileSync(join(root, "input"), input);
  writeFileSync(join(cwd, "sample.txt"), "sample");
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([["extra_probe", {}], ["read", { path: "sample.txt" }]]));
  const fds = ["input", "output", "errors"].map((name, i) => openSync(join(root, name), i ? "w" : "r"));
  try {
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../dist/cli.js"), "--read-only", "--no-network", ...flags],
      {
        cwd,
        timeout: 30000,
        stdio: fds,
        env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent },
      },
    );
    assert.equal(child.status, 0, readFileSync(join(root, "errors"), "utf8"));
    return readFileSync(join(root, "output"), "utf8");
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

test("redirected stdin, stdout and stderr work with files outside the workspace", (t) => {
  const output = redirect(t, ["--", "-e", "./scenario.ts", ...invocation.slice(0, -1)], "SHELL_BATCH_FIXTURE");
  const { rows } = JSON.parse(output);
  assert.match(rows[0].text, /Sandbox denied tool extra_probe/);
  assert.deepEqual(rows[1], { error: false, text: "sample" });
});

test("the sandbox doctor can write diagnostics to redirected host files", (t) => {
  assert.match(redirect(t, ["--doctor"]), /Sandbox self-check passed/);
});

for (const readOnly of [false, true]) {
  test(
    "trusted extension and its nested Pi tool calls in " + (readOnly ? "read-only" : "write") + " mode",
    async (t) => {
      const { root, cwd, agent, run } = project(t);
      mkdirSync(join(root, "reference"));
      mkdirSync(join(root, "output-dir"));
      writeFileSync(join(root, "private.txt"), "secret");
      writeFileSync(join(root, "reference", "notes"), "readable");
      writeFileSync(join(cwd, ".env"), "key");
      writeFileSync(join(cwd, "hello"), "hello");
      writeFileSync(join(agent, "auth.json"), "host-profile");
      mkdirSync(join(cwd, "vault"));
      writeFileSync(join(cwd, "vault", "private"), "hidden");
      writeFileSync(join(cwd, "locked"), "unchanged");
      symlinkSync("../private.txt", join(cwd, "link"));
      let connected = false;
      const port = await listen(
        t,
        createServer((socket) => {
          connected = true;
          socket.destroy();
        }),
      );
      writeFileSync(join(cwd, "port"), String(port));
      copyFileSync(scenario, join(cwd, "scenario.ts"));
      writeFileSync(
        join(agent, "sandbox.json"),
        JSON.stringify({
          extensions: ["./scenario.ts"],
          filesystem: {
            allowRead: [join(root, "reference")],
            allowWrite: [join(root, "output-dir")],
            denyWrite: ["locked"],
            denyRead: ["vault"],
          },
          tools: { deny: ["extra_nest*"], readOnly: ["extra_probe"] },
        }),
      );
      const { stdout } = await run([...(readOnly ? ["--read-only"] : []), "--no-network", ...invocation]);
      const results = Object.fromEntries(
        JSON.parse(stdout).map(([name, error, text]) => [name, { error, text }]),
      );
      assert.equal(results.extra_probe.error, false, results.extra_probe.text);
      const report = JSON.parse(results.extra_probe.text);
      assert.equal(report.local, "hello");
      assert.equal(report.direct, true);
      assert.equal(report.duringImport, true);
      assert.equal(report.duringLoad, true);
      for (const name of [
        "external",
        "symlink",
        "hidden",
        "leakedEnv",
        "writeHidden",
        "updateShared",
      ]) {
        assert.equal(report[name], false, name);
      }
      assert.equal(report.deniedDomain, 403);
      assert.equal(report.protected, false);
      assert.equal(report.hiddenSubdir, false);
      assert.equal(report.hostAuth, false);
      assert.equal(report.shared, true);
      assert.equal(report.nested, true);
      assert.equal(report.nestedShell, readOnly ? "Sandbox denied tool bash in read-only mode · exec disabled" : "nested");
      assert.equal(report.write, !readOnly);
      assert.equal(report.childLocal, !readOnly);
      assert.equal(results.write.error, readOnly);
      if (readOnly) assert.match(results.bash.text, /denied tool bash in read-only mode/);
      assert.equal(connected, true, "the explicitly selected plugin runs on the host");
      assert.doesNotMatch(results.read.text, /secret/);

      // A Linux tmpfs may accept an attempted write. The host is the oracle.
      for (const name of ["output", "child", "shell"]) {
        assert.equal(existsSync(join(root, name)), false, name);
      }
      assert.equal(readFileSync(join(root, "private.txt"), "utf8"), "secret");
      assert.equal(readFileSync(join(root, "reference", "notes"), "utf8"), "readable");
      assert.equal(readFileSync(join(cwd, "locked"), "utf8"), "unchanged");
      assert.equal(readFileSync(join(cwd, ".env"), "utf8"), "key");
      for (const name of ["tool-output", "child", "built-in"]) {
        assert.equal(existsSync(join(cwd, name)), !readOnly, name);
      }
      assert.equal(existsSync(join(root, "output-dir", "artifact")), !readOnly);
      if (process.platform === "darwin") {
        for (const key of ["writeLink", "outsideWrite", "child"])
          assert.equal(report[key], false, key);
        assert.equal(results.bash.error, true);
      }
    },
  );
}

test("an installed npm extension can be selected without loading other global packages", async (t) => {
  const { cwd, agent, run } = project(t);
  const module = join(agent, "npm", "node_modules", "example-tools");
  mkdirSync(module, { recursive: true });
  copyFileSync(scenario, join(module, "index.ts"));
  writeFileSync(
    join(module, "package.json"),
    JSON.stringify({ name: "example-tools", pi: { extensions: ["./index.ts"] } }),
  );
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:no-such-package"] }));
  writeFileSync(
    join(agent, "sandbox.json"),
    JSON.stringify({
      extensions: ["npm:example-tools"],
      tools: { default: "deny", ask: ["plugin:example-tools"], allow: ["read"] },
    }),
  );
  const { stdout, stderr } = await run(["--no-network", "-ne", ...invocation]);
  const results = JSON.parse(stdout);
  assert.match(results[0][2], /requires interactive approval/);
  assert.match(results[2][2], /denied tool write/);
  assert.match(results[3][2], /denied tool bash/);
  assert.equal(existsSync(join(cwd, "built-in")), false);
  assert.doesNotMatch(stderr, /no-such-package/);
});

test("pi-subagents loads the sandbox hook in its independent foreground SDK session", async (t) => {
  const { root, cwd, agent, run } = project(t);
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  writeFileSync(
    join(agent, "sandbox.json"),
    JSON.stringify({
      extensions: [join(import.meta.dirname, "../node_modules/pi-subagents")],
      network: { model: false },
    }),
  );
  const args = ["--no-network", "--", "-e", "./scenario.ts", ...invocation.slice(0, -1), "PARENT_TOOL_CHECK"];
  const path = join(cwd, "checked-child");
  writeFileSync(join(cwd, "child-input"), "child-read-ok");
  const blocked = await run(["--deny-tool", "bash", ...args]);
  assert.equal(JSON.parse(blocked.stdout)[0][1], false, blocked.stdout);
  assert.match(blocked.stdout, /Tool bash not found/);
  assert.equal(existsSync(path), false);
  const readOnly = await run(["--read-only", ...args]);
  assert.equal(JSON.parse(readOnly.stdout)[0][1], false, readOnly.stdout);
  assert.match(readOnly.stdout, /child-read-ok/);
  assert.match(readOnly.stdout, /Tool bash not found/);
  assert.equal(existsSync(path), false);
  const allowed = await run(args);
  assert.equal(JSON.parse(allowed.stdout)[0][1], false, allowed.stdout);
  assert.match(allowed.stdout, /child-read-ok/);
  assert.match(allowed.stdout, /Sandbox denied read/);
  assert.equal(readFileSync(path, "utf8"), "ok\n");
  writeFileSync(path, "");
  const yolo = await run(["--yolo", ...args.slice(1)]);
  assert.equal(JSON.parse(yolo.stdout)[0][1], false, yolo.stdout);
  assert.doesNotMatch(yolo.stdout, /Sandbox denied/);
  assert.equal(readFileSync(path, "utf8"), "ok\n");
  assert.equal(readFileSync(join(root, "outside-child"), "utf8"), "child\n");
});

test("pi-subagents loads both the guard and token-budget in the same foreground child", async (t) => {
  const { cwd, agent, profile } = project(t);
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  writeFileSync(join(cwd, "child-input"), "child-read-ok");
  const result = await profile([
    "--no-network", "--deny-tool", "bash", "--", "-e", "./scenario.ts",
    ...invocation.slice(0, -1), "PARENT_TOOL_CHECK",
  ]);
  assert.equal(JSON.parse(result.stdout)[0][1], false, result.stdout);
  assert.match(result.stdout, /Agent name: \/root\/agent_[a-f0-9]+; root task:/);
  assert.match(result.stdout, /child-read-ok/);
  assert.match(result.stdout, /Sandbox denied read/);
  assert.match(result.stdout, /Tool bash not found/);
  assert.equal(existsSync(join(cwd, "checked-child")), false);
  const readOnly = await profile([
    "--read-only", "--no-network", "--", "-e", "./scenario.ts",
    ...invocation.slice(0, -1), "PARENT_TOOL_CHECK",
  ]);
  assert.equal(JSON.parse(readOnly.stdout)[0][1], false, readOnly.stdout);
  assert.match(readOnly.stdout, /Agent name: \/root\/agent_[a-f0-9]+; root task:/);
  assert.match(readOnly.stdout, /child-read-ok/);
  assert.match(readOnly.stdout, /Tool bash not found/);
  assert.equal(existsSync(join(cwd, "checked-child")), false);
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({
    tools: { capabilities: { "plugin:pi-token-budget": ["network"] }, allow: ["*"] },
    network: { allowedTools: ["plugin:pi-token-budget"] },
  }));
  const offline = await profile([
    "--read-only", "--no-network", "--", "-e", "./scenario.ts",
    ...invocation.slice(0, -1), "PARENT_TOOL_CHECK",
  ]);
  assert.match(offline.stdout, /Tool get_context_remaining not found/);
  assert.match(offline.stdout, /child-read-ok/);
  assert.doesNotMatch(offline.stdout, /Agent name: \/root\/agent_/);
});

test("the doctor runs an OS check, does not import extensions and ignores project policy", async (t) => {
  const { cwd, agent, run } = project(t);
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "sandbox.json"), '{"network":{"allowedDomains":["untrusted.invalid"]}}');
  writeFileSync(join(cwd, "tools.ts"), 'throw new Error("should not be loaded");');
  const { stdout } = await run([
    "--read-only",
    "--doctor",
    "--allow-domain",
    "example.org:443",
    "--",
    "-e",
    "./tools.ts",
  ]);
  assert.match(stdout, /self-check passed/);
  assert.match(stdout, /read-only/);
  assert.match(stdout, /Pi shell commands and file edits are disabled/);
  assert.match(stdout, /find · (fd|fdfind|missing fd or fdfind)/);
  assert.match(stdout, /grep · (rg|missing rg)/);
  assert.doesNotMatch(stdout, /Shell also has runtime/);
  assert.match(stdout, /example\.org:443/);
  assert.doesNotMatch(stdout, /untrusted\.invalid/);
  const yolo = await run(["--yolo", "--doctor", "--", "-e", "./tools.ts"]);
  assert.match(yolo.stdout, /self-check passed/);
  assert.match(yolo.stdout, /Sandbox yolo in/);
  assert.match(yolo.stdout, /outside sandbox file and network rules/);
  assert.match(yolo.stdout, /Doctor checks the restricted tool process only/);
  assert.deepEqual(readdirSync(agent), []);
});

test("invalid policies, missing files, broad grants and symlink grants never run Pi", async (t) => {
  const { cwd, agent, root, run } = project(t);
  writeFileSync(
    join(cwd, "step.ts"),
    'import fs from "node:fs"; fs.writeFileSync("ran","bad"); export default function() {}',
  );
  symlinkSync(root, join(cwd, "redirect"));
  const args = ["--", "-e", "./step.ts", "--help"];
  for (const extra of [
    ["--config", "missing"],
    ["--allow-write", "./redirect"],
    ["--allow-read", "/"],
  ]) {
    await assert.rejects(run([...extra, ...args]), { code: 1 });
  }
  writeFileSync(join(agent, "sandbox.json"), '{"tools":{"default":"open"}}');
  await assert.rejects(run(args), /Invalid sandbox policy/);
  assert.equal(existsSync(join(cwd, "ran")), false);
});

test("sessions persist per workspace even when the project is read-only", async (t) => {
  const { root, cwd, agent, run } = project(t);
  copyFileSync(scenario, join(cwd, "scenario.ts"));
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ tools: { default: "deny" } }));
  const args = [
    "--read-only",
    "--no-network",
    "--",
    "-e",
    "./scenario.ts",
    "--provider",
    "scripted",
    "--model",
    "probe",
  ];
  await run([...args, "-p", "persistent-probe"]);
  const dir = join(agent, "sandbox-sessions");
  const sessions = () => readdirSync(dir, { recursive: true }).filter((p) => p.endsWith(".jsonl"));
  assert.equal(sessions().length, 1);
  await run([...args, "-c", "-p", "continued-probe"]);
  assert.equal(sessions().length, 1);
  const transcript = readFileSync(join(dir, sessions()[0]), "utf8");
  assert.match(transcript, /persistent-probe/);
  assert.match(transcript, /continued-probe/);
  assert.deepEqual(readdirSync(cwd), ["scenario.ts"]);
  assert.equal(existsSync(join(root, "imported")), true);
});
