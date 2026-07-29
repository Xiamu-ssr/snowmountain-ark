import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, Environment, RuntimeProfile, Session } from "@snowmountain/contracts";
import type { OpencodeClient } from "@opencode-ai/sdk";
import { Store } from "../src/db.js";
import { OpenCodeRuntime } from "../src/opencode-runtime.js";
import { Sandbox } from "../src/sandbox.js";

test("adapts an OpenCode session into Ark events while keeping tools disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-opencode-"));
  const store = new Store(join(root, "test.db"));
  const profile = store.create<RuntimeProfile>("runtime-profile", {
    id: "runtime-opencode-test", kind: "runtime-profile", tenantId: "system", ownerId: "test",
    name: "OpenCode", description: "test", engine: "opencode", version: "1.18.9", default: false, enabled: true, capabilities: []
  });
  const environment = store.create<Environment>("environment", {
    id: "env-opencode-test", kind: "environment", name: "Test", description: "", dependencies: [], variables: [],
    initializationScript: "", credentialIds: [], networkAllowlist: [], filesystemMode: "read-write"
  });
  const agent = store.create<Agent>("agent", {
    id: "agent-opencode-test", kind: "agent", name: "Test agent", description: "", version: 1, activeVersion: 1,
    baseAgent: profile.id, model: { provider: "openai-compatible", name: "ark-model" }, systemPrompt: "Answer briefly.",
    skillIds: [], mcpIds: [], mcpServers: [], subAgentIds: [], subAgentVersions: {}, tags: [],
    toolPolicies: { bash: "deny", read: "deny", write: "deny", edit: "deny", glob: "deny", grep: "deny", web_fetch: "deny", web_search: "deny" }
  });
  const session = store.create<Session>("session", {
    id: "sesn-opencode-test", kind: "session", name: "Runtime test", description: "", agentId: agent.id,
    environmentId: environment.id, environmentSnapshot: environment, memoryStoreIds: [], status: "idle",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, workspacePath: "/workspace",
    resourceConfig: { cpu: 1, memoryMiB: 256, maxRuntimeSeconds: 60, networkMode: "deny" }
  });

  let createCount = 0;
  const prompts: Array<Record<string, unknown>> = [];
  const fakeClient = {
    tool: { ids: async () => ({ data: ["bash", "read", "write", "edit"] }) },
    session: {
      create: async () => {
        createCount += 1;
        return { data: { id: "ses_opencode_external", version: "1.18.9" } };
      },
      get: async () => ({ data: { id: "ses_opencode_external", version: "1.18.9" } }),
      messages: async () => ({ data: [] }),
      prompt: async (input: Record<string, unknown>) => {
        prompts.push(input);
        return { data: {
          info: {
            id: "msg_assistant", sessionID: "ses_opencode_external", role: "assistant", parentID: "msg_user",
            modelID: "ark-model", providerID: "zenmux", mode: "build", path: { cwd: root, root },
            time: { created: Date.now(), completed: Date.now() }, cost: 0,
            tokens: { input: 21, output: 7, reasoning: 3, cache: { read: 4, write: 2 } }, finish: "stop"
          },
          parts: [
            { id: "part_compact", sessionID: "ses_opencode_external", messageID: "msg_assistant", type: "compaction", auto: true },
            { id: "part_text", sessionID: "ses_opencode_external", messageID: "msg_assistant", type: "text", text: "OpenCode adapter works." }
          ]
        } };
      },
      abort: async () => ({ data: true })
    }
  } as unknown as OpencodeClient;

  const sandbox = new Sandbox({ dataDir: root, driver: "local", image: "unused" });
  const runtime = new OpenCodeRuntime(store, sandbox, {
    serverUrl: "http://opencode.test:4096", providerId: "zenmux", clientFactory: () => fakeClient
  });

  try {
    await runtime.run(session.id, "Run the adapter test");
    await runtime.run(session.id, "Run it again");

    assert.equal(createCount, 1, "the durable OpenCode session should be reused");
    assert.equal(prompts.length, 2);
    const body = prompts[0]?.body as { tools: Record<string, boolean>; model: { providerID: string; modelID: string } };
    assert.deepEqual(body.model, { providerID: "zenmux", modelID: "ark-model" });
    assert.deepEqual(body.tools, { bash: false, read: false, write: false, edit: false });

    const updated = store.get<Session>(session.id)!;
    assert.equal(updated.runtimeBinding?.externalSessionId, "ses_opencode_external");
    assert.equal(updated.status, "idle");
    assert.equal(updated.inputTokens, 42);
    assert.equal(updated.outputTokens, 14);
    const events = store.events(session.id, 0, 100);
    assert.ok(events.some((event) => event.type === "compaction"));
    assert.equal((events.filter((event) => event.type === "assistant").at(-1)?.payload as { content: string }).content, "OpenCode adapter works.");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
