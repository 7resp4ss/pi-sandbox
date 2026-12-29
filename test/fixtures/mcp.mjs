// Local stdio server, no network or third-party credentials.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      serverInfo: { name: "probe", version: "1.0.0" },
      capabilities: { tools: {}, resources: {} },
    };
  } else if (method === "tools/list") {
    const tool = (name, annotations) => ({
      name, annotations, description: "Local probe", inputSchema: { type: "object", properties: {} },
    });
    result = { tools: [
      tool("ping", { readOnlyHint: true }),
      tool("unmarked"),
      tool("update", { readOnlyHint: false }),
      tool("overwrite", { destructiveHint: true }),
    ] };
  } else if (method === "tools/call") {
    appendFileSync(process.argv[2], params.name + "\n");
    result = { content: [{ type: "text", text: "pong" }] };
  } else if (method === "resources/list") {
    appendFileSync(process.argv[2], "list\n");
    result = { resources: [{ uri: "lab://notes", name: "notes" }] };
  } else if (method === "resources/read") {
    appendFileSync(process.argv[2], "read\n");
    result = { contents: [{ uri: params.uri, text: "sample" }] };
  } else result = {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
