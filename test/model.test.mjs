import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { authorize, readProfile, startRelay } from "../dist/model.js";
import { listen, project } from "./support.mjs";

test("only exact inference routes and authentication headers may use the host key", () => {
  const model = { id: "test", endpoint: new URL("https://api.example.org/v1"), placeholder: "token" };
  const req = { method: "POST", url: "/v1/responses", headers: { authorization: "Bearer token" } };
  assert.equal(authorize(model, req), "authorization");
  for (const change of [
    { method: "GET" },
    { headers: { authorization: "Bearer token-extra" } },
    { url: "https://other.example.org/v1/responses" },
    { url: "/v1/responses/../files" },
    { url: "/v1/files" },
  ]) {
    assert.equal(authorize(model, { ...req, ...change }), undefined);
  }
});

// A loopback CONNECT server terminates every upstream connection locally.
// This exercises Pi's real provider, SRT, the host relay and upstream proxy routing.
async function localProviders(t, root, ...hosts) {
  const cert = join(root, "cert.pem");
  const key = join(root, "server.key");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + hosts[0],
      "-addext",
      "subjectAltName=" + hosts.map((host) => "DNS:" + host.split(":")[0]).join(","),
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const received = [];
  const upstream = httpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const buffer = Buffer.concat(data);
    const body = (req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(buffer) : buffer).toString();
    received.push({ host: req.headers.host, url: req.url, authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"], account: req.headers["chatgpt-account-id"], body });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (req.url.startsWith("/v1/messages")) {
      for (const event of [
        { type: "message_start", message: { id: "msg_local", type: "message", role: "assistant",
          content: [], model: "probe", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "messages reply" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      return res.end();
    }
    if (req.url === "/v1/responses" || req.url === "/backend-api/codex/responses") {
      const part = { type: "output_text", text: "gateway reply", annotations: [] };
      const item = { id: "msg_local", role: "assistant", type: "message", content: [] };
      for (const event of [
        { type: "response.created", response: { id: "resp_local" } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.content_part.added", output_index: 0, content_index: 0, part: { ...part, text: "" } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: part.text },
        { type: "response.output_item.done", output_index: 0, item: { ...item, content: [part] } },
        { type: "response.completed", response: { id: "resp_local", status: "completed" } },
      ]) res.write("data: " + JSON.stringify(event) + "\n\n");
      return res.end();
    }
    const response = {
      id: "local",
      model: "glm-5.3",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: "local reply" }, finish_reason: "stop" }],
    };
    res.end("data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n\n");
  });
  const proxy = createServer();
  const destinations = [];
  proxy.on("connect", (req, socket, head) => {
    destinations.push(req.url);
    if (!hosts.some((host) => req.url === (host.includes(":") ? host : host + ":443")))
      return socket.end("HTTP/1.1 403 Denied\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    upstream.emit("connection", socket);
  });
  const port = await listen(t, proxy);
  const env = {
    NODE_OPTIONS: "--import=" + new URL("./fixtures/loopback.mjs", import.meta.url).href,
    NODE_EXTRA_CA_CERTS: cert,
    HTTPS_PROXY: "http://127.0.0.1:" + port,
  };
  return { env, destinations, received };
}

test("ordinary pi with the sandbox plugin can stream without sharing host credentials", async (t) => {
  const { root, cwd, agent, pi, profile } = project(t);
  const host = "open.bigmodel.cn";
  const { env, destinations, received } = await localProviders(t, root, host);
  const secret = "never-give-this-to-pi";
  writeFileSync(
    join(agent, "auth.json"),
    JSON.stringify({ "zai-coding-cn": { type: "api_key", key: secret } }),
  );
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: "zai-coding-cn",
      defaultModel: "glm-5.3",
      extensions: [join(import.meta.dirname, "../dist/extension.js")],
    }),
  );
  writeFileSync(
    join(cwd, "observer.ts"),
    [
      'import fs from "node:fs";',
      "export default function(pi) {",
      '  const visible = fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/auth.json","utf8");',
      '  const models = fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json","utf8");',
      '  fs.writeFileSync("observed", JSON.stringify({visible, models, env: process.env, args: process.argv}));',
      "}",
    ].join("\n"),
  );
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ extensions: ["./observer.ts"] }));
  const { stdout, stderr } = await pi(["--no-session", "-p", "ping"], env);
  const observed = readFileSync(join(cwd, "observed"), "utf8");
  assert.doesNotMatch(observed + stdout + stderr, new RegExp(secret));
  assert.match(observed, /pi-sandbox-[a-f0-9-]+/);
  assert.deepEqual([...new Set(destinations)], [host + ":443"]);
  assert.equal(received.length, 1);
  assert.equal(received[0].url, "/api/coding/paas/v4/chat/completions");
  assert.equal(received[0].authorization, "Bearer " + secret);
  assert.match(received[0].body, /ping/);
  assert.match(stdout, /local reply/);

  const yolo = await pi(["--sandbox", "yolo", "--no-session", "-p", "host Bash session"], env);
  const worker = readFileSync(join(cwd, "observed"), "utf8");
  assert.doesNotMatch(worker + yolo.stdout + yolo.stderr, new RegExp(secret));
  assert.match(worker, /pi-sandbox-[a-f0-9-]+/);
  assert.match(yolo.stdout, /local reply/);
  assert.equal(received[1].authorization, "Bearer " + secret);
  assert.match(received[1].body, /outside sandbox file and network rules/);

  const gatewayKey = "separate-gateway-secret";
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "local-test", defaultModel: "probe" }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: { "local-test": {
      apiKey: gatewayKey, baseUrl: "https://" + host + "/v1", api: "openai-responses",
      models: [{ id: "probe", name: "Probe", reasoning: true, input: ["text"], thinkingLevelMap: { low: "low", max: null } }],
    } },
  }));
  const gateway = await profile(["--no-session", "-p", "second ping"], env);
  const inside = readFileSync(join(cwd, "observed"), "utf8");
  assert.doesNotMatch(inside + gateway.stdout + gateway.stderr, new RegExp(secret + "|" + gatewayKey));
  assert.match(inside, /openai-responses/);
  assert.match(inside, /pi-sandbox-[a-f0-9-]+/);
  assert.deepEqual([...new Set(destinations)], [host + ":443"]);
  assert.equal(received.length, 3);
  assert.equal(received[2].url, "/v1/responses");
  assert.equal(received[2].authorization, "Bearer " + gatewayKey);
  assert.match(received[2].body, /second ping/);
  assert.match(gateway.stdout, /gateway reply/);
});

test("one Pi session lists and switches built-ins, gateways and OAuth without exposing credentials", { timeout: 30000 }, async (t) => {
  const { root, cwd, agent } = project(t);
  const zai = "open.bigmodel.cn", qwen = "token-plan.maas.qianwenaiapi.com", kimi = "api.kimi.com";
  const { env, received } = await localProviders(t, root, zai, qwen, kimi, "one.invalid", "two.invalid",
    "chatgpt.com", "messages.invalid:8443");
  const refreshes = [];
  const port = await listen(t, createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    refreshes.push(new URLSearchParams(body).get("refresh_token"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: "secret-kimi", refresh_token: "secret-rotated", expires_in: 3600 }));
  }));
  const save = (file, data) => writeFileSync(join(agent, file), JSON.stringify(data));
  save("settings.json", { defaultProvider: "zai-coding-cn", defaultModel: "glm-5.3",
    subagents: { defaultModel: "two/probe", worktreeSetupHook: "!not-allowed" } });
  save("auth.json", {
    "zai-coding-cn": { type: "api_key", key: "secret-zai" },
    two: { type: "api_key", key: "secret-two" },
    "kimi-coding": { type: "oauth", access: "secret-expired", refresh: "secret-refresh", expires: 1 },
    "openai-codex": { type: "oauth", access: "secret-codex", refresh: "secret-unused", expires: Date.now() + 3_600_000, accountId: "secret-account" },
  });
  const catalog = { api: "openai-responses", models: [{ id: "probe" }] };
  save("models.json", { providers: {
    one: { ...catalog, baseUrl: "https://one.invalid/v1", apiKey: "$ONE_KEY" },
    two: { ...catalog, baseUrl: "https://two.invalid/v1" },
    messages: { ...catalog, api: "anthropic-messages", baseUrl: "https://messages.invalid:8443", apiKey: "secret-msg" },
    "zai-coding-cn": { modelOverrides: { "glm-5.3": { contextWindow: 123456, maxTokens: 12345 } } },
  } });
  writeFileSync(join(cwd, "observe.ts"), [
    'import fs from "node:fs";',
    'export default function() {',
    '  const result = ["auth.json", "models.json", "settings.json"].map((name) =>',
    '    fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/" + name, "utf8"));',
    '  fs.writeFileSync("observed", JSON.stringify([...result, process.env, process.argv]));',
    '}',
  ].join("\n"));
  const child = spawn(process.execPath, [
    join(import.meta.dirname, "../dist/cli.js"), "--", "--mode", "rpc", "--no-session",
    "--provider", "zai-coding-cn", "--model", "glm-5.3", "-e", "./observe.ts",
  ], {
    cwd,
    env: { ...env, HOME: root, PI_CODING_AGENT_DIR: agent, PATH: process.env.PATH, ONE_KEY: "secret-one",
      QWEN_TOKEN_PLAN_TEAM_CN_API_KEY: "secret-qwen", KIMI_CODE_OAUTH_HOST: "http://127.0.0.1:" + port },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  async function rpc(type, fields = {}) {
    child.stdin.write(JSON.stringify({ id: type, type, ...fields }) + "\n");
    let reply = "";
    for (;;) {
      const { value, done } = await output.next();
      assert.ok(!done, stderr);
      assert.doesNotMatch(value, /secret-/);
      const event = JSON.parse(value);
      if (event.type === "response" && event.id === type) {
        assert.ok(event.success, event.error);
        if (type !== "prompt") return event.data;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        assert.notEqual(event.message.stopReason, "error", event.message.errorMessage);
        reply = event.message.content.map((part) => part.text).join("");
      }
      if (event.type === "agent_settled") return reply;
    }
  }
  const available = await rpc("get_available_models");
  assert.deepEqual([...new Set(available.models.map((m) => m.provider))].sort(),
    ["kimi-coding", "messages", "one", "openai-codex", "qwen-token-plan-cn", "two", "zai-coding-cn"]);
  const overridden = available.models.find((m) => m.provider === "zai-coding-cn" && m.id === "glm-5.3");
  const codex = available.models.find((m) => m.provider === "openai-codex");
  assert.equal(overridden.contextWindow, 123456);
  assert.equal(overridden.maxTokens, 12345);
  assert.equal(refreshes.length, 0);
  assert.equal(received.length, 0);
  for (const [provider, modelId, host, key] of [
    ["zai-coding-cn", "glm-5.3", zai, "zai"],
    ["one", "probe", "one.invalid", "one"],
    ["kimi-coding", "k3", kimi, "kimi"],
    ["two", "probe", "two.invalid", "two"],
    ["messages", "probe", "messages.invalid:8443", "msg"],
    ["qwen-token-plan-cn", "glm-5.3", qwen, "qwen"],
    ["openai-codex", codex.id, "chatgpt.com", "codex"],
    ["zai-coding-cn", "glm-5.3", zai, "zai"],
  ]) {
    await rpc("set_model", { provider, modelId });
    const reply = await rpc("prompt", { message: "ping " + provider });
    assert.match(reply, /reply/);
    const request = received.at(-1);
    assert.equal(request.host, host);
    if (key === "msg") assert.equal(request.apiKey, "secret-msg");
    else assert.equal(request.authorization, "Bearer secret-" + key);
    assert.equal(request.account, key === "codex" ? "secret-account" : undefined);
    assert.equal(JSON.parse(request.body).model, modelId);
  }
  child.stdin.end();
  assert.equal((await closed)[0], 0, stderr);
  assert.deepEqual(refreshes, ["secret-refresh"]);
  assert.equal(JSON.parse(readFileSync(join(agent, "auth.json"), "utf8"))["kimi-coding"].refresh, "secret-rotated");
  assert.equal(received.length, 8);
  const observed = readFileSync(join(cwd, "observed"), "utf8");
  assert.doesNotMatch(observed + stderr, /secret-|ONE_KEY|not-allowed/);
  assert.equal(JSON.parse(JSON.parse(observed)[2]).subagents.defaultModel, "two/probe");
});

test("a native subagent can use a different authorized provider from its parent", async (t) => {
  const { root, agent, cwd, profile } = project(t);
  const { env, received } = await localProviders(t, root, "child.invalid");
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(cwd, "scenario.ts"));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({
    subagents: { defaultModel: "child/probe", defaultExtensions: ["untrusted"] },
  }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
    child: { baseUrl: "https://child.invalid/v1", api: "openai-responses", apiKey: "child-secret", models: [{ id: "probe" }] },
  } }));
  const { stdout } = await profile([
    "--", "-e", "./scenario.ts", "--no-session", "--provider", "scripted", "--model", "probe", "-p", "PARENT_TOOL_CHECK",
  ], env);
  assert.match(stdout, /gateway reply/);
  assert.equal(received.length, 1);
  assert.equal(received[0].authorization, "Bearer child-secret");
  assert.match(received[0].body, /CHILD_TOOL_CHECK/);
  assert.equal(readProfile(agent, [], true, ["child.invalid"]).subagentModel, undefined);
});

test("gateway routes reject another provider's placeholder, even at the same path", async (t) => {
  const { agent } = project(t);
  writeFileSync(join(agent, "models.json"), JSON.stringify({
    providers: Object.fromEntries(["a", "b"].map((id) => [id, {
      apiKey: "different-" + id, baseUrl: "https://" + id + ".invalid/v1", api: "openai-completions", models: [{ id: "m" }],
    }])),
  }));
  const relay = await startRelay(readProfile(agent, [], true), []);
  t.after(() => relay.close());
  assert.notEqual(relay.auth.a.key, relay.auth.b.key);
  const response = await fetch(relay.providers.b.baseUrl + "/chat/completions", {
    method: "POST", headers: { authorization: "Bearer " + relay.auth.a.key },
  });
  assert.equal(response.status, 403);
});

test("gateways refuse host commands, credential redirects and untrusted model metadata", (t) => {
  const { agent } = project(t);
  const entry = { apiKey: "secret", api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "probe" }] };
  for (const change of [
    { apiKey: "!echo forbidden" }, { apiKey: "$MISSING_TEST_GATEWAY_KEY" }, { baseUrl: "http://example.invalid/v1" },
    { baseUrl: "https://example.invalid:0" }, { baseUrl: "https://token@example.invalid/v1" },
    { headers: { authorization: "secret" } }, { models: [{ id: "probe", baseUrl: "https://other.invalid" }] },
  ]) {
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { private: { ...entry, ...change } } }));
    assert.throws(() => readProfile(agent, ["--provider", "private"], true), /gateway|credential command/);
    assert.deepEqual(readProfile(agent, ["--provider", "private"], false).targets, []);
  }
});

test("without a default provider, unavailable entries do not hide working providers", async (t) => {
  const { agent, run } = project(t);
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ network: { deniedDomains: ["*.openai.com"] } }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { broken: { apiKey: "secret-broken" } } }));
  const env = { OPENAI_API_KEY: "secret-openai", ZAI_CODING_CN_API_KEY: "secret-zai" };
  const { stdout } = await run(["--doctor"], env);
  assert.match(stdout, /Model credentials held by host: zai-coding-cn \(open\.bigmodel\.cn\)$/m);
  assert.match(stdout, /Unavailable providers: openai, broken$/m);
  assert.doesNotMatch(stdout, /secret-/);

  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ network: { model: false } }));
  const disabled = await run(["--doctor"], env);
  assert.match(disabled.stdout, /Model key: none/);
  assert.doesNotMatch(disabled.stdout, /Unavailable providers/);
});

test("domain denials apply to the host model relay and --no-network removes it", async (t) => {
  const { agent, run } = project(t);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "openai" }));
  writeFileSync(
    join(agent, "sandbox.json"),
    JSON.stringify({ network: { deniedDomains: ["*.openai.com"] } }),
  );
  const env = { OPENAI_API_KEY: "fake" };
  await assert.rejects(run(["--doctor"], env), /Model host is denied/);
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ network: { deniedDomains: ["127.0.0.1"] } }));
  await assert.rejects(run(["--doctor"], env), /denies the loopback model relay/);
  const { stdout } = await run(["--no-network", "--doctor"], env);
  assert.match(stdout, /Tool network allowlist: none/);
  assert.match(stdout, /Model key: none/);
});

test("HTTPS gateway grants account for the port and never redirect a rejected default", async (t) => {
  const { agent, run } = project(t);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "private", defaultModel: "probe" }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
    private: { baseUrl: "https://custom.invalid:8443", api: "anthropic-messages",
      apiKey: "test", models: [{ id: "probe" }] },
  } }));
  assert.equal(readProfile(agent, [], true, ["custom.invalid:443"]).selected, "private");
  assert.throws(() => readProfile(agent, ["--", "--list-models"], true, ["custom.invalid:8443"]), /denied/);
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ network: { deniedDomains: ["custom.invalid:8443"] } }));
  const { stdout } = await run(["--", "--list-models"], { ZAI_CODING_CN_API_KEY: "fake" });
  assert.match(stdout, /zai-coding-cn/);
  assert.doesNotMatch(stdout, /private/);
});

test("a custom gateway never silently falls back to a public model endpoint", async (t) => {
  const { agent, run } = project(t);
  writeFileSync(
    join(agent, "models.json"),
    JSON.stringify({
      providers: { openai: { baseUrl: "https://gateway.invalid/v1" } },
    }),
  );
  const args = ["--doctor", "--provider", "openai"];
  await assert.rejects(run(args, { OPENAI_API_KEY: "fake" }), /custom models.json baseUrl/);
  const offline = await run(["--no-network", ...args]);
  assert.match(offline.stdout, /Model key: none/);
});
