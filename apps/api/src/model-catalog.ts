import type { Agent, ModelCatalogItem, ModelConfig, ModelEndpoint, ReasoningEffort } from "@snowmountain/contracts";
import { Store } from "./db.js";

type ZenMuxModelDefinition = Omit<ModelCatalogItem, "id" | "endpointId" | "provider">;

export const ZENMUX_MODELS: readonly ZenMuxModelDefinition[] = [
  {
    name: "deepseek/deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    description: "DeepSeek V4 的高吞吐 Agent 模型；支持 thinking 与 non-thinking，ZenMux reasoning_effort 为 high / max。",
    modalities: ["text"],
    contextWindow: 1_000_000,
    inputPricePerK: 0.00014,
    outputPricePerK: 0.00028,
    reasoningEfforts: ["high", "max"],
    defaultReasoningEffort: "high",
    enabled: true
  },
  {
    name: "anthropic/claude-opus-4.6",
    displayName: "Claude Opus 4.6",
    description: "适合高难度知识工作与长程 Agent 任务；通过 ZenMux OpenAI-compatible 接口使用自适应思考。",
    modalities: ["text", "vision"],
    contextWindow: 1_000_000,
    inputPricePerK: 0.005,
    outputPricePerK: 0.025,
    reasoningEfforts: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "high",
    enabled: true
  },
  {
    name: "moonshotai/kimi-k3",
    displayName: "Kimi K3",
    description: "Moonshot 长上下文多模态 Agent 模型；始终启用 Preserved Thinking，支持 low / high / max。",
    modalities: ["text", "vision"],
    contextWindow: 1_048_576,
    inputPricePerK: 0.003,
    outputPricePerK: 0.015,
    reasoningEfforts: ["low", "high", "max"],
    defaultReasoningEffort: "max",
    enabled: true
  }
] as const;

function isZenMux(endpoint: ModelEndpoint): boolean {
  return endpoint.name.toLowerCase().includes("zenmux") || Boolean(endpoint.baseUrl?.toLowerCase().includes("zenmux.ai"));
}

export function modelConfigFromCatalog(model: ModelCatalogItem, effort?: ReasoningEffort): ModelConfig {
  const supported = model.reasoningEfforts ?? [];
  const reasoningEffort = effort ?? model.defaultReasoningEffort;
  if (reasoningEffort && !supported.includes(reasoningEffort)) {
    throw new Error(`reasoning_effort_not_supported:${model.name}:${reasoningEffort}`);
  }
  return {
    provider: model.provider,
    name: model.name,
    endpointId: model.endpointId,
    displayName: model.displayName,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.inputPricePerK !== undefined ? { inputPricePerK: model.inputPricePerK } : {}),
    ...(model.cachedInputPricePerK !== undefined ? { cachedInputPricePerK: model.cachedInputPricePerK } : {}),
    ...(model.outputPricePerK !== undefined ? { outputPricePerK: model.outputPricePerK } : {}),
    ...(model.rpm ? { rpm: model.rpm } : {}),
    ...(model.tpm ? { tpm: model.tpm } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {})
  };
}

/** One-shot startup migration for the platform-owned ZenMux catalog. */
export function reconcileZenMuxCatalog(store: Store): ModelEndpoint | undefined {
  const endpoint = store.list<ModelEndpoint>("model-endpoint", "system").find(isZenMux);
  if (!endpoint) return undefined;
  const models: ModelCatalogItem[] = ZENMUX_MODELS.map((model) => ({
    ...model,
    id: `${endpoint.id}-${model.name.split("/").at(-1)}`,
    endpointId: endpoint.id,
    provider: "openai-compatible"
  }));
  const updated = store.update<ModelEndpoint>(endpoint.id, {
    name: "ZenMux",
    description: "雪山方舟统一模型网关；模型能力与 reasoning_effort 枚举由平台目录声明。",
    provider: "openai-compatible",
    baseUrl: "https://zenmux.ai/api/v1",
    enabled: true,
    models
  });

  if (store.get<ModelEndpoint>("mdl-endpoint-local")) store.delete("mdl-endpoint-local");
  const defaultModel = models[0]!;
  for (const agent of store.list<Agent>("agent").filter((item) => item.model.endpointId === endpoint.id)) {
    const selected = models.find((model) => model.name === agent.model.name) ?? defaultModel;
    const supported = selected.reasoningEfforts ?? [];
    const effort = agent.model.reasoningEffort && supported.includes(agent.model.reasoningEffort)
      ? agent.model.reasoningEffort
      : selected.defaultReasoningEffort;
    const nextModel = modelConfigFromCatalog(selected, effort);
    if (JSON.stringify(agent.model) === JSON.stringify(nextModel)) continue;
    const version = store.update<Agent>(agent.id, { model: nextModel }, { versionAgent: true });
    store.update<Agent>(agent.id, { activeVersion: version.version });
  }
  return updated;
}
