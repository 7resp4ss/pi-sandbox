import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readJson, type Policy } from "../policy/config.ts";

const level = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const name = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
export const userPreferences = z.object({
  defaultProvider: name.optional(),
  defaultModel: name.optional(),
  defaultThinkingLevel: level.optional(),
  enabledModels: z.array(name).optional(),
  modelThinkingLevels: z.record(name, level).optional(),
  hideThinkingBlock: z.boolean().optional(),
  theme: z.enum(["light", "dark"]).catch("dark"),
});

// Only the main Pi process reads this workspace's overrides. Keep the host
// profile and other workspaces independent of its temporary settings.
const overrides = userPreferences.extend({
  theme: z.string().regex(/^(?:light|dark|cc-(?:light|dark)(?:-hc)?)$/).optional(),
});
type Values = z.infer<typeof overrides>;

function read(path: string): Values {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return {};
  return overrides.parse(readJson(path, false));
}

function readSaved(path: string): Values {
  // An interrupted or incompatible save must not prevent the next Ctrl+S.
  try { return read(path); } catch { return {}; }
}

export function workspacePreferences(profile: string, sessions: string, policy: Pick<Policy, "modelHosts" | "distribution">) {
  const path = join(sessions, "sandbox-preferences.json");
  const settings = join(profile, "settings.json");
  const host = read(settings);
  const saved = readSaved(path);
  if (!saved.defaultModel || !saved.defaultProvider || !Object.hasOwn(policy.modelHosts, saved.defaultProvider)) {
    delete saved.defaultModel;
    delete saved.defaultProvider;
  }
  if (policy.distribution !== "custom" && saved.theme?.startsWith("cc-")) delete saved.theme;
  const initial = { ...host, ...saved };
  if (Object.keys(saved).length)
    writeFileSync(settings, JSON.stringify(Object.assign({}, readJson(settings, false), saved)));

  // Pi writes explicit UI saves to its private settings.json. Compare only
  // approved fields on clean exit, preserving other open sessions' changes.
  return () => {
    const current = read(settings);
    if (isDeepStrictEqual(initial, current)) return;
    const next = readSaved(path);
    if (current.defaultProvider && current.defaultModel && Object.hasOwn(policy.modelHosts, current.defaultProvider) &&
        (current.defaultProvider !== initial.defaultProvider || current.defaultModel !== initial.defaultModel)) {
      next.defaultProvider = current.defaultProvider;
      next.defaultModel = current.defaultModel;
    }
    if (!isDeepStrictEqual(current.enabledModels, initial.enabledModels)) next.enabledModels = current.enabledModels ?? [];
    if (!isDeepStrictEqual(current.modelThinkingLevels, initial.modelThinkingLevels))
      next.modelThinkingLevels = current.modelThinkingLevels ?? {};
    if (current.defaultThinkingLevel !== initial.defaultThinkingLevel) next.defaultThinkingLevel = current.defaultThinkingLevel;
    if (current.hideThinkingBlock !== initial.hideThinkingBlock) next.hideThinkingBlock = current.hideThinkingBlock;
    if (current.theme !== initial.theme) next.theme = current.theme;
    const temp = path + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  };
}
