import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, Environment, Session, SessionEvent } from "@snowmountain/contracts";
import { defaultToolPolicies } from "@snowmountain/contracts";
import { Store } from "../src/db.js";
import { Harness } from "../src/harness.js";
import { Sandbox } from "../src/sandbox.js";
import { sealSecret } from "../src/vault.js";

test("Snowmountain Harness compacts long conversations before the main model turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-compact-"));
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const modelServer = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      requests.push(parsed);
      const compacting = parsed.messages[0]?.content.includes("Compact the conversation");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: compacting ? "保留目标、关键约束与未完成事项。" : "上下文仍然连贯。" }, finish_reason: "stop" }],
        usage: { prompt_tokens: compacting ? 700 : 120, completion_tokens: compacting ? 30 : 12 }
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    modelServer.once("error", reject);
    modelServer.listen(0, "127.0.0.1", resolve);
  });
  const address = modelServer.address();
  if (!address || typeof address === "string") throw new Error("mock model did not bind");

  const store = new Store(join(root, "test.db"));
  const environment = store.create<Environment>("environment", {
    id: "env-compact", kind: "environment", name: "Compact", description: "", dependencies: [], variables: [],
    initializationScript: "", credentialIds: [], networkAllowlist: [], filesystemMode: "read-write-no-delete"
  });
  const agent = store.create<Agent>("agent", {
    id: "agent-compact", kind: "agent", name: "Compact", description: "", version: 1, activeVersion: 1,
    baseAgent: "runtime-compact",
    model: { provider: "openai-compatible", name: "compact-model", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 4_096 },
    systemPrompt: "Keep the conversation coherent.", skillIds: [], mcpIds: [], mcpServers: [], subAgentIds: [],
    toolPolicies: Object.fromEntries(Object.keys(defaultToolPolicies).map((name) => [name, "deny"])) as Agent["toolPolicies"], tags: []
  });
  const session = store.create<Session>("session", {
    id: "session-compact", kind: "session", name: "Compact", description: "", agentId: agent.id,
    environmentId: environment.id, environmentSnapshot: environment, memoryStoreIds: [], status: "idle",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, workspacePath: "/workspace",
    resourceConfig: { cpu: 1, memoryMiB: 512, maxRuntimeSeconds: 3600, networkMode: "full" }
  });
  for (let index = 0; index < 10; index += 1) {
    store.appendEvent(session.id, index % 2 === 0 ? "user" : "assistant", { content: `${index}: ${"历史上下文".repeat(160)}` });
  }
  const harness = new Harness(store, new Sandbox({ dataDir: root, driver: "local", image: "node:24-bookworm-slim" }));
  try {
    process.env.MODEL_API_KEY = "test-key";
    await harness.run(session.id, "请继续完成任务");
    const events = store.events(session.id, 0, 1_000) as SessionEvent[];
    const compact = events.find((event) => event.type === "compaction");
    assert.ok(compact);
    assert.equal((compact.payload as { fallback: boolean }).fallback, false);
    assert.equal(requests.length, 2);
    assert.ok(requests[1]?.messages.some((message) => message.content.includes("保留目标、关键约束与未完成事项")));
    assert.match(JSON.stringify(events.filter((event) => event.type === "assistant").at(-1)?.payload), /上下文仍然连贯/);
  } finally {
    delete process.env.MODEL_API_KEY;
    store.close();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("Snowmountain Harness enforces an explicit tool request and preserves reasoning across the loop", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-tool-loop-"));
  const requests: Array<{ tool_choice?: string; reasoning_effort?: string; messages: Array<Record<string, unknown>> }> = [];
  const modelServer = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const parsed = JSON.parse(body) as typeof requests[number];
      requests.push(parsed);
      const index = requests.length;
      const message = index === 1
        ? { role: "assistant", content: "我马上检查工具是否健康。" }
        : index === 2
          ? { role: "assistant", content: null, reasoning_content: "需要实际执行 bash。", tool_calls: [{ id: "call-health", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf tool-loop-ok" }) } }] }
          : { role: "assistant", content: "bash 已实际执行，返回 tool-loop-ok。" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message, finish_reason: index === 2 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: index === 2 ? 3 : 0 } }
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    modelServer.once("error", reject);
    modelServer.listen(0, "127.0.0.1", resolve);
  });
  const address = modelServer.address();
  if (!address || typeof address === "string") throw new Error("mock model did not bind");

  const store = new Store(join(root, "test.db"));
  const environment = store.create<Environment>("environment", {
    id: "env-tool-loop", kind: "environment", name: "Tool loop", description: "", dependencies: [], variables: [],
    initializationScript: "", credentialIds: [], networkAllowlist: [], filesystemMode: "read-write-no-delete"
  });
  const agent = store.create<Agent>("agent", {
    id: "agent-tool-loop", kind: "agent", name: "Tool loop", description: "", version: 1, activeVersion: 1,
    baseAgent: "runtime-tool-loop",
    model: { provider: "openai-compatible", name: "tool-model", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_000, reasoningEffort: "high" },
    systemPrompt: "Use tools when asked.", skillIds: [], mcpIds: [], mcpServers: [], subAgentIds: [],
    toolPolicies: { ...defaultToolPolicies, bash: "workspace" }, tags: []
  });
  const session = store.create<Session>("session", {
    id: "session-tool-loop", kind: "session", name: "Tool loop", description: "", agentId: agent.id,
    environmentId: environment.id, environmentSnapshot: environment, memoryStoreIds: [], status: "idle",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, workspacePath: "/workspace",
    resourceConfig: { cpu: 1, memoryMiB: 512, maxRuntimeSeconds: 3600, networkMode: "full" }
  });
  const harness = new Harness(store, new Sandbox({ dataDir: root, driver: "local", image: "node:24-bookworm-slim" }));
  try {
    process.env.MODEL_API_KEY = "test-key";
    await harness.run(session.id, "请测试 bash 工具是否健康");
    const events = store.events(session.id, 0, 1_000) as SessionEvent[];
    assert.deepEqual(requests.map((request) => request.tool_choice), ["auto", "required", "auto"]);
    assert.ok(requests.every((request) => request.reasoning_effort === "high"));
    assert.equal(requests[2]?.messages.some((message) => message.role === "assistant" && message.reasoning_content === "需要实际执行 bash。"), true);
    assert.ok(events.some((event) => event.type === "policy" && (event.payload as { rule?: string }).rule === "runtime.tool-obligation"));
    assert.ok(events.some((event) => event.type === "thinking" && JSON.stringify(event.payload).includes("实际执行 bash")));
    assert.ok(events.some((event) => event.type === "tool_use"));
    assert.ok(events.some((event) => event.type === "tool_result" && JSON.stringify(event.payload).includes("tool-loop-ok")));
    assert.match(JSON.stringify(events.filter((event) => event.type === "assistant").at(-1)?.payload), /tool-loop-ok/);
  } finally {
    delete process.env.MODEL_API_KEY;
    store.close();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("Snowmountain Harness returns tool failures to the model without failing the Session", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-tool-error-"));
  const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
  const modelServer = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const parsed = JSON.parse(body) as typeof requests[number];
      requests.push(parsed);
      const message = requests.length === 1
        ? { role: "assistant", content: null, tool_calls: [{ id: "call-missing", type: "function", function: { name: "read", arguments: JSON.stringify({ file_path: "/workspace/missing.txt" }) } }] }
        : { role: "assistant", content: "读取失败：文件不存在。我已根据工具返回的错误停止假设该文件存在。" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 30, completion_tokens: 8 } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    modelServer.once("error", reject);
    modelServer.listen(0, "127.0.0.1", resolve);
  });
  const address = modelServer.address();
  if (!address || typeof address === "string") throw new Error("mock model did not bind");

  const store = new Store(join(root, "test.db"));
  const environment = store.create<Environment>("environment", {
    id: "env-tool-error", kind: "environment", name: "Tool error", description: "", dependencies: [], variables: [],
    initializationScript: "", credentialIds: [], networkAllowlist: [], filesystemMode: "read-write-no-delete"
  });
  const agent = store.create<Agent>("agent", {
    id: "agent-tool-error", kind: "agent", name: "Tool error", description: "", version: 1, activeVersion: 1,
    baseAgent: "runtime-tool-error",
    model: { provider: "openai-compatible", name: "tool-error-model", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32_000 },
    systemPrompt: "Use tools and handle their errors.", skillIds: [], mcpIds: [], mcpServers: [], subAgentIds: [],
    toolPolicies: { ...defaultToolPolicies, read: "workspace" }, tags: []
  });
  const session = store.create<Session>("session", {
    id: "session-tool-error", kind: "session", name: "Tool error", description: "", agentId: agent.id,
    environmentId: environment.id, environmentSnapshot: environment, memoryStoreIds: [], status: "idle",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, workspacePath: "/workspace",
    resourceConfig: { cpu: 1, memoryMiB: 512, maxRuntimeSeconds: 3600, networkMode: "full" }
  });
  const harness = new Harness(store, new Sandbox({ dataDir: root, driver: "local", image: "node:24-bookworm-slim" }));
  try {
    process.env.MODEL_API_KEY = "test-key";
    await harness.run(session.id, "读取不存在的文件并如实处理错误");
    const events = store.events(session.id, 0, 1_000) as SessionEvent[];
    const result = events.find((event) => event.type === "tool_result");
    assert.equal((result?.payload as { result?: { ok?: boolean } }).result?.ok, false);
    assert.match(JSON.stringify(result?.payload), /tool_execution_failed/);
    assert.ok(events.some((event) => event.type === "error" && (event.payload as { recoverable?: boolean }).recoverable));
    assert.equal(events.some((event) => event.type === "status" && (event.payload as { status?: string }).status === "failed"), false);
    assert.equal(store.get<Session>(session.id)?.status, "idle");
    assert.match(JSON.stringify(requests[1]?.messages), /tool_execution_failed/);
    assert.match(JSON.stringify(events.filter((event) => event.type === "assistant").at(-1)?.payload), /读取失败/);
  } finally {
    delete process.env.MODEL_API_KEY;
    store.close();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
