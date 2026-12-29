import { fileURLToPath } from "node:url";

interface ChildExtension {
  id: string;
  path: string;
}

const pending = new Map<string, readonly ChildExtension[]>();
export const childGuardPath = fileURLToPath(new URL("./guard.js", import.meta.url));

// pi-token-budget accepts a module implementing the pi-subagents public API.
// File extensions start before the inline guard, which owns the one real registration.
export function registerRequiredChildExtensions(input: { sessionId: string; extensions: readonly ChildExtension[] }) {
  const { sessionId, extensions } = input;
  if (pending.has(sessionId)) throw new Error("Duplicate token-budget registration for this session");
  pending.set(sessionId, extensions);
  return {
    dispose() {
      if (pending.get(sessionId) === extensions) pending.delete(sessionId);
    },
  };
}

export function requiredChildren(sessionId: string) {
  return {
    sessionId,
    extensions: [
      { id: "pi-sandbox", path: childGuardPath },
      ...(pending.get(sessionId) ?? []),
    ],
    requireForAllRunners: true,
  };
}
