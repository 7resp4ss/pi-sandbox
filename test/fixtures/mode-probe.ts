// Exercise changes to a single live session without a real model request.
import { Type } from "typebox";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function observe(pi: ExtensionAPI) {
  pi.registerTool({
    name: "switch_probe", label: "Live probe", description: "Wait for test switches", parameters: Type.Object({}),
    async execute(_id, _args, signal, _update, ctx) {
      for (const name of ["r", "yolo", "w"]) {
        writeFileSync("waiting-" + name, String(process.pid));
        const deadline = Date.now() + 20000;
        while (!existsSync("release-" + name)) {
          if (signal?.aborted || Date.now() > deadline) throw new Error("No switch received");
          await delay(25);
        }
        const results = [];
        for (const path of ["local-" + name, "../outside-" + name]) {
          const result = await ctx.executeTool("write", { path, content: "ok" });
          results.push(result.isError);
        }
        const shell = await ctx.executeTool("bash", { command: "printf ok > shell-" + name });
        const plugin = await ctx.executeTool("extra_nested", {});
        writeFileSync("finished-" + name, JSON.stringify([...results, shell.isError, plugin.isError]));
      }
      return { content: [{ type: "text", text: "SWITCHES_COMPLETE" }], details: {} };
    }
  });
  pi.on("session_start", (_, ctx) => {
    const policy = JSON.parse(readFileSync(join(process.env.PI_SANDBOX_CONTROL!, "policy.json"), "utf8"));
    if (!policy.sessions) return;
    let budget: string | undefined;
    pi.events.emit("pi-token-budget:task:v1", {
      respond: (snapshot: { context: { runId: string } }) => { budget = snapshot.context.runId; },
    });
    const report = {
      pid: process.pid,
      session: ctx.sessionManager.getSessionFile(),
      id: ctx.sessionManager.getSessionId(),
      budget,
      mode: policy.mode,
      launcherChannel: process.connected === true,
      network: policy.network.allowedDomains,
      deny: policy.tools.deny,
      model: ctx.model?.id,
      tools: pi.getActiveTools().sort(),
    };
    appendFileSync(join(policy.sessions, "probe.log"), JSON.stringify(report) + "\n");
  });
}
