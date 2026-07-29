import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpencodeClient } from "@opencode-ai/sdk";

const root = await mkdtemp(join(tmpdir(), "snowmountain-opencode-smoke-"));
const workspace = join(root, "workspace");
await mkdir(workspace, { recursive: true });

const modelServer = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ object: "list", data: [{ id: "ark-mock", object: "model", created: 0, owned_by: "ark" }] }));
    return;
  }
  request.resume();
  request.on("end", () => {
    const base = { id: "chatcmpl-ark-smoke", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "ark-mock" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "OpenCode headless runtime smoke passed." }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
});

await new Promise<void>((resolve, reject) => {
  modelServer.once("error", reject);
  modelServer.listen(0, "127.0.0.1", () => resolve());
});
const modelAddress = modelServer.address();
if (!modelAddress || typeof modelAddress === "string") throw new Error("Mock model did not bind a TCP port");

const config = {
  share: "disabled",
  autoupdate: false,
  plugin: [],
  enabled_providers: ["ark-test"],
  provider: {
    "ark-test": {
      name: "Ark Test",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${modelAddress.port}/v1`, apiKey: "not-a-real-secret" },
      models: { "ark-mock": { name: "Ark Mock", tool_call: true, limit: { context: 32_768, output: 4_096 } } }
    }
  },
  permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
  tools: { bash: false, read: false, write: false, edit: false, glob: false, grep: false, webfetch: false },
  lsp: false,
  formatter: false
};

const opencode = spawn("opencode", ["serve", "--hostname=127.0.0.1", "--port=0"], {
  env: {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config)
  },
  stdio: ["ignore", "pipe", "pipe"]
});

try {
  const serverUrl = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for opencode serve")), 10_000);
    let output = "";
    const inspect = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/opencode server listening on (http:\/\/[^\s]+)/);
      if (!match?.[1]) return;
      clearTimeout(timeout);
      resolve(match[1]);
    };
    opencode.stdout.on("data", inspect);
    opencode.stderr.on("data", inspect);
    opencode.once("error", (error) => { clearTimeout(timeout); reject(error); });
    opencode.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`opencode exited before readiness (${code})`)); });
  });
  const client = createOpencodeClient({ baseUrl: serverUrl, directory: workspace });
  const session = await client.session.create({ body: { title: "Ark isolated smoke" }, throwOnError: true });
  assert.ok(session.data?.id);
  const tools = await client.tool.ids({ throwOnError: true });
  const disabledTools = Object.fromEntries((tools.data ?? []).map((name) => [name, false]));
  const result = await client.session.prompt({
    path: { id: session.data!.id },
    body: {
      model: { providerID: "ark-test", modelID: "ark-mock" },
      agent: "build",
      system: "Reply in one line.",
      tools: disabledTools,
      parts: [{ type: "text", text: "Run the smoke test" }]
    },
    throwOnError: true
  });
  const text = result.data?.parts.filter((part) => part.type === "text").map((part) => part.text).join("");
  assert.equal(text, "OpenCode headless runtime smoke passed.");
  assert.equal(result.data?.info.tokens.input, 12);
  console.log(text);
} finally {
  opencode.kill("SIGTERM");
  await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
