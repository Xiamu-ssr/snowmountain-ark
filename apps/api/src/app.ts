import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type {
  Agent,
  ApiKey,
  AuditEvent,
  Credential,
  DependencyEdge,
  Environment,
  EnvironmentCredential,
  ManagedResource,
  MarketCatalog,
  MarketEntry,
  McpOAuthCredential,
  McpStaticCredential,
  MemoryStore,
  ModelCatalogItem,
  ModelEndpoint,
  MonitoringSummary,
  ReasoningEffort,
  ResourceKind,
  RuntimeProfile,
  Session,
  SessionApiEvent,
  SessionEvent,
  SpecBundle,
  UserAccount,
  Vault
} from "@snowmountain/contracts";
import { defaultToolPolicies } from "@snowmountain/contracts";
import { config } from "./config.js";
import { AuthManager, LoginRateLimitError, passwordDigest } from "./auth.js";
import { Store } from "./db.js";
import { Harness } from "./harness.js";
import { createId } from "./ids.js";
import { fetchClientCredentialsToken } from "./mcp.js";
import { modelConfigFromCatalog, reconcileZenMuxCatalog } from "./model-catalog.js";
import { OpenCodeRuntime } from "./opencode-runtime.js";
import { InteractionQueue } from "./queue.js";
import { RuntimeRouter } from "./runtime.js";
import { Sandbox } from "./sandbox.js";
import { loadSpecBundle } from "./specs.js";
import { effectiveBuiltinTools } from "./tools.js";
import { environmentSecretValues, openSecret, sealSecret } from "./vault.js";

export interface AppOptions {
  databasePath?: string;
  dataDir?: string;
  logger?: boolean;
  seed?: boolean;
  opencodeProxyToken?: string;
  auth?: {
    username: string;
    password: string;
    cookieSecure?: boolean;
    cookiePath?: string;
    sessionHours?: number;
  };
}

const baseInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional().default("")
});

function canonicalMemoryPath(value: string): string {
  const path = value.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
  return `/${path.endsWith(".md") ? path : `${path}.md`}`;
}

const memoryPathInput = z.string().min(1).max(500).transform(canonicalMemoryPath).refine((path) => {
  const segments = path.slice(1).split("/");
  return path.endsWith(".md") && segments.every((segment) => segment.length > 0 && ![".", ".."].includes(segment));
}, "invalid_memory_path");

const toolNames = ["bash", "read", "write", "edit", "glob", "grep", "web_fetch", "web_search"] as const;
const reasoningEffortValues = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningEffort[];

const modelInput = z.object({
  provider: z.enum(["mock", "openai-compatible"]),
  name: z.string().min(1),
  baseUrl: z.string().url().optional(),
  endpointId: z.string().optional(),
  displayName: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  inputPricePerK: z.number().min(0).optional(),
  cachedInputPricePerK: z.number().min(0).optional(),
  outputPricePerK: z.number().min(0).optional(),
  rpm: z.number().int().positive().optional(),
  tpm: z.number().int().positive().optional(),
  reasoningEffort: z.enum(reasoningEffortValues).optional()
});

const mcpBindingInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().url(),
  permission: z.enum(["full", "approval", "deny"]),
  credentialId: z.string().optional(),
  source: z.enum(["preset", "manual", "market"]),
  description: z.string().optional()
});

const environmentDependencyInput = z.object({
  manager: z.enum(["pip", "apt", "cargo", "gem", "go", "npm"]),
  name: z.string().min(1).max(200).regex(/^[A-Za-z0-9@][A-Za-z0-9@._+:/=-]*$/)
});

const environmentVariableInput = z.object({
  key: z.string().min(1).max(120).regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  value: z.string().max(20_000)
});

const defaultRuntimeProfileId = "Snowmountain-Managed-Agents-Preview-20260715";
const openCodeRuntimeProfileId = "OpenCode-Headless-Preview-20260729";
const defaultResourceConfig = { cpu: 1, memoryMiB: 512, maxRuntimeSeconds: 3600, networkMode: "full" as const };
const sessionCreateInput = baseInput.extend({
  agentId: z.string(), environmentId: z.string(), memoryStoreIds: z.array(z.string()).max(20).optional(),
  resourceConfig: z.object({
    cpu: z.number().min(0.25).max(16),
    memoryMiB: z.number().int().min(128).max(65_536),
    maxRuntimeSeconds: z.number().int().min(60).max(86_400),
    networkMode: z.enum(["deny", "full"])
  }).optional()
});
const sessionApiEventsInput = z.object({
  events: z.array(z.object({
    id: z.string().min(1).max(200).optional(),
    type: z.literal("user.message"),
    content: z.array(z.object({ type: z.literal("text"), text: z.string().min(1).max(200_000) })).min(1).max(20)
  })).min(1).max(20),
  response_mode: z.enum(["async", "sync"]).optional().default("async")
});

function sessionApiEvent(event: SessionEvent): SessionApiEvent {
  const payload = event.payload as Record<string, unknown>;
  const base = { id: event.id, session_id: event.sessionId, sequence: event.sequence, created_at: event.createdAt };
  const content = [{ type: "text" as const, text: String(payload.content ?? "") }];
  switch (event.type) {
    case "user": return { ...base, type: "user.message", content };
    case "assistant": return { ...base, type: "assistant.message", content };
    case "thinking": return { ...base, type: "assistant.thinking", content };
    case "tool_use": return { ...base, type: "tool.call", data: payload };
    case "tool_result": return { ...base, type: "tool.result", data: payload };
    case "mcp_use": return { ...base, type: "mcp.call", data: payload };
    case "mcp_result": return { ...base, type: "mcp.result", data: payload };
    case "subagent_use": return { ...base, type: "subagent.call", data: payload };
    case "subagent_result": return { ...base, type: "subagent.result", data: payload };
    case "status": return { ...base, type: "session.status", data: payload };
    case "error": return { ...base, type: "runtime.error", data: payload };
    case "policy": return { ...base, type: "runtime.policy", data: payload };
    case "model_request_start": return { ...base, type: "runtime.model.request.started", data: payload };
    case "model_request_end": return { ...base, type: "runtime.model.request.completed", data: payload };
    case "compaction": return { ...base, type: "runtime.compaction", data: payload };
    case "approval_request": return { ...base, type: "runtime.approval.requested", data: payload };
    case "approval_result": return { ...base, type: "runtime.approval.resolved", data: payload };
  }
}

function sessionApiResource(session: Session): Record<string, unknown> {
  return {
    id: session.id,
    object: "session",
    name: session.name,
    description: session.description,
    agent_id: session.agentId,
    environment_id: session.environmentId,
    memory_store_ids: session.memoryStoreIds,
    status: session.status,
    usage: {
      input_tokens: session.inputTokens,
      output_tokens: session.outputTokens,
      cache_read_tokens: session.cacheReadTokens ?? 0,
      cache_write_tokens: session.cacheWriteTokens ?? 0
    },
    resource_config: session.resourceConfig,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    ...(session.lastError ? { last_error: session.lastError } : {})
  };
}

function sanitize(resource: ManagedResource): ManagedResource {
  if (resource.kind === "session") {
    const session = resource;
    resource = {
      ...session,
      cacheReadTokens: session.cacheReadTokens ?? 0,
      cacheWriteTokens: session.cacheWriteTokens ?? 0,
      resourceConfig: session.resourceConfig
        ? { ...session.resourceConfig, networkMode: session.resourceConfig.networkMode === "deny" ? "deny" : "full" }
        : defaultResourceConfig
    };
  }
  if (resource.kind === "agent") resource = { ...resource, activeVersion: resource.activeVersion ?? resource.version, mcpServers: resource.mcpServers ?? [] };
  if (resource.kind === "credential") {
    if (resource.credentialType === "mcp-oauth") {
      return { ...resource, secretCiphertext: "••••••••", clientSecretCiphertext: resource.clientSecretCiphertext ? "••••••••" : undefined };
    }
    return { ...resource, secretCiphertext: "••••••••" };
  }
  if (resource.kind === "api-key") return { ...resource, keyHash: "••••••••" };
  return resource;
}

function dependencyEdges(store: Store, tenantId?: string): DependencyEdge[] {
  const edges: DependencyEdge[] = [];
  for (const agent of store.list<Agent>("agent", tenantId)) {
    edges.push({ source: agent.id, target: `model:${agent.model.name}`, relation: "uses-model" });
    for (const id of agent.skillIds) edges.push({ source: agent.id, target: id, relation: "uses-skill" });
    for (const id of agent.mcpIds) edges.push({ source: agent.id, target: id, relation: "uses-mcp" });
    for (const binding of agent.mcpServers ?? []) {
      edges.push({ source: agent.id, target: `mcp:${binding.id}`, relation: "uses-mcp-server" });
      if (binding.credentialId) edges.push({ source: `mcp:${binding.id}`, target: binding.credentialId, relation: "uses-credential" });
    }
    for (const id of agent.subAgentIds) edges.push({ source: agent.id, target: id, relation: "delegates-to" });
  }
  for (const environment of store.list<Environment>("environment", tenantId)) {
    for (const credentialId of environment.credentialIds) {
      edges.push({ source: environment.id, target: credentialId, relation: "injects-env-credential" });
    }
  }
  for (const session of store.list<Session>("session", tenantId)) {
    edges.push({ source: session.id, target: session.agentId, relation: "runs-agent" });
    edges.push({ source: session.id, target: session.environmentId, relation: "binds-environment" });
    for (const id of session.memoryStoreIds) edges.push({ source: session.id, target: id, relation: "reads-memory" });
  }
  for (const credential of store.list<Credential>("credential", tenantId)) {
    edges.push({ source: credential.id, target: credential.vaultId, relation: "stored-in" });
  }
  return edges;
}

function seedStore(store: Store): void {
  if (!store.get<RuntimeProfile>(defaultRuntimeProfileId)) {
    store.create<RuntimeProfile>("runtime-profile", {
      id: defaultRuntimeProfileId,
      kind: "runtime-profile",
      name: "Snowmountain Managed Agents Preview",
      description: "基础 Managed Agent Runtime：持久 Session、自动上下文压缩、Tool/MCP 路由、策略、子 Agent 与按需 Sandbox。",
      tenantId: "system",
      ownerId: "platform",
      engine: "snowmountain-harness",
      version: "2026-07-30",
      default: true,
      enabled: true,
      capabilities: ["durable-session", "context-compaction", "tool-loop", "mcp-proxy", "subagents", "approval", "sandbox-as-tool"]
    });
  } else {
    store.update<RuntimeProfile>(defaultRuntimeProfileId, {
      name: "Snowmountain Managed Agents Preview",
      description: "基础 Managed Agent Runtime：持久 Session、自动上下文压缩、Tool/MCP 路由、策略、子 Agent 与按需 Sandbox。",
      version: "2026-07-30",
      default: true,
      enabled: true,
      capabilities: ["durable-session", "context-compaction", "tool-loop", "mcp-proxy", "subagents", "approval", "sandbox-as-tool"]
    });
  }
  if (!store.get<RuntimeProfile>(openCodeRuntimeProfileId)) {
    store.create<RuntimeProfile>("runtime-profile", {
      id: openCodeRuntimeProfileId,
      kind: "runtime-profile",
      name: "OpenCode Headless Preview",
      description: "OpenCode Server/SDK 执行内核试验；当前只验证模型循环、持久 Session 与 compact，内置 Tool 暂时关闭。",
      tenantId: "system",
      ownerId: "platform",
      engine: "opencode",
      version: "1.18.9-preview.1",
      default: false,
      enabled: Boolean(config.opencodeServerUrl),
      capabilities: ["durable-session", "context-compaction", "provider-agnostic", "tools-disabled-preview"]
    });
  } else {
    store.update<RuntimeProfile>(openCodeRuntimeProfileId, {
      name: "OpenCode Headless Preview",
      description: "OpenCode Server/SDK 执行内核灰度：模型循环、持久 Session 与自动 compact 已开放；Ark Tool Bridge 完成前内置 Tool 保持关闭。",
      version: "1.18.9-preview.2",
      default: false,
      enabled: Boolean(config.opencodeServerUrl),
      capabilities: ["durable-session", "context-compaction", "provider-agnostic", "tools-disabled-preview"]
    });
  }
  const zenMuxEndpoint = reconcileZenMuxCatalog(store);
  if (!zenMuxEndpoint && !store.get<ModelEndpoint>("mdl-endpoint-local")) {
    store.create<ModelEndpoint>("model-endpoint", {
      id: "mdl-endpoint-local",
      kind: "model-endpoint",
      name: "Local deterministic",
      description: "不调用外部 LLM 的验收模型，用于测试 Session、Tool 与事件契约。",
      tenantId: "system",
      ownerId: "platform",
      provider: "mock",
      enabled: true,
      models: [{
        id: "model-deterministic-local",
        endpointId: "mdl-endpoint-local",
        provider: "mock",
        name: "deterministic-local-harness",
        displayName: "Deterministic Local Harness",
        description: "无需模型 Credential；只执行确定性验收路径，不代表真实投顾推理。",
        modalities: ["text"],
        enabled: true,
        inputPricePerK: 0,
        outputPricePerK: 0
      }]
    });
  }
  if (store.list<Agent>("agent").length || store.list<Environment>("environment").length || store.list<Session>("session").length) return;
  const environment = store.create<Environment>("environment", {
    id: "env-default",
    kind: "environment",
    name: "Default isolated workspace",
    description: "Session-scoped /workspace with normal outbound network by default.",
    dependencies: [
      { manager: "apt", name: "git" },
      { manager: "apt", name: "ripgrep" }
    ],
    variables: [],
    initializationScript: "mkdir -p /workspace",
    credentialIds: [],
    networkAllowlist: [],
    filesystemMode: "read-write-no-delete"
  });
  const memory = store.create<MemoryStore>("memory-store", {
    id: "memstore-product-principles",
    kind: "memory-store",
    name: "Product principles",
    description: "Cross-session project principles stored separately from the event log.",
    files: [{
      id: "mem-brain-hands-session",
      path: "/architecture/brain-hands-session.md",
      content: "Keep the harness, execution targets, and append-only session log independently replaceable.",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }]
  });
  const agent = store.create<Agent>("agent", {
    id: "agent-snowmountain-guide",
    kind: "agent",
    name: "雪山向导",
    description: "A managed agent that can inspect and edit its isolated workspace.",
    version: 1,
    activeVersion: 1,
    baseAgent: defaultRuntimeProfileId,
    model: { provider: "mock", name: "deterministic-local-harness" },
    systemPrompt: "You are 雪山向导. Work only inside /workspace and report evidence from tools.",
    skillIds: [],
    mcpIds: [],
    subAgentIds: [],
    toolPolicies: { ...defaultToolPolicies, bash: "full", read: "workspace", write: "workspace" },
    tags: ["demo", "managed-agent"]
  });
  const session = store.create<Session>("session", {
    id: "sesn-snowmountain-demo",
    kind: "session",
    name: "雪山向导 · Demo Session",
    description: "A durable session with an append-only event log.",
    agentId: agent.id,
    environmentId: environment.id,
    environmentSnapshot: environment,
    memoryStoreIds: [memory.id],
    status: "idle",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    workspacePath: "/workspace",
    resourceConfig: defaultResourceConfig
  });
  store.appendEvent(session.id, "status", { status: "idle", content: "Session initialized" });
  store.create<Vault>("vault", {
    id: "vlt-default",
    kind: "vault",
    name: "Default vault",
    description: "Credentials are encrypted and only resolved by the proxy layer."
  });
}

function modelCatalog(store: Store): ModelCatalogItem[] {
  return store.list<ModelEndpoint>("model-endpoint", "system")
    .filter((endpoint) => endpoint.enabled)
    .flatMap((endpoint) => endpoint.models.filter((model) => model.enabled).map((model) => ({ ...model, endpointId: endpoint.id, provider: endpoint.provider })));
}

function resolveModelConfig(store: Store, requested: z.infer<typeof modelInput> | undefined): z.infer<typeof modelInput> {
  if (!requested) {
    const fallback = modelCatalog(store)[0];
    if (!fallback) throw new Error("no_enabled_model");
    return modelConfigFromCatalog(fallback, fallback.defaultReasoningEffort);
  }
  if (!requested.endpointId) return requested;
  const endpoint = store.get<ModelEndpoint>(requested.endpointId, "system");
  const model = endpoint?.models.find((candidate) => candidate.enabled && (candidate.name === requested.name || candidate.id === requested.name));
  if (!endpoint?.enabled || !model) throw new Error("model_catalog_item_not_found");
  return modelConfigFromCatalog({ ...model, endpointId: endpoint.id, provider: endpoint.provider }, requested.reasoningEffort);
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });
  const authOptions = {
    username: options.auth?.username ?? config.adminUsername,
    password: options.auth?.password ?? config.adminPassword,
    sessionHours: options.auth?.sessionHours ?? config.authSessionHours,
    cookieSecure: options.auth?.cookieSecure ?? config.authCookieSecure,
    cookiePath: options.auth?.cookiePath ?? config.authCookiePath
  };
  const opencodeProxyToken = options.opencodeProxyToken ?? config.opencodeProxyToken;
  await app.register(cors, { origin: authOptions.password ? false : true, credentials: true });
  const store = new Store(options.databasePath ?? resolve(config.dataDir, "snowmountain.db"));
  const specBundle = loadSpecBundle(config.specBundlePath);
  if (options.seed ?? true) seedStore(store);
  store.recoverInterruptedSessions();
  store.reconcileSessionTokenUsage();
  const sandbox = new Sandbox({
    dataDir: options.dataDir ?? config.dataDir,
    driver: config.sandboxDriver,
    image: config.sandboxImage,
    workerUrl: config.sandboxWorkerUrl,
    workerToken: config.sandboxWorkerToken,
    hostDataDir: config.sandboxHostDataDir
  });
  const harness = new Harness(store, sandbox);
  const opencode = new OpenCodeRuntime(store, sandbox, {
    serverUrl: config.opencodeServerUrl,
    serverUsername: config.opencodeServerUsername,
    serverPassword: config.opencodeServerPassword,
    providerId: config.opencodeProviderId
  });
  const runtime = new RuntimeRouter(store, { "snowmountain-harness": harness, opencode });
  const queue = new InteractionQueue(store, runtime, 4, (error) => app.log.error(error));
  const auth = new AuthManager(store, {
    ...authOptions
  });
  const actors = new WeakMap<object, string>();
  type Principal = { username: string; role: "admin" | "user"; tenantId: string };
  const principals = new WeakMap<object, Principal>();
  const principalFor = (request: FastifyRequest): Principal => principals.get(request) ?? { username: "local-admin", role: "admin", tenantId: "system" };
  const tenantScope = (request: FastifyRequest): string | undefined => principalFor(request).role === "admin" ? undefined : principalFor(request).tenantId;
  const visible = <T extends ManagedResource>(request: FastifyRequest, id: string): T | undefined => store.get<T>(id, tenantScope(request));
  const createFor = <T extends ManagedResource>(request: FastifyRequest, kind: ResourceKind, input: Omit<T, "id" | "createdAt" | "updatedAt"> & { id?: string }): T => {
    const principal = principalFor(request);
    return store.create<T>(kind, {
      ...input,
      tenantId: principal.role === "admin" ? input.tenantId ?? "default" : principal.tenantId,
      ownerId: principal.username
    });
  };
  const createSessionFor = async (request: FastifyRequest, input: z.infer<typeof sessionCreateInput>): Promise<Session | { error: string; ids?: string[] }> => {
    const agent = visible<Agent>(request, input.agentId);
    const environment = visible<Environment>(request, input.environmentId);
    if (!agent || !environment) return { error: "missing_agent_or_environment" };
    const missingMemories = (input.memoryStoreIds ?? []).filter((id) => !visible<MemoryStore>(request, id));
    if (missingMemories.length) return { error: "memory_store_not_found", ids: missingMemories };
    const session = createFor<Session>(request, "session", {
      kind: "session", name: input.name, description: input.description,
      agentId: input.agentId, environmentId: input.environmentId,
      environmentSnapshot: environment,
      memoryStoreIds: input.memoryStoreIds ?? [], status: "idle", inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0,
      workspacePath: "/workspace", resourceConfig: input.resourceConfig ?? defaultResourceConfig
    });
    await sandbox.provision(session, session.environmentSnapshot, environmentSecretValues(store, session.environmentSnapshot));
    store.appendEvent(session.id, "status", { status: "idle", content: "Session initialized" });
    return session;
  };
  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (principalFor(request).role !== "admin") await reply.code(403).send({ error: "admin_required" });
  };
  app.addHook("onClose", () => { queue.close(); store.close(); });
  queue.start();

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0] ?? request.url;
    if (!auth.enabled) {
      actors.set(request, "local-admin");
      principals.set(request, { username: "local-admin", role: "admin", tenantId: "system" });
      return;
    }
    if (path === "/v1/auth/status" || path === "/v1/auth/login" || path === "/health" || path.startsWith("/api/v1/")) return;
    if (!path.startsWith("/v1/") && path !== "/metrics") return;
    const session = auth.session(request);
    if (!session) {
      await reply.code(401).send({ error: "authentication_required" });
      return;
    }
    actors.set(request, session.username);
    principals.set(request, { username: session.username, role: session.role, tenantId: session.tenant_id });
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !auth.verifyCsrf(request, session)) {
      await reply.code(403).send({ error: "invalid_csrf_token" });
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const target = request.url.split("?", 1)[0] ?? request.url;
    store.appendAudit({
      actor: actors.get(request) ?? "anonymous",
      action: `${request.method} ${target}`,
      target,
      method: request.method,
      status_code: reply.statusCode,
      ip: request.ip,
      request_id: request.id
    });
  });

  app.get("/v1/auth/status", async (request) => auth.status(request));

  app.post("/v1/auth/login", async (request, reply) => {
    const parsed = z.object({ username: z.string().min(1).max(120), password: z.string().min(1).max(1000) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_login" });
    try {
      const result = auth.login(parsed.data.username, parsed.data.password, request.ip);
      if (!result) return reply.code(401).send({ error: "invalid_login" });
      actors.set(request, parsed.data.username);
      reply.header("set-cookie", auth.loginCookies(result));
      return { enabled: true, authenticated: true, user: parsed.data.username, role: result.role, tenantId: result.tenantId, expiresAt: result.expiresAt };
    } catch (error) {
      if (error instanceof LoginRateLimitError) return reply.code(429).send({ error: "login_rate_limited" });
      throw error;
    }
  });

  app.post("/v1/auth/logout", async (request, reply) => {
    auth.logout(request);
    reply.header("set-cookie", auth.clearCookies());
    return { authenticated: false };
  });

  app.post("/internal/opencode/v1/chat/completions", async (request, reply) => {
    const authorization = request.headers.authorization ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const expected = opencodeProxyToken;
    const authorized = Boolean(token && expected)
      && createHash("sha256").update(token).digest("hex") === createHash("sha256").update(expected).digest("hex");
    if (!authorized) return reply.code(401).send({ error: "invalid_opencode_proxy_token" });
    const parsed = z.object({ model: z.string().min(1) }).passthrough().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_model_request" });
    const endpoint = store.list<ModelEndpoint>("model-endpoint", "system")
      .find((candidate) => candidate.enabled && candidate.models.some((model) => model.enabled && model.name === parsed.data.model));
    const model = endpoint?.models.find((candidate) => candidate.enabled && candidate.name === parsed.data.model);
    const apiKey = endpoint?.apiKeyCiphertext ? openSecret(endpoint.apiKeyCiphertext) : process.env.MODEL_API_KEY;
    if (!endpoint?.baseUrl || !model || !apiKey) return reply.code(404).send({ error: "model_catalog_item_not_available" });
    const upstream = await fetch(`${endpoint.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ ...parsed.data, model: model.name }),
      signal: AbortSignal.timeout(180_000)
    });
    reply.code(upstream.status);
    reply.header("content-type", upstream.headers.get("content-type") ?? "application/json");
    const requestId = upstream.headers.get("x-request-id");
    if (requestId) reply.header("x-request-id", requestId);
    return reply.send(Buffer.from(await upstream.arrayBuffer()));
  });

  app.get<{ Querystring: { limit?: string } }>("/v1/audit", { preHandler: requireAdmin }, async (request): Promise<{ items: AuditEvent[] }> => ({
    items: store.listAudit(Number(request.query.limit ?? 200)).map((row) => ({
      id: row.id,
      actor: row.actor,
      action: row.action,
      target: row.target,
      method: row.method,
      statusCode: row.status_code,
      ip: row.ip,
      requestId: row.request_id,
      createdAt: row.created_at
    }))
  }));

  const requireApiKey = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const authorization = request.headers.authorization ?? "";
    const secret = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const keyHash = createHash("sha256").update(secret).digest("hex");
    const apiKey = store.list<ApiKey>("api-key").find((item) => item.keyHash === keyHash && !item.revokedAt);
    if (!apiKey) {
      await reply.code(401).send({ error: "invalid_api_key" });
      return;
    }
    actors.set(request, `api-key:${apiKey.id}`);
    principals.set(request, { username: `api-key:${apiKey.id}`, role: "user", tenantId: apiKey.tenantId ?? "default" });
    store.update<ApiKey>(apiKey.id, { lastUsedAt: new Date().toISOString() });
  };

  app.get("/health", async () => ({ status: "ok", resources: store.count(), sandbox: config.sandboxDriver }));

  app.get("/v1/model-catalog", async () => ({ items: modelCatalog(store) }));
  app.get("/v1/runtime-profiles", async () => ({
    items: store.list<RuntimeProfile>("runtime-profile", "system").filter((profile) => profile.enabled)
  }));

  const publicUser = (row: ReturnType<Store["listUsers"]>[number]): UserAccount => ({
    id: row.id,
    username: row.username,
    role: row.role,
    tenantId: row.tenant_id,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
  const publicEndpoint = (endpoint: ModelEndpoint) => ({
    ...endpoint,
    apiKeyCiphertext: undefined,
    credentialConfigured: Boolean(endpoint.apiKeyCiphertext)
  });

  app.get("/v1/admin/users", { preHandler: requireAdmin }, async () => ({ items: store.listUsers().map(publicUser) }));
  app.post("/v1/admin/users", { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = z.object({
      username: z.string().min(2).max(80).regex(/^[A-Za-z0-9._-]+$/),
      password: z.string().min(12).max(1000),
      tenantId: z.string().min(2).max(80).regex(/^[a-z0-9][a-z0-9-]*$/),
      role: z.enum(["admin", "user"]).optional().default("user")
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (store.getUserByUsername(parsed.data.username) || parsed.data.username === authOptions.username) return reply.code(409).send({ error: "username_exists" });
    const digest = passwordDigest(parsed.data.password);
    const user = store.createUser({
      id: createId("user"),
      username: parsed.data.username,
      password_salt: digest.salt,
      password_hash: digest.hash,
      role: parsed.data.role,
      tenant_id: parsed.data.tenantId
    });
    return reply.code(201).send(publicUser(user));
  });
  app.patch<{ Params: { id: string } }>("/v1/admin/users/:id", { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return store.setUserEnabled(request.params.id, parsed.data.enabled) ? { updated: true } : reply.code(404).send({ error: "not_found" });
  });

  const adminModelInput = z.object({
    name: z.string().min(1).max(120),
    description: z.string().max(1000).optional().default(""),
    provider: z.enum(["mock", "openai-compatible"]),
    baseUrl: z.string().url().optional(),
    apiKey: z.string().optional(),
    enabled: z.boolean().optional().default(true),
    models: z.array(z.object({
      name: z.string().min(1), displayName: z.string().min(1), description: z.string().max(1000).optional().default(""),
      modalities: z.array(z.enum(["text", "vision"])).min(1).optional().default(["text"]),
      contextWindow: z.number().int().positive().optional(), inputPricePerK: z.number().min(0).optional(), cachedInputPricePerK: z.number().min(0).optional(), outputPricePerK: z.number().min(0).optional(),
      rpm: z.number().int().positive().optional(), tpm: z.number().int().positive().optional(),
      reasoningEfforts: z.array(z.enum(reasoningEffortValues)).optional(), defaultReasoningEffort: z.enum(reasoningEffortValues).optional(),
      enabled: z.boolean().optional().default(true)
    })).min(1)
  });
  app.get("/v1/admin/model-endpoints", { preHandler: requireAdmin }, async () => ({ items: store.list<ModelEndpoint>("model-endpoint", "system").map(publicEndpoint) }));
  app.post("/v1/admin/model-endpoints", { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = adminModelInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.provider === "openai-compatible" && !parsed.data.baseUrl) return reply.code(400).send({ error: "base_url_required" });
    const id = createId("mdl-endpoint");
    const endpoint = store.create<ModelEndpoint>("model-endpoint", {
      id, kind: "model-endpoint", tenantId: "system", ownerId: principalFor(request).username,
      name: parsed.data.name, description: parsed.data.description, provider: parsed.data.provider,
      baseUrl: parsed.data.baseUrl, apiKeyCiphertext: parsed.data.apiKey ? sealSecret(parsed.data.apiKey) : undefined,
      enabled: parsed.data.enabled,
      models: parsed.data.models.map((model, index) => ({ ...model, id: `${id}-model-${index + 1}`, endpointId: id, provider: parsed.data.provider }))
    });
    return reply.code(201).send(publicEndpoint(endpoint));
  });
  app.patch<{ Params: { id: string } }>("/v1/admin/model-endpoints/:id", { preHandler: requireAdmin }, async (request, reply) => {
    const endpoint = store.get<ModelEndpoint>(request.params.id, "system");
    if (!endpoint) return reply.code(404).send({ error: "not_found" });
    const parsed = z.object({ enabled: z.boolean().optional(), apiKey: z.string().optional(), name: z.string().min(1).max(120).optional(), description: z.string().max(1000).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return publicEndpoint(store.update<ModelEndpoint>(endpoint.id, {
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      ...(parsed.data.apiKey ? { apiKeyCiphertext: sealSecret(parsed.data.apiKey) } : {}),
      ...(parsed.data.name ? { name: parsed.data.name } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {})
    }));
  });

  app.get("/v1/admin/runtime-profiles", { preHandler: requireAdmin }, async () => ({ items: store.list<RuntimeProfile>("runtime-profile", "system") }));
  app.post("/v1/admin/runtime-profiles", { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = baseInput.extend({ engine: z.enum(["snowmountain-harness", "opencode"]), version: z.string().min(1), enabled: z.boolean().optional().default(true), capabilities: z.array(z.string()).optional().default([]) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.engine === "opencode" && parsed.data.enabled && !config.opencodeServerUrl) return reply.code(400).send({ error: "opencode_server_not_configured" });
    return reply.code(201).send(store.create<RuntimeProfile>("runtime-profile", {
      kind: "runtime-profile", tenantId: "system", ownerId: principalFor(request).username,
      ...parsed.data, default: false
    }));
  });

  app.post("/v1/api-keys", async (request, reply) => {
    const parsed = baseInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const secret = `smak_${randomBytes(24).toString("base64url")}`;
    const apiKey = createFor<ApiKey>(request, "api-key", {
      kind: "api-key",
      name: parsed.data.name,
      description: parsed.data.description,
      keyPrefix: secret.slice(0, 12),
      keyHash: createHash("sha256").update(secret).digest("hex")
    });
    return reply.code(201).send({ ...sanitize(apiKey), secret });
  });

  const listRoutes: Array<{ path: string; kind: ResourceKind }> = [
    { path: "agents", kind: "agent" },
    { path: "environments", kind: "environment" },
    { path: "vaults", kind: "vault" },
    { path: "credentials", kind: "credential" },
    { path: "memory-stores", kind: "memory-store" },
    { path: "sessions", kind: "session" },
    { path: "api-keys", kind: "api-key" }
  ];
  for (const route of listRoutes) {
    app.get(`/v1/${route.path}`, async (request) => ({ items: store.list(route.kind, tenantScope(request)).map(sanitize) }));
    app.get<{ Params: { id: string } }>(`/v1/${route.path}/:id`, async (request, reply) => {
      const resource = visible(request, request.params.id);
      if (!resource || resource.kind !== route.kind) return reply.code(404).send({ error: "not_found" });
      return sanitize(resource);
    });
    app.delete<{ Params: { id: string } }>(`/v1/${route.path}/:id`, async (request, reply) => {
      const dependents = dependencyEdges(store, tenantScope(request)).filter((edge) => edge.target === request.params.id);
      if (dependents.length) return reply.code(409).send({ error: "resource_in_use", dependents });
      const resource = visible(request, request.params.id);
      if (!resource || resource.kind !== route.kind) return reply.code(404).send({ error: "not_found" });
      if (resource?.kind === "session") {
        runtime.stop(resource.id);
        await sandbox.destroy(resource.id);
      }
      return { deleted: store.delete(request.params.id) };
    });
  }

  app.post("/v1/agents", async (request, reply) => {
    const parsed = baseInput.extend({
      model: modelInput.optional(),
      systemPrompt: z.string().max(10_000).optional(),
      tags: z.array(z.string()).max(20).optional(),
      baseAgent: z.string().optional(),
      skillIds: z.array(z.string()).optional(),
      mcpIds: z.array(z.string()).optional(),
      mcpServers: z.array(mcpBindingInput).max(20).optional(),
      subAgentIds: z.array(z.string()).max(20).optional(),
      toolPolicies: z.record(z.enum(toolNames), z.enum(["full", "workspace", "approval", "deny"])).optional()
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const nestedSubAgent = (parsed.data.subAgentIds ?? [])
      .map((id) => visible<Agent>(request, id))
      .find((candidate) => candidate && candidate.subAgentIds.length > 0);
    if (nestedSubAgent) return reply.code(400).send({ error: "nested_multi_agent_not_allowed", agentId: nestedSubAgent.id });
    const missingCredential = (parsed.data.mcpServers ?? []).find((binding) => binding.credentialId && !visible<Credential>(request, binding.credentialId));
    if (missingCredential) return reply.code(400).send({ error: "credential_not_found", credentialId: missingCredential.credentialId });
    const wrongMcpCredential = (parsed.data.mcpServers ?? []).map((binding) => binding.credentialId ? visible<Credential>(request, binding.credentialId) : undefined).find((credential) => credential?.credentialType === "environment");
    if (wrongMcpCredential) return reply.code(400).send({ error: "credential_usage_mismatch", expected: "mcp", credentialId: wrongMcpCredential.id });
    const mismatchedMcpCredential = (parsed.data.mcpServers ?? []).find((binding) => {
      const credential = binding.credentialId ? visible<Credential>(request, binding.credentialId) : undefined;
      return credential && credential.credentialType !== "environment" && credential.mcpServer.id !== binding.id;
    });
    if (mismatchedMcpCredential) return reply.code(400).send({ error: "credential_server_mismatch", bindingId: mismatchedMcpCredential.id });
    const baseAgent = parsed.data.baseAgent ?? defaultRuntimeProfileId;
    if (!store.get<RuntimeProfile>(baseAgent, "system")?.enabled) return reply.code(400).send({ error: "runtime_profile_not_found", baseAgent });
    let resolvedModel: z.infer<typeof modelInput>;
    try { resolvedModel = resolveModelConfig(store, parsed.data.model); }
    catch { return reply.code(400).send({ error: "model_catalog_item_not_found" }); }
    return reply.code(201).send(createFor<Agent>(request, "agent", {
      kind: "agent",
      name: parsed.data.name,
      description: parsed.data.description,
      version: 1,
      activeVersion: 1,
      baseAgent,
      model: resolvedModel,
      systemPrompt: parsed.data.systemPrompt ?? "Work inside /workspace and cite tool evidence.",
      skillIds: parsed.data.skillIds ?? [], mcpIds: parsed.data.mcpIds ?? [], mcpServers: parsed.data.mcpServers ?? [], subAgentIds: parsed.data.subAgentIds ?? [],
      subAgentVersions: Object.fromEntries((parsed.data.subAgentIds ?? []).map((id) => [id, visible<Agent>(request, id)?.version]).filter((entry): entry is [string, number] => typeof entry[1] === "number")),
      toolPolicies: { ...defaultToolPolicies, ...parsed.data.toolPolicies },
      tags: parsed.data.tags ?? []
    }));
  });

  app.patch<{ Params: { id: string } }>("/v1/agents/:id", async (request, reply) => {
    const agent = visible<Agent>(request, request.params.id);
    if (!agent) return reply.code(404).send({ error: "not_found" });
    const patch = z.object({
      name: z.string().min(1).optional(), description: z.string().optional(),
      systemPrompt: z.string().max(10_000).optional(), tags: z.array(z.string()).max(20).optional(),
      model: modelInput.optional(), baseAgent: z.string().optional(),
      skillIds: z.array(z.string()).optional(), mcpIds: z.array(z.string()).optional(), mcpServers: z.array(mcpBindingInput).max(20).optional(), subAgentIds: z.array(z.string()).max(20).optional(),
      toolPolicies: z.record(z.enum(toolNames), z.enum(["full", "workspace", "approval", "deny"])).optional()
    }).safeParse(request.body);
    if (!patch.success) return reply.code(400).send({ error: patch.error.flatten() });
    if (patch.data.subAgentIds?.includes(agent.id)) return reply.code(400).send({ error: "agent_cannot_delegate_to_itself" });
    const nestedSubAgent = (patch.data.subAgentIds ?? [])
      .map((id) => visible<Agent>(request, id))
      .find((candidate) => candidate && candidate.subAgentIds.length > 0);
    if (nestedSubAgent) return reply.code(400).send({ error: "nested_multi_agent_not_allowed", agentId: nestedSubAgent.id });
    const missingCredential = (patch.data.mcpServers ?? []).find((binding) => binding.credentialId && !visible<Credential>(request, binding.credentialId));
    if (missingCredential) return reply.code(400).send({ error: "credential_not_found", credentialId: missingCredential.credentialId });
    const wrongMcpCredential = (patch.data.mcpServers ?? []).map((binding) => binding.credentialId ? visible<Credential>(request, binding.credentialId) : undefined).find((credential) => credential?.credentialType === "environment");
    if (wrongMcpCredential) return reply.code(400).send({ error: "credential_usage_mismatch", expected: "mcp", credentialId: wrongMcpCredential.id });
    const mismatchedMcpCredential = (patch.data.mcpServers ?? []).find((binding) => {
      const credential = binding.credentialId ? visible<Credential>(request, binding.credentialId) : undefined;
      return credential && credential.credentialType !== "environment" && credential.mcpServer.id !== binding.id;
    });
    if (mismatchedMcpCredential) return reply.code(400).send({ error: "credential_server_mismatch", bindingId: mismatchedMcpCredential.id });
    if (patch.data.baseAgent && !store.get<RuntimeProfile>(patch.data.baseAgent, "system")?.enabled) return reply.code(400).send({ error: "runtime_profile_not_found", baseAgent: patch.data.baseAgent });
    const cleanPatch = Object.fromEntries(Object.entries(patch.data).filter(([, value]) => value !== undefined)) as Partial<Agent>;
    if (patch.data.model) {
      try { cleanPatch.model = resolveModelConfig(store, patch.data.model); }
      catch { return reply.code(400).send({ error: "model_catalog_item_not_found" }); }
    }
    if (patch.data.subAgentIds) cleanPatch.subAgentVersions = Object.fromEntries(patch.data.subAgentIds.map((id) => [id, visible<Agent>(request, id)?.version]).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
    return store.update<Agent>(agent.id, cleanPatch, { versionAgent: true });
  });

  app.get<{ Params: { id: string } }>("/v1/agents/:id/versions", async (request, reply) => visible<Agent>(request, request.params.id) ? { items: store.listAgentVersions(request.params.id) } : reply.code(404).send({ error: "not_found" }));
  app.get<{ Params: { id: string; version: string } }>("/v1/agents/:id/versions/:version", async (request, reply) => {
    if (!visible<Agent>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    const agent = store.getAgentVersion(request.params.id, Number(request.params.version));
    return agent ?? reply.code(404).send({ error: "version_not_found" });
  });
  app.post<{ Params: { id: string } }>("/v1/agents/:id/active-version", async (request, reply) => {
    const agent = visible<Agent>(request, request.params.id);
    if (!agent) return reply.code(404).send({ error: "not_found" });
    const parsed = z.object({ version: z.number().int().positive() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (!store.getAgentVersion(agent.id, parsed.data.version)) return reply.code(404).send({ error: "version_not_found" });
    return sanitize(store.update<Agent>(agent.id, { activeVersion: parsed.data.version }));
  });

  app.post("/v1/environments", async (request, reply) => {
    const parsed = baseInput.extend({
      dependencies: z.array(environmentDependencyInput).max(50).optional(),
      variables: z.array(environmentVariableInput).max(20).optional(),
      initializationScript: z.string().max(50_000).optional(),
      credentialIds: z.array(z.string()).max(20).optional(),
      networkAllowlist: z.array(z.string()).optional(),
      filesystemMode: z.enum(["read-only", "read-write", "read-write-no-delete"]).optional()
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const credentials = (parsed.data.credentialIds ?? []).map((id) => visible<Credential>(request, id));
    if (credentials.some((credential) => credential?.credentialType !== "environment")) {
      return reply.code(400).send({ error: "environment_credential_required" });
    }
    return reply.code(201).send(createFor<Environment>(request, "environment", {
      kind: "environment", name: parsed.data.name, description: parsed.data.description,
      dependencies: parsed.data.dependencies ?? [], variables: parsed.data.variables ?? [],
      initializationScript: parsed.data.initializationScript ?? "",
      credentialIds: parsed.data.credentialIds ?? [],
      networkAllowlist: parsed.data.networkAllowlist ?? [], filesystemMode: parsed.data.filesystemMode ?? "read-write-no-delete"
    }));
  });

  app.patch<{ Params: { id: string } }>("/v1/environments/:id", async (request, reply) => {
    const environment = visible<Environment>(request, request.params.id);
    if (!environment) return reply.code(404).send({ error: "not_found" });
    const parsed = baseInput.partial().extend({
      dependencies: z.array(environmentDependencyInput).max(50).optional(),
      variables: z.array(environmentVariableInput).max(20).optional(),
      initializationScript: z.string().max(50_000).optional(),
      credentialIds: z.array(z.string()).max(20).optional(),
      networkAllowlist: z.array(z.string()).optional(),
      filesystemMode: z.enum(["read-only", "read-write", "read-write-no-delete"]).optional()
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const credentials = (parsed.data.credentialIds ?? []).map((id) => visible<Credential>(request, id));
    if (credentials.some((credential) => credential?.credentialType !== "environment")) {
      return reply.code(400).send({ error: "environment_credential_required" });
    }
    return store.update<Environment>(environment.id, parsed.data as Partial<Environment>);
  });

  app.post("/v1/vaults", async (request, reply) => {
    const parsed = baseInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return reply.code(201).send(createFor<Vault>(request, "vault", { kind: "vault", ...parsed.data }));
  });

  app.patch<{ Params: { id: string } }>("/v1/vaults/:id", async (request, reply) => {
    const vault = visible<Vault>(request, request.params.id);
    if (!vault) return reply.code(404).send({ error: "not_found" });
    const parsed = baseInput.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const cleanPatch = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as Partial<Vault>;
    return store.update<Vault>(vault.id, cleanPatch);
  });

  const mcpServerInput = z.object({
    id: z.string().min(1).max(160),
    name: z.string().min(1).max(160),
    url: z.string().url()
  });
  const mcpStaticCredentialInput = baseInput.extend({
    credentialType: z.literal("mcp-static"), vaultId: z.string(), mcpServer: mcpServerInput,
    secret: z.string().min(1)
  });
  const mcpOAuthCredentialInput = baseInput.extend({
    credentialType: z.literal("mcp-oauth"), vaultId: z.string(), mcpServer: mcpServerInput,
    secret: z.string().optional().default(""), clientId: z.string().optional(), clientSecret: z.string().optional(),
    tokenUrl: z.string().url().optional(), scopes: z.array(z.string()).optional(), expiresAt: z.string().datetime().optional()
  });
  const mcpCredentialInput = z.discriminatedUnion("credentialType", [mcpStaticCredentialInput, mcpOAuthCredentialInput]);
  const validatedMcpCredentialInput = z.discriminatedUnion("credentialType", [
    mcpStaticCredentialInput.extend({ validationReceipt: z.string().min(32) }),
    mcpOAuthCredentialInput.extend({ validationReceipt: z.string().min(32) })
  ]);
  const validationReceipts = new Map<string, { fingerprint: string; expiresAt: number }>();
  const credentialFingerprint = (value: Record<string, unknown>) => {
    const { validationReceipt: _receipt, ...credential } = value;
    return createHash("sha256").update(JSON.stringify(credential)).digest("hex");
  };
  const environmentCredentialInput = baseInput.extend({
    credentialType: z.literal("environment"), vaultId: z.string(),
    variableName: z.string().min(1).max(120).regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    secret: z.string().min(1), egressPolicy: z.enum(["restricted", "unrestricted"]),
    allowedDomains: z.array(z.string().min(1).max(253)).max(50).optional().default([])
  });

  app.post("/v1/credentials/validate", async (request, reply) => {
    const parsed = mcpCredentialInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const token = parsed.data.credentialType === "mcp-oauth" && parsed.data.tokenUrl && parsed.data.clientId && parsed.data.clientSecret
        ? (await fetchClientCredentialsToken({
            tokenUrl: parsed.data.tokenUrl,
            clientId: parsed.data.clientId,
            clientSecret: parsed.data.clientSecret,
            ...(parsed.data.scopes ? { scopes: parsed.data.scopes } : {})
          })).accessToken
        : parsed.data.secret;
      const response = await fetch(parsed.data.mcpServer.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "snowmountain-validation", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "snowmountain-ark", version: "0.3.0" } } }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) return { valid: false, status: response.status, checkedAt: new Date().toISOString() };
      const validationReceipt = randomBytes(32).toString("base64url");
      const now = Date.now();
      for (const [receipt, entry] of validationReceipts) if (entry.expiresAt <= now) validationReceipts.delete(receipt);
      validationReceipts.set(validationReceipt, { fingerprint: credentialFingerprint(parsed.data), expiresAt: now + 5 * 60_000 });
      return { valid: true, status: response.status, checkedAt: new Date().toISOString(), validationReceipt };
    } catch (error) {
      return reply.code(422).send({ valid: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/v1/credentials", async (request, reply) => {
    const environmentParsed = environmentCredentialInput.safeParse(request.body);
    const mcpParsed = validatedMcpCredentialInput.safeParse(request.body);
    if (!environmentParsed.success && !mcpParsed.success) return reply.code(400).send({ error: "invalid_credential" });
    if (environmentParsed.success) {
      const data = environmentParsed.data;
      if (!visible<Vault>(request, data.vaultId)) return reply.code(400).send({ error: "vault_not_found" });
      const credential = createFor<EnvironmentCredential>(request, "credential", {
        kind: "credential", name: data.name, description: data.description, vaultId: data.vaultId,
        secretCiphertext: sealSecret(data.secret), validationStatus: "valid", lastValidatedAt: new Date().toISOString(),
        credentialType: "environment",
        variableName: data.variableName,
        egressPolicy: data.egressPolicy,
        allowedDomains: data.egressPolicy === "restricted" ? data.allowedDomains : []
      });
      return reply.code(201).send(sanitize(credential));
    }

    if (!mcpParsed.success) return reply.code(400).send({ error: "invalid_credential" });
    const data = mcpParsed.data;
    if (!visible<Vault>(request, data.vaultId)) return reply.code(400).send({ error: "vault_not_found" });
    const receipt = validationReceipts.get(data.validationReceipt);
    validationReceipts.delete(data.validationReceipt);
    if (!receipt || receipt.expiresAt <= Date.now() || receipt.fingerprint !== credentialFingerprint(data)) {
      return reply.code(400).send({ error: "credential_validation_required" });
    }
    const base = {
      kind: "credential" as const, name: data.name, description: data.description, vaultId: data.vaultId,
      secretCiphertext: sealSecret(data.secret), validationStatus: "valid" as const, lastValidatedAt: new Date().toISOString()
    };
    if (data.credentialType === "mcp-static") {
      const credential = createFor<McpStaticCredential>(request, "credential", {
        ...base,
        credentialType: "mcp-static",
        mcpServer: data.mcpServer
      });
      return reply.code(201).send(sanitize(credential));
    }
    const credential = createFor<McpOAuthCredential>(request, "credential", {
      ...base,
      credentialType: "mcp-oauth",
      mcpServer: data.mcpServer,
      clientId: data.clientId,
      clientSecretCiphertext: data.clientSecret ? sealSecret(data.clientSecret) : undefined,
      tokenUrl: data.tokenUrl,
      scopes: data.scopes,
      expiresAt: data.expiresAt
    });
    return reply.code(201).send(sanitize(credential));
  });

  app.post("/v1/memory-stores", async (request, reply) => {
    const parsed = baseInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return reply.code(201).send(createFor<MemoryStore>(request, "memory-store", {
      kind: "memory-store", name: parsed.data.name, description: parsed.data.description,
      files: []
    }));
  });

  app.patch<{ Params: { id: string } }>("/v1/memory-stores/:id", async (request, reply) => {
    const memoryStore = visible<MemoryStore>(request, request.params.id);
    if (!memoryStore) return reply.code(404).send({ error: "not_found" });
    const parsed = baseInput.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const cleanPatch = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as Partial<MemoryStore>;
    return store.update<MemoryStore>(memoryStore.id, cleanPatch);
  });

  app.post<{ Params: { id: string } }>("/v1/memory-stores/:id/files", async (request, reply) => {
    const memoryStore = visible<MemoryStore>(request, request.params.id);
    if (!memoryStore) return reply.code(404).send({ error: "not_found" });
    const parsed = z.object({ path: memoryPathInput, content: z.string().min(1).max(100_000) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (memoryStore.files.some((file) => file.path === parsed.data.path)) return reply.code(409).send({ error: "memory_path_exists" });
    const now = new Date().toISOString();
    const file = { id: createId("memfile"), ...parsed.data, createdAt: now, updatedAt: now };
    store.update<MemoryStore>(memoryStore.id, { files: [...memoryStore.files, file] });
    return reply.code(201).send(file);
  });

  app.patch<{ Params: { id: string; fileId: string } }>("/v1/memory-stores/:id/files/:fileId", async (request, reply) => {
    const memoryStore = visible<MemoryStore>(request, request.params.id);
    if (!memoryStore) return reply.code(404).send({ error: "not_found" });
    const parsed = z.object({ path: memoryPathInput.optional(), content: z.string().min(1).max(100_000).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.path && memoryStore.files.some((file) => file.id !== request.params.fileId && file.path === parsed.data.path)) return reply.code(409).send({ error: "memory_path_exists" });
    let found = false;
    const filePatch = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
    const files = memoryStore.files.map((file) => {
      if (file.id !== request.params.fileId) return file;
      found = true;
      return { ...file, ...filePatch, updatedAt: new Date().toISOString() };
    });
    if (!found) return reply.code(404).send({ error: "memory_file_not_found" });
    return store.update<MemoryStore>(memoryStore.id, { files });
  });

  app.delete<{ Params: { id: string; fileId: string } }>("/v1/memory-stores/:id/files/:fileId", async (request, reply) => {
    const memoryStore = visible<MemoryStore>(request, request.params.id);
    if (!memoryStore) return reply.code(404).send({ error: "not_found" });
    const files = memoryStore.files.filter((file) => file.id !== request.params.fileId);
    if (files.length === memoryStore.files.length) return reply.code(404).send({ error: "memory_file_not_found" });
    store.update<MemoryStore>(memoryStore.id, { files });
    return { deleted: true };
  });

  app.post("/v1/sessions", async (request, reply) => {
    const parsed = sessionCreateInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const session = await createSessionFor(request, parsed.data);
    if ("error" in session) return reply.code(400).send(session);
    return reply.code(201).send(session);
  });

  app.get<{ Params: { id: string } }>("/v1/sessions/:id/effective-tools", async (request, reply) => {
    const session = visible<Session>(request, request.params.id);
    if (!session) return reply.code(404).send({ error: "not_found" });
    const currentAgent = store.get<Agent>(session.agentId);
    const activeVersion = currentAgent?.activeVersion ?? currentAgent?.version;
    const agent = activeVersion ? store.getAgentVersion(session.agentId, activeVersion) ?? currentAgent : currentAgent;
    if (!agent) return reply.code(409).send({ error: "pinned_agent_version_missing" });
    return {
      sessionId: session.id,
      agentId: agent.id,
      agentVersion: activeVersion,
      resolution: "Session → Agent 当前版本 → 内置工具策略 + MCP 动态发现 + 子 Agent 委派",
      builtin: effectiveBuiltinTools(agent).map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        permission: tool.permission,
        source: "runtime-builtin"
      })),
      mcp: (agent.mcpServers ?? []).map((binding) => ({
        bindingId: binding.id,
        name: binding.name,
        permission: binding.permission,
        credentialBinding: binding.credentialId ?? null,
        source: binding.source,
        discovery: "运行时 tools/list"
      })),
      subagents: agent.subAgentIds.map((id) => ({ agentId: id, version: agent.subAgentVersions?.[id], source: "pinned-agent-version" })),
      skills: agent.skillIds.map((id) => ({ id, source: "agent-version", runtimeEffect: "当前仅作为能力引用；尚未自动装载到 Prompt" }))
    };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/v1/sessions/:id/events", async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    return { items: store.events(request.params.id, Number(request.query.after ?? 0)) };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/v1/sessions/:id/events/stream", async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    let after = Number(request.query.after ?? 0);
    const emit = () => {
      for (const event of store.events(request.params.id, after)) {
        after = event.sequence;
        reply.raw.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    emit();
    const timer = setInterval(emit, 500);
    request.raw.on("close", () => clearInterval(timer));
  });

  app.post<{ Params: { id: string } }>("/v1/sessions/:id/interactions", async (request, reply) => {
    const parsed = z.object({ content: z.string().min(1), wait: z.boolean().optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const session = visible<Session>(request, request.params.id);
    if (!session) return reply.code(404).send({ error: "not_found" });
    if (["queued", "running", "waiting_approval"].includes(session.status)) return reply.code(409).send({ error: "session_running" });
    const job = queue.enqueue(session.id, parsed.data.content);
    if (parsed.data.wait) {
      await queue.wait(job.id);
      return { accepted: true, jobId: job.id, status: store.get<Session>(session.id)?.status };
    }
    return reply.code(202).send({ accepted: true, sessionId: session.id, jobId: job.id });
  });

  app.get<{ Params: { id: string } }>("/v1/interaction-jobs/:id", async (request, reply) => {
    const job = store.getInteractionJob(request.params.id);
    return job && visible<Session>(request, job.sessionId) ? job : reply.code(404).send({ error: "not_found" });
  });

  app.post<{ Params: { id: string; approvalId: string } }>("/v1/sessions/:id/approvals/:approvalId", async (request, reply) => {
    const parsed = z.object({ allowed: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    const resolved = harness.resolveApproval(request.params.id, request.params.approvalId, parsed.data.allowed);
    return resolved ? { resolved: true } : { resolved: false, autoApproval: true };
  });

  app.post<{ Params: { id: string } }>("/v1/sessions/:id/stop", async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    return queue.stop(request.params.id) ? { stopped: true } : reply.code(409).send({ error: "session_not_running" });
  });

  app.post("/api/v1/sessions", { preHandler: requireApiKey }, async (request, reply) => {
    const parsed = sessionCreateInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_session", details: parsed.error.flatten() });
    const session = await createSessionFor(request, parsed.data);
    if ("error" in session) return reply.code(400).send(session);
    return reply.code(201).send(sessionApiResource(session));
  });

  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id", { preHandler: requireApiKey }, async (request, reply) => {
    const session = visible<Session>(request, request.params.id);
    return session ? sessionApiResource(session) : reply.code(404).send({ error: "not_found" });
  });

  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/events", { preHandler: requireApiKey }, async (request, reply) => {
    const parsed = sessionApiEventsInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_events", details: parsed.error.flatten() });
    const session = visible<Session>(request, request.params.id);
    if (!session) return reply.code(404).send({ error: "not_found" });
    if (["queued", "running", "waiting_approval"].includes(session.status)) return reply.code(409).send({ error: "session_running" });
    const after = store.events(session.id, 0, 100_000).at(-1)?.sequence ?? 0;
    const content = parsed.data.events
      .map((event) => event.content.map((part) => part.text).join("\n"))
      .join("\n\n");
    const job = queue.enqueue(session.id, content);
    const acceptedEventIds = parsed.data.events.map((event) => event.id).filter((id): id is string => Boolean(id));
    if (parsed.data.response_mode === "sync") {
      await queue.wait(job.id);
      const events = store.events(session.id, after, 100_000).map(sessionApiEvent);
      return {
        object: "session.event.result",
        session_id: session.id,
        job_id: job.id,
        status: store.get<Session>(session.id)?.status,
        accepted_event_ids: acceptedEventIds,
        events,
        next_cursor: events.at(-1)?.sequence ?? after
      };
    }
    return reply.code(202).send({
      object: "session.event.accepted",
      session_id: session.id,
      job_id: job.id,
      status: "queued",
      accepted_event_ids: acceptedEventIds,
      event_cursor: after
    });
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/api/v1/sessions/:id/events", { preHandler: requireApiKey }, async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    const after = Number(request.query.after ?? 0);
    const data = store.events(request.params.id, after, 100_000).map(sessionApiEvent);
    return { object: "list", data, next_cursor: data.at(-1)?.sequence ?? after };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/api/v1/sessions/:id/events/stream", { preHandler: requireApiKey }, async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    let after = Number(request.query.after ?? 0);
    const emit = () => {
      for (const event of store.events(request.params.id, after)) {
        after = event.sequence;
        const external = sessionApiEvent(event);
        reply.raw.write(`id: ${external.sequence}\nevent: ${external.type}\ndata: ${JSON.stringify(external)}\n\n`);
      }
    };
    emit();
    const timer = setInterval(emit, 500);
    const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 15_000);
    request.raw.on("close", () => { clearInterval(timer); clearInterval(heartbeat); });
  });

  app.get<{ Params: { id: string } }>("/api/v1/interaction-jobs/:id", { preHandler: requireApiKey }, async (request, reply) => {
    const job = store.getInteractionJob(request.params.id);
    if (!job || !visible<Session>(request, job.sessionId)) return reply.code(404).send({ error: "not_found" });
    return { object: "interaction_job", job };
  });

  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/stop", { preHandler: requireApiKey }, async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    return queue.stop(request.params.id) ? { stopped: true } : reply.code(409).send({ error: "session_not_running" });
  });

  app.get<{ Querystring: { agentId?: string } }>("/v1/monitoring/summary", async (request): Promise<MonitoringSummary> => {
    const sessions = store.list<Session>("session", tenantScope(request)).filter((session) => !request.query.agentId || session.agentId === request.query.agentId);
    const events = sessions.flatMap((session) => store.events(session.id, 0, 10_000));
    return {
      sessions: sessions.length,
      running: sessions.filter((session) => session.status === "running").length,
      waitingApproval: sessions.filter((session) => session.status === "waiting_approval").length,
      failed: sessions.filter((session) => session.status === "failed").length,
      inputTokens: sessions.reduce((sum, session) => sum + session.inputTokens, 0),
      outputTokens: sessions.reduce((sum, session) => sum + session.outputTokens, 0),
      cacheReadTokens: sessions.reduce((sum, session) => sum + (session.cacheReadTokens ?? 0), 0),
      cacheWriteTokens: sessions.reduce((sum, session) => sum + (session.cacheWriteTokens ?? 0), 0),
      toolCalls: events.filter((event) => event.type === "tool_use").length,
      modelRequests: events.filter((event) => event.type === "model_request_end").length
    };
  });

  app.get("/metrics", { preHandler: requireAdmin }, async (_request, reply) => {
    const sessions = store.list<Session>("session");
    const events = sessions.flatMap((session) => store.events(session.id, 0, 10_000));
    const lines = [
      "# HELP snowmountain_sessions_total Managed sessions by current state.",
      "# TYPE snowmountain_sessions_total gauge",
      ...(["idle", "queued", "running", "waiting_approval", "failed", "stopped"] as const).map((status) => `snowmountain_sessions_total{status=\"${status}\"} ${sessions.filter((session) => session.status === status).length}`),
      "# HELP snowmountain_tokens_total Model tokens recorded by direction.",
      "# TYPE snowmountain_tokens_total counter",
      `snowmountain_tokens_total{direction=\"input\"} ${sessions.reduce((sum, session) => sum + session.inputTokens, 0)}`,
      `snowmountain_tokens_total{direction=\"output\"} ${sessions.reduce((sum, session) => sum + session.outputTokens, 0)}`,
      `snowmountain_tokens_total{direction=\"cache_read\"} ${sessions.reduce((sum, session) => sum + (session.cacheReadTokens ?? 0), 0)}`,
      `snowmountain_tokens_total{direction=\"cache_write\"} ${sessions.reduce((sum, session) => sum + (session.cacheWriteTokens ?? 0), 0)}`,
      "# HELP snowmountain_events_total Append-only session events by type.",
      "# TYPE snowmountain_events_total counter",
      ...Array.from(new Set(events.map((event) => event.type))).sort().map((type) => `snowmountain_events_total{type=\"${type}\"} ${events.filter((event) => event.type === type).length}`)
    ];
    return reply.type("text/plain; version=0.0.4; charset=utf-8").send(`${lines.join("\n")}\n`);
  });

  app.get("/v1/settings", { preHandler: requireAdmin }, async () => ({
    product: "Snowmountain Ark",
    mode: "tenant-isolated",
    sandboxDriver: config.sandboxDriver,
    sandboxImage: config.sandboxImage,
    sandboxWorker: config.sandboxDriver === "remote" ? config.sandboxWorkerUrl : undefined,
    marketIndexUrl: config.marketIndexUrl,
    marketPublicUrl: config.marketPublicUrl,
    agentRuntime: "runtime-profile-registry",
    commandNetworkDefault: "full",
    networkScope: "Docker command container only; web_fetch runs in Worker, MCP and model calls run through control-plane proxies",
    memoryExtraction: "disabled-explicit-writes-only",
    modelCredentialConfigured: store.list<ModelEndpoint>("model-endpoint", "system").some((endpoint) => Boolean(endpoint.apiKeyCiphertext)),
    publishedModelCount: modelCatalog(store).length,
    runtimeProfileCount: store.count("runtime-profile", "system"),
    userCount: store.listUsers().length,
    vaultMasterKeyConfigured: Boolean(process.env.VAULT_MASTER_KEY),
    apiKeyCount: store.count("api-key"),
    eventStore: "sqlite-wal",
    runtime: process.version
  }));

  app.get("/v1/specs", { preHandler: requireAdmin }, async (): Promise<SpecBundle> => ({
    ...specBundle,
    runtimeFacts: [
      { id: "runtime.harness", label: "Agent 运行时", value: config.opencodeServerUrl ? "runtime-router / snowmountain-harness + opencode-preview" : "runtime-router / snowmountain-harness", source: "RuntimeProfile" },
      { id: "runtime.model", label: "已发布模型目录项", value: modelCatalog(store).length, source: "ModelEndpoint" },
      { id: "runtime.tenancy", label: "数据隔离", value: "tenantId + admin/user", source: "AuthSession / SQLite" },
      { id: "runtime.sandbox", label: "Sandbox 驱动", value: config.sandboxDriver, source: "进程配置" },
      { id: "runtime.memory-extraction", label: "自动抽取长期 Memory", value: false, source: "memory.lifecycle" },
      { id: "runtime.resources", label: "中台资源数量", value: store.count(), source: "SQLite" },
      { id: "runtime.market", label: "Market 公开地址", value: config.marketPublicUrl, source: "进程配置" }
    ]
  }));

  app.get("/v1/dependencies", { preHandler: requireAdmin }, async (request) => ({ edges: dependencyEdges(store, tenantScope(request)) }));

  app.get("/v1/market/catalog", { preHandler: requireAdmin }, async () => {
    try {
      const response = await fetch(config.marketIndexUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`Market returned ${response.status}`);
      const payload = await response.json() as MarketCatalog;
      if (payload.format !== "snowmountain-market-catalog/v3" || !Array.isArray(payload.items)) throw new Error("Market returned an invalid catalog");
      return { ...payload, source: config.marketPublicUrl, endpoint: config.marketIndexUrl, offline: false };
    } catch (error) {
      app.log.warn({ error }, "Market catalog unavailable");
      return { items: [] as MarketEntry[], offline: true, source: config.marketPublicUrl, endpoint: config.marketIndexUrl, reason: "market_unreachable" };
    }
  });

  app.post<{ Params: { id: string } }>("/v1/sessions/:id/sandbox/inspect", async (request, reply) => {
    if (!visible<Session>(request, request.params.id)) return reply.code(404).send({ error: "not_found" });
    return sandbox.inspect(request.params.id);
  });

  return app;
}
