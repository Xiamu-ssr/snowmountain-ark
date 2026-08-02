import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, ModelEndpoint } from "@snowmountain/contracts";
import { defaultToolPolicies } from "@snowmountain/contracts";
import { Store } from "../src/db.js";
import { reconcileZenMuxCatalog, ZENMUX_MODELS } from "../src/model-catalog.js";

test("ZenMux catalog is authoritative and migrates Agents away from retired models", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-model-catalog-"));
  const store = new Store(join(root, "test.db"));
  try {
    store.create<ModelEndpoint>("model-endpoint", {
      id: "mdl-endpoint-local", kind: "model-endpoint", name: "Local deterministic", description: "", provider: "mock", enabled: true,
      models: [{ id: "local", endpointId: "mdl-endpoint-local", provider: "mock", name: "deterministic-local-harness", displayName: "Local", description: "", modalities: ["text"], enabled: true }]
    });
    const zenmux = store.create<ModelEndpoint>("model-endpoint", {
      id: "mdl-zenmux", kind: "model-endpoint", name: "Old ZenMux", description: "", provider: "openai-compatible", baseUrl: "https://zenmux.ai/api/v1", enabled: true,
      apiKeyCiphertext: "sealed-secret",
      models: [{ id: "retired", endpointId: "mdl-zenmux", provider: "openai-compatible", name: "openai/gpt-5.6-sol", displayName: "Retired", description: "", modalities: ["text"], enabled: true }]
    });
    store.create<Agent>("agent", {
      id: "agent-model-migration", kind: "agent", name: "Migrated", description: "", version: 1, activeVersion: 1,
      baseAgent: "Snowmountain-Managed-Agents-Preview-20260715",
      model: { provider: "openai-compatible", name: "openai/gpt-5.6-sol", endpointId: zenmux.id },
      systemPrompt: "", skillIds: [], mcpIds: [], mcpServers: [], subAgentIds: [], toolPolicies: defaultToolPolicies, tags: []
    });

    const updated = reconcileZenMuxCatalog(store);
    assert.equal(updated?.apiKeyCiphertext, "sealed-secret");
    assert.deepEqual(updated?.models.map((model) => model.name), ZENMUX_MODELS.map((model) => model.name));
    assert.equal(store.get("mdl-endpoint-local"), undefined);
    const agent = store.get<Agent>("agent-model-migration")!;
    assert.equal(agent.version, 2);
    assert.equal(agent.activeVersion, 2);
    assert.equal(agent.model.name, "deepseek/deepseek-v4-flash");
    assert.equal(agent.model.reasoningEffort, "high");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
