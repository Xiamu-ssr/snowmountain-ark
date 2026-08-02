export type ResourceKind =
  | "agent"
  | "environment"
  | "vault"
  | "credential"
  | "memory-store"
  | "session"
  | "api-key"
  | "model-endpoint"
  | "runtime-profile";

export type ToolName =
  | "bash"
  | "read"
  | "write"
  | "edit"
  | "glob"
  | "grep"
  | "web_fetch"
  | "web_search";

export type PermissionMode = "full" | "workspace" | "approval" | "deny";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface BaseResource {
  id: string;
  name: string;
  description: string;
  tenantId?: string | undefined;
  ownerId?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface ModelConfig {
  provider: "mock" | "openai-compatible";
  name: string;
  baseUrl?: string | undefined;
  endpointId?: string | undefined;
  displayName?: string | undefined;
  contextWindow?: number | undefined;
  inputPricePerK?: number | undefined;
  cachedInputPricePerK?: number | undefined;
  outputPricePerK?: number | undefined;
  rpm?: number | undefined;
  tpm?: number | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}

export interface McpServerBinding {
  id: string;
  name: string;
  url: string;
  permission: Exclude<PermissionMode, "workspace">;
  credentialId?: string | undefined;
  source: "preset" | "manual" | "market";
  description?: string | undefined;
}

export interface Agent extends BaseResource {
  kind: "agent";
  /** Latest immutable version number. */
  version: number;
  /** Version currently served by every Session bound to this Agent. */
  activeVersion?: number | undefined;
  baseAgent: string;
  model: ModelConfig;
  systemPrompt: string;
  skillIds: string[];
  mcpIds: string[];
  mcpServers?: McpServerBinding[] | undefined;
  subAgentIds: string[];
  subAgentVersions?: Record<string, number> | undefined;
  toolPolicies: Record<ToolName, PermissionMode>;
  tags: string[];
}

export interface EnvironmentVariable {
  key: string;
  value: string;
}

export type EnvironmentPackageManager = "pip" | "apt" | "cargo" | "gem" | "go" | "npm";

export interface EnvironmentDependency {
  manager: EnvironmentPackageManager;
  name: string;
}

export interface Environment extends BaseResource {
  kind: "environment";
  dependencies: EnvironmentDependency[];
  variables: EnvironmentVariable[];
  initializationScript: string;
  credentialIds: string[];
  networkAllowlist: string[];
  filesystemMode: "read-only" | "read-write" | "read-write-no-delete";
}

export interface Vault extends BaseResource {
  kind: "vault";
}

interface CredentialBase extends BaseResource {
  kind: "credential";
  vaultId: string;
  secretCiphertext: string;
  validationStatus: "unvalidated" | "valid" | "invalid";
  lastValidatedAt?: string | undefined;
}

export interface CredentialMcpServer {
  id: string;
  name: string;
  url: string;
}

export interface McpStaticCredential extends CredentialBase {
  credentialType: "mcp-static";
  mcpServer: CredentialMcpServer;
}

export interface McpOAuthCredential extends CredentialBase {
  credentialType: "mcp-oauth";
  mcpServer: CredentialMcpServer;
  clientId?: string | undefined;
  clientSecretCiphertext?: string | undefined;
  tokenUrl?: string | undefined;
  scopes?: string[] | undefined;
  expiresAt?: string | undefined;
}

export interface EnvironmentCredential extends CredentialBase {
  credentialType: "environment";
  variableName: string;
  egressPolicy: "restricted" | "unrestricted";
  allowedDomains: string[];
}

export type Credential = McpStaticCredential | McpOAuthCredential | EnvironmentCredential;

export interface MemoryFile {
  id: string;
  path: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryStore extends BaseResource {
  kind: "memory-store";
  files: MemoryFile[];
}

export type SessionStatus = "idle" | "queued" | "running" | "waiting_approval" | "failed" | "stopped";

export interface SessionResourceConfig {
  cpu: number;
  memoryMiB: number;
  maxRuntimeSeconds: number;
  networkMode: "deny" | "full";
}

export interface ModelCatalogItem {
  id: string;
  endpointId: string;
  provider: "mock" | "openai-compatible";
  name: string;
  displayName: string;
  description: string;
  modalities: Array<"text" | "vision">;
  contextWindow?: number | undefined;
  inputPricePerK?: number | undefined;
  cachedInputPricePerK?: number | undefined;
  outputPricePerK?: number | undefined;
  rpm?: number | undefined;
  tpm?: number | undefined;
  reasoningEfforts?: ReasoningEffort[] | undefined;
  defaultReasoningEffort?: ReasoningEffort | undefined;
  enabled: boolean;
}

export interface ModelEndpoint extends BaseResource {
  kind: "model-endpoint";
  provider: "mock" | "openai-compatible";
  baseUrl?: string | undefined;
  apiKeyCiphertext?: string | undefined;
  models: ModelCatalogItem[];
  enabled: boolean;
}

export interface RuntimeProfile extends BaseResource {
  kind: "runtime-profile";
  engine: "snowmountain-harness" | "opencode";
  version: string;
  default: boolean;
  enabled: boolean;
  capabilities: string[];
}

export interface UserAccount {
  id: string;
  username: string;
  role: "admin" | "user";
  tenantId: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PendingApproval {
  id: string;
  call: ToolCall;
  reason: string;
  createdAt: string;
}

export interface Session extends BaseResource {
  kind: "session";
  agentId: string;
  environmentId: string;
  /** Immutable execution template captured when the Session is created. */
  environmentSnapshot: Environment;
  memoryStoreIds: string[];
  status: SessionStatus;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  workspacePath: string;
  resourceConfig: SessionResourceConfig;
  pendingApproval?: PendingApproval | undefined;
  startedAt?: string | undefined;
  stoppedAt?: string | undefined;
  lastError?: string | undefined;
  runtimeBinding?: {
    engine: RuntimeProfile["engine"];
    externalSessionId?: string | undefined;
    endpoint?: string | undefined;
    version?: string | undefined;
  } | undefined;
}

export type SessionEventType =
  | "user"
  | "assistant"
  | "thinking"
  | "tool_use"
  | "tool_result"
  | "policy"
  | "model_request_start"
  | "model_request_end"
  | "approval_request"
  | "approval_result"
  | "mcp_use"
  | "mcp_result"
  | "subagent_use"
  | "subagent_result"
  | "compaction"
  | "status"
  | "error";

export interface SessionEvent<T = unknown> {
  id: string;
  sessionId: string;
  sequence: number;
  type: SessionEventType;
  payload: T;
  createdAt: string;
}

/** Stable product-facing Session data-plane contract. */
export interface SessionApiTextPart {
  type: "text";
  text: string;
}

export interface SessionApiInputEvent {
  id?: string;
  type: "user.message";
  content: SessionApiTextPart[];
}

export type SessionApiEventType =
  | "user.message"
  | "assistant.message"
  | "assistant.thinking"
  | "tool.call"
  | "tool.result"
  | "mcp.call"
  | "mcp.result"
  | "subagent.call"
  | "subagent.result"
  | "session.status"
  | "runtime.error"
  | "runtime.policy"
  | "runtime.model.request.started"
  | "runtime.model.request.completed"
  | "runtime.compaction"
  | "runtime.approval.requested"
  | "runtime.approval.resolved";

export interface SessionApiEvent {
  id: string;
  session_id: string;
  sequence: number;
  type: SessionApiEventType;
  content?: SessionApiTextPart[];
  data?: unknown;
  created_at: string;
}

export type InteractionJobStatus = "queued" | "running" | "completed" | "failed";

export interface InteractionJob {
  id: string;
  sessionId: string;
  content: string;
  status: InteractionJobStatus;
  attempts: number;
  error?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface PolicyDecision {
  effect: "allow" | "deny" | "approval";
  reason: string;
  rule: string;
}

export interface MarketEntry {
  id: string;
  type: "mcp" | "skill" | "plugin" | "cli";
  title: string;
  description: string;
  version: string;
  tags: string[];
  badges?: string[] | undefined;
  category?: string | undefined;
  provider?: string | undefined;
  registry?: string | undefined;
  resource: string;
  downloadUrl: string;
  artifactUrl?: string | undefined;
  sha256?: string | undefined;
  permissions: string[];
  runtime: string;
  source: "local" | "remote";
  verification?: string | undefined;
  license?: string | undefined;
  access?: string | undefined;
  risk?: string[] | undefined;
  popularity?: { downloads?: number; installs?: number; stars?: number } | undefined;
}

export interface MarketSource {
  id: string;
  name: string;
  type: string;
  url: string;
  status: string;
  itemCount: number;
  strategy: string;
  note: string;
  syncedAt?: string | undefined;
}

export interface MarketCatalog {
  format?: string;
  items: MarketEntry[];
  sources?: MarketSource[] | undefined;
  summary?: { entries: number; types: Record<string, number>; categoriesByType: Record<string, Record<string, number>> } | undefined;
  offline?: boolean | undefined;
  source?: string | undefined;
  endpoint?: string | undefined;
  reason?: string | undefined;
}

export interface DependencyEdge {
  source: string;
  target: string;
  relation: string;
}

export interface ApiKey extends BaseResource {
  kind: "api-key";
  keyPrefix: string;
  keyHash: string;
  lastUsedAt?: string | undefined;
  revokedAt?: string | undefined;
}

export interface MonitoringSummary {
  sessions: number;
  running: number;
  waitingApproval: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCalls: number;
  modelRequests: number;
}

export interface AuditEvent {
  id: string;
  actor: string;
  action: string;
  target: string;
  method: string;
  statusCode: number;
  ip: string;
  requestId: string;
  createdAt: string;
}

export interface AuthStatus {
  enabled: boolean;
  authenticated: boolean;
  user?: string | undefined;
  role?: "admin" | "user" | undefined;
  tenantId?: string | undefined;
  csrfToken?: string | undefined;
  expiresAt?: string | undefined;
}

export type SpecStatus = "planned" | "partial" | "implemented" | "verified" | "deprecated";
export type SpecKind = "state-machine" | "capability-policy" | "component" | "data-lifecycle" | "integration";

export interface SpecDocument {
  dsl: "snowmountain.spec/v1";
  kind: SpecKind;
  metadata: { id: string; title: string; status: SpecStatus; owners: string[]; tags: string[] };
  intent: { summary: string; outcomes: string[]; nonGoals: string[] };
  knowledge: string[];
  specRefs?: string[] | undefined;
  contract: Record<string, unknown>;
  implementation: { code: string[]; notes: string[] };
  verification: { tests: string[]; assertions: Array<{ id: string; assertion: string }> };
  sourcePath: string;
  source: string;
}

export interface SpecFeature {
  id: string;
  label: string;
  status: SpecStatus;
  evidence?: string | undefined;
  specId: string;
}

export interface SpecRuntimeFact {
  id: string;
  label: string;
  value: string | number | boolean;
  source: string;
}

export interface SpecBundle {
  format: "snowmountain.spec.bundle/v1";
  project: { format: "snowmountain.spec.project/v1"; id: string; name: string; description: string; okfRoot: string; contractsRoot: string; repository?: string | undefined };
  source: string;
  schema: string;
  summary: { specs: number; features: number; statuses: Record<SpecStatus, number> };
  items: SpecDocument[];
  features: SpecFeature[];
  runtimeFacts?: SpecRuntimeFact[] | undefined;
}

export type ManagedResource =
  | Agent
  | Environment
  | Vault
  | Credential
  | MemoryStore
  | Session
  | ApiKey
  | ModelEndpoint
  | RuntimeProfile;

export const defaultToolPolicies: Record<ToolName, PermissionMode> = {
  bash: "full",
  read: "workspace",
  write: "workspace",
  edit: "workspace",
  glob: "workspace",
  grep: "workspace",
  web_fetch: "full",
  web_search: "full"
};
