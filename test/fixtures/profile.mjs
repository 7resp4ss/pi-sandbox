import { join } from "node:path";
import { run } from "../../dist/cli.js";

process.exitCode = await run(process.argv.slice(2), {
  sessions: "orchestrator-sessions",
  extensions: ["pi-token-budget", "pi-subagents"].map((name) => join(import.meta.dirname, "../../node_modules", name)),
  prepare: () => ({
    subagents: {
      agentOverrides: {
        worker: { tools: ["read", "bash", "get_context_remaining"] },
      },
    },
  }),
});
