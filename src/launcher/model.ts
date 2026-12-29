import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { rulesOnHost } from "@anthropic-ai/sandbox-runtime";
import { EnvHttpProxyAgent, request } from "undici";
import type { Provider } from "@earendil-works/pi-ai";
import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { z } from "zod";
import { readJson } from "../policy/config.ts";
import { userPreferences } from "./preferences.ts";

// Copy preferences, never the user's package list, commands, credentials or trust decisions.
const preferences = userPreferences.extend({
  subagents: z.object({ defaultModel: z.string().optional() }).optional().catch(undefined),
  httpProxy: z.string().optional(),
});
const entries = z.record(z.string(), z.unknown());
const storedKey = z.object({
  type: z.literal("api_key"),
  key: z.string(),
  env: z.record(z.string(), z.string()).optional(),
});
const oauth = z.object({
  type: z.literal("oauth"),
  access: z.string().min(1),
  refresh: z.string(),
  expires: z.number(),
});

// Only model metadata and the session placeholder enter the sandbox.
// In particular, never forward headers or executable config values.
const chatApi = z.enum(["openai-responses", "openai-completions", "anthropic-messages"]);
const metadata = z.strictObject({
  name: z.string().min(1).optional(),
  reasoning: z.boolean().optional(),
  contextWindow: z.number().positive().optional(),
  maxTokens: z.number().positive().optional(),
  input: z.array(z.enum(["text", "image"])).optional(),
  cost: z.record(z.string(), z.number()).optional(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
});
const modelEntry = metadata.extend({
  id: z.string().min(1),
  type: z.literal("chat").optional(),
  api: chatApi.optional(),
  cost: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }).optional(),
});
const catalog = z.strictObject({
  name: z.string().min(1).optional(),
  api: chatApi.optional(),
  models: z.array(modelEntry).optional(),
  modelOverrides: z.record(z.string(), metadata).optional(),
});
const builtinConfig = catalog.extend({ apiKey: z.string().optional() });
const gateway = builtinConfig.extend({
  baseUrl: z.url(),
  api: chatApi,
  models: z.array(modelEntry).min(1),
});

interface Target {
  id: string;
  endpoint: URL;
  placeholder: string;
  catalog: z.infer<typeof catalog>;
  credential: { type: "api_key"; key: string } | { type: "oauth" };
}

interface Profile {
  settings: Omit<z.infer<typeof preferences>, "httpProxy" | "subagents">;
  subagentModel?: string;
  httpProxy?: string;
  authPath: string;
  targets: Target[];
  skipped: string[];
  selected?: string;
}

function oauthPlaceholder(id: string) {
  const token = "pi-sandbox-" + randomUUID();
  // Pi's clients inspect the token format before issuing a request. Neither
  // the real account identifier nor access/refresh tokens enter this profile.
  if (id === "anthropic") return "sk-ant-oat-" + token;
  if (id === "openai-codex") {
    const metadata = { "https://api.openai.com/auth": { chatgpt_account_id: "sandbox" } };
    return token + "." + Buffer.from(JSON.stringify(metadata)).toString("base64") + ".local";
  }
  return token;
}

// Resolve only whole variable references in trusted host configuration.
// Never evaluate shell commands, templates or values supplied by the worker.
function apiKey(id: string, stored: unknown, configured: string | undefined, builtin: boolean) {
  const parsed = storedKey.safeParse(stored);
  if (stored !== undefined && !parsed.success) return;
  const raw = parsed.data?.key ?? configured;
  if (raw?.startsWith("!")) throw new Error("Refusing to run a host credential command for " + id);
  const ref = raw && /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(raw);
  const name = ref ? ref[1] ?? ref[2] : undefined;
  if (raw?.startsWith("$") && !name) return;
  const key = name ? (parsed.data?.env?.[name] ?? process.env[name]) : raw ?? (builtin ? getEnvApiKey(id) : undefined);
  if (!key || key === "<authenticated>" || /[\r\n]/.test(key)) return;
  return key;
}

function builtinTarget(provider: Provider, entry: unknown, stored: unknown): Target | undefined {
  const { id, baseUrl } = provider;
  // Copilot derives an account-specific destination from its login.
  if (!baseUrl || id === "github-copilot") return;
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:") return;
  const config = builtinConfig.safeParse(entry ?? {});
  if (!config.success)
    throw new Error("Cannot relay a custom models.json baseUrl, headers or unsupported metadata for " + id +
      ". Use a separate gateway provider.");
  const { apiKey: configured, ...catalog } = config.data;
  if (provider.auth.oauth && oauth.safeParse(stored).success) {
    return { id, endpoint, catalog, placeholder: oauthPlaceholder(id), credential: { type: "oauth" } };
  }
  if (!provider.auth.apiKey) return;
  const key = apiKey(id, stored, configured, true);
  if (!key) return;
  const placeholder = id === "anthropic" && key.includes("sk-ant-oat") ? oauthPlaceholder(id) : "pi-sandbox-" + randomUUID();
  return { id, endpoint, catalog, placeholder, credential: { type: "api_key", key } };
}

function gatewayTarget(id: string, entry: unknown, stored: unknown): Target {
  const result = gateway.safeParse(entry);
  if (!result.success) throw new Error("Unsupported gateway for " + id + ". Check the API and model metadata.");
  const { baseUrl, apiKey: configured, ...catalog } = result.data;
  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "https:" || endpoint.port === "0" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash)
    throw new Error("Expected an HTTPS gateway without credentials, query or fragment for " + id);
  const key = apiKey(id, stored, configured, false);
  if (!key) throw new Error("Missing gateway API key for " + id);
  return { id, endpoint, catalog, placeholder: "pi-sandbox-" + randomUUID(), credential: { type: "api_key", key } };
}

export function readProfile(agentDir: string, args: string[], useModel: boolean, deniedDomains: string[] = []): Profile {
  const { httpProxy, subagents, ...settings } = preferences.parse(readJson(join(agentDir, "settings.json"), true));
  const targets: Target[] = [];
  const skipped: string[] = [];
  const authPath = join(agentDir, "auth.json");
  const profile: Profile = { settings, httpProxy, authPath, targets, skipped };
  if (!useModel) return profile;

  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  const option = (name: string) => {
    const index = flags.indexOf(name);
    return index < 0 ? undefined : flags[index + 1];
  };
  const model = option("--model");
  const selected = option("--provider") ?? (model?.includes("/") ? model.split("/")[0] : settings.defaultProvider);
  const auth = entries.parse(readJson(authPath, true));
  const custom = z.object({ providers: entries.optional() }).parse(readJson(join(agentDir, "models.json"), true)).providers ?? {};
  const builtins = new Map(builtinProviders().map((p) => [p.id, p]));
  // Startup flags select the initial model, never the scope of /model.
  for (const id of new Set([...builtins.keys(), ...Object.keys(custom)])) {
    const provider = builtins.get(id);
    try {
      const target = provider ? builtinTarget(provider, custom[id], auth[id]) : gatewayTarget(id, custom[id], auth[id]);
      if (!target) {
        if (auth[id] || custom[id]) skipped.push(id);
        continue;
      }
      if (rulesOnHost({ denyRead: deniedDomains }, target.endpoint.hostname, Number(target.endpoint.port || 443)).deny.length)
        throw new Error("Model host is denied by policy: " + target.endpoint.hostname);
      targets.push(target);
    } catch (error) {
      if (id === selected && !flags.includes("--list-models")) throw error;
      // A disabled or incompatible secondary provider must not prevent
      // unrelated providers from working. Report it in /sandbox details.
      skipped.push(id);
    }
  }
  profile.selected = targets.find((target) => target.id === selected)?.id;
  const child = subagents?.defaultModel;
  if (child) {
    const target = targets.find(({ id }) => child.startsWith(id + "/"));
    if (target) {
      const modelId = child.slice(target.id.length + 1).replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
      const matches = (model: { id: string }) => model.id === modelId;
      if (target.catalog.models?.some(matches) || builtins.get(target.id)?.getModels().some(matches))
        profile.subagentModel = child;
    }
  }
  return profile;
}

export function authorize(
  model: Pick<Target, "id" | "endpoint" | "placeholder">,
  req: Pick<IncomingMessage, "method" | "url" | "headers">,
) {
  if (req.method !== "POST" || !req.url) return;
  const path = req.url.split("?", 1)[0];
  const base = model.endpoint.pathname.replace(/\/$/, "");
  const inference = model.id === "openai-codex" ? path === base + "/codex/responses" : [
    "/chat/completions",
    "/responses",
    "/v1/messages",
    "/messages",
    "/v1/chat/completions",
  ].some((suffix) => base + suffix === path);
  const google =
    model.endpoint.hostname === "generativelanguage.googleapis.com" &&
    /^\/v1beta\/models\/[\w.-]+:(streamGenerateContent|generateContent)$/.test(path ?? "");
  if (!inference && !google) return;
  if (req.headers.authorization === "Bearer " + model.placeholder)
    return "authorization";
  for (const header of ["x-api-key", "x-goog-api-key"]) {
    if (req.headers[header] === model.placeholder) return header;
  }
}

// Resolve subscription credentials only for a valid inference request.
// Pi owns token refresh, locking and persistence in the host profile. Loading
// the picker or doctor must never refresh tokens or run credential commands.
async function openOAuth(authPath: string) {
  const { ModelRuntime, readStoredCredential } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  return {
    async headers(id: string, signal: AbortSignal): Promise<Record<string, string> | undefined> {
      if (readStoredCredential(id, authPath)?.type !== "oauth") return;
      const result = await runtime.getAuth(id, { signal });
      if (!result || result.source !== "OAuth" || result.auth.baseUrl) return;
      const { apiKey, headers } = result.auth;
      const authorization = apiKey ? "Bearer " + apiKey : headers?.Authorization ?? headers?.authorization;
      if (!authorization) return;
      if (id !== "openai-codex") return { authorization };
      const credential = readStoredCredential(id, authPath);
      if (credential?.type !== "oauth" || credential.access !== apiKey || typeof credential.accountId !== "string") return;
      return { authorization, "chatgpt-account-id": credential.accountId, originator: "pi", "openai-beta": "responses=experimental" };
    },
    close: () => runtime.dispose(),
  };
}

// All providers share one sandbox-visible loopback address. Each indexed
// route requires its own placeholder. Neither the Host header nor any value
// chosen by the worker can supply an upstream URL or a host credential.
export async function startRelay(profile: Profile, deniedDomains: string[]) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new Error("Model authentication requires TLS verification");
  const env = process.env;
  const proxy =
    env.https_proxy ||
    env.HTTPS_PROXY ||
    profile.httpProxy ||
    env.http_proxy ||
    env.HTTP_PROXY ||
    env.all_proxy ||
    env.ALL_PROXY;
  const dispatcher = new EnvHttpProxyAgent({ httpsProxy: proxy, allowH2: false });
  let runtime: ReturnType<typeof openOAuth> | undefined;
  const server = createServer(async (req, res) => {
    const route = /^\/(\d+)(\/.*)$/.exec(req.url ?? "");
    const target = route && profile.targets[Number(route[1])];
    const url = route?.[2];
    const header = target && authorize(target, { method: req.method, headers: req.headers, url });
    if (!target || !header || !url) {
      res.writeHead(403).end("Expected an authorized inference request");
      return;
    }
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "accept-encoding": "identity",
    };
    if (target.credential.type === "oauth") {
      runtime ??= openOAuth(profile.authPath);
      const auth = await runtime.then((auth) => auth.headers(target.id, abort.signal)).catch(() => undefined);
      if (!auth) {
        res.writeHead(401).end("Could not authenticate " + target.id + ". Check the host login.");
        return;
      }
      Object.assign(headers, auth);
    } else {
      const key = target.credential.key;
      headers[header] = header === "authorization" ? "Bearer " + key : key;
    }
    for (const name of ["accept", "anthropic-version", "anthropic-beta", "content-length", "content-encoding"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    try {
      const response = await request(target.endpoint.origin + url, {
        method: "POST",
        headers,
        body: req,
        dispatcher,
        signal: abort.signal,
        bodyTimeout: 300_000,
      });
      for (const name of ["content-type", "content-encoding", "retry-after", "request-id", "x-request-id"]) {
        const value = response.headers[name];
        if (value) res.setHeader(name, value);
      }
      res.writeHead(response.statusCode);
      await pipeline(response.body, res);
    } catch {
      if (!res.headersSent) res.writeHead(502).end("pi-sandbox could not reach the configured provider");
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Model relay unavailable");
  if (rulesOnHost({ denyRead: deniedDomains }, "127.0.0.1", address.port).deny.length) {
    server.close();
    await dispatcher.destroy();
    throw new Error(
      "Network policy denies the loopback model relay. Disable network.model or remove the conflicting deny.",
    );
  }
  const domain = "127.0.0.1:" + address.port;
  return {
    domain,
    auth: Object.fromEntries(profile.targets.map(({ id, credential, placeholder }) => [
      id, credential.type === "oauth"
        ? { type: "oauth", access: placeholder, refresh: "", expires: Number.MAX_SAFE_INTEGER }
        : { type: "api_key", key: placeholder },
    ])),
    providers: Object.fromEntries(profile.targets.map(({ id, endpoint, catalog, placeholder }, index) => [
      id, {
        ...catalog,
        baseUrl: "http://" + domain + "/" + index + endpoint.pathname.replace(/\/$/, ""),
      },
    ])),
    async close() {
      server.close();
      server.closeAllConnections();
      await Promise.all([dispatcher.destroy(), runtime?.then((auth) => auth.close(), () => {})]);
    },
  };
}
