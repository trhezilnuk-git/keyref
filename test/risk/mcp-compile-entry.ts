import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "keyref-risk", version: "0.1.0" });
const transport = new StdioServerTransport();
const schema = z.object({
  ref: z.string().regex(/^keyref:\/\/[a-z0-9-]+\/[a-z0-9-]+\?mcp=keyref$/),
});

const parsed = schema.safeParse({ ref: "keyref://openai/main?mcp=keyref" });
process.stdout.write(
  JSON.stringify({
    ok: true,
    serverReady: server instanceof McpServer,
    transportReady: transport instanceof StdioServerTransport,
    schemaOk: parsed.success,
  }) + "\n",
);
