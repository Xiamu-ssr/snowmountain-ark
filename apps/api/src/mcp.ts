import type { Agent, Credential, McpOAuthCredential, McpServerBinding } from "@snowmountain/contracts";
import {
  Client,
  StreamableHTTPClientTransport,
  type AuthProvider,
  type Tool
} from "@modelcontextprotocol/client";
import { Store } from "./db.js";
import { openSecret, sealSecret } from "./vault.js";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_CLIENT_INFO = { name: "snowmountain-ark", version: "0.2.0" } as const;

export interface ExposedMcpTool {
  exposedName: string;
  remoteName: string;
  binding: McpServerBinding;
  definition: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
}

function safeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "server";
}

interface OAuthTokenResponse {
  access_token?: string;
  expires_in?: number;
  token_type?: string;
}

export async function fetchClientCredentialsToken(input: {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scopes?: string[];
}): Promise<{ accessToken: string; expiresAt: string }> {
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (input.scopes?.length) body.set("scope", input.scopes.join(" "));
  const response = await fetch(input.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      authorization: `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`
    },
    body,
    signal: AbortSignal.timeout(15_000)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OAuth token endpoint returned ${response.status}`);
  const payload = JSON.parse(text) as OAuthTokenResponse;
  if (!payload.access_token) throw new Error("OAuth token endpoint returned no access_token");
  const reportedLifetime = Number(payload.expires_in ?? 3600);
  const lifetimeSeconds = Number.isFinite(reportedLifetime) ? Math.max(60, reportedLifetime) : 3600;
  return {
    accessToken: payload.access_token,
    expiresAt: new Date(Date.now() + lifetimeSeconds * 1000).toISOString()
  };
}

export class McpProxy {
  private readonly refreshes = new Map<string, Promise<string>>();
  private readonly clients = new Map<string, Promise<Client>>();

  constructor(private readonly store: Store) {}

  async listTools(agent: Agent): Promise<{ tools: ExposedMcpTool[]; errors: Array<{ bindingId: string; message: string }> }> {
    const tools: ExposedMcpTool[] = [];
    const errors: Array<{ bindingId: string; message: string }> = [];
    for (const binding of agent.mcpServers ?? []) {
      if (binding.permission === "deny") continue;
      try {
        const remoteTools = (await (await this.client(binding)).listTools()).tools;
        for (const remote of remoteTools) {
          const exposedName = `mcp__${safeName(binding.name)}__${safeName(remote.name)}`;
          tools.push({
            exposedName,
            remoteName: remote.name,
            binding,
            definition: {
              type: "function",
              function: {
                name: exposedName,
                description: `[MCP ${binding.name}] ${remote.description ?? remote.name}`,
                parameters: this.inputSchema(remote)
              }
            }
          });
        }
      } catch (error) {
        errors.push({ bindingId: binding.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { tools, errors };
  }

  async call(tool: ExposedMcpTool, args: Record<string, unknown>): Promise<unknown> {
    return (await this.client(tool.binding)).callTool({ name: tool.remoteName, arguments: args });
  }

  async resolveCredential(credentialId: string): Promise<string> {
    const credential = this.store.get<Credential>(credentialId);
    if (!credential) throw new Error(`Credential not found: ${credentialId}`);
    return this.accessToken(credential);
  }

  private async accessToken(credential: Credential, forceRefresh = false): Promise<string> {
    if (credential.credentialType === "environment") {
      throw new Error(`Environment Credential ${credential.id} cannot authenticate an MCP Server`);
    }
    const current = openSecret(credential.secretCiphertext);
    if (credential.credentialType === "mcp-static") return current;
    if (!forceRefresh && current && current !== "oauth-pending" && (!credential.expiresAt || Date.parse(credential.expiresAt) > Date.now() + 60_000)) return current;
    const inFlight = this.refreshes.get(credential.id);
    if (inFlight) return inFlight;
    const tokenUrl = credential.tokenUrl;
    const clientId = credential.clientId;
    const clientSecretCiphertext = credential.clientSecretCiphertext;
    if (!tokenUrl || !clientId || !clientSecretCiphertext) {
      throw new Error(`OAuth Credential ${credential.id} has expired and cannot refresh without token URL, client ID and client secret`);
    }
    const oauth = credential as McpOAuthCredential;
    const refresh = fetchClientCredentialsToken({
      tokenUrl,
      clientId,
      clientSecret: openSecret(clientSecretCiphertext),
      ...(oauth.scopes ? { scopes: oauth.scopes } : {})
    }).then(({ accessToken, expiresAt }) => {
      this.store.update<Credential>(credential.id, {
        secretCiphertext: sealSecret(accessToken),
        expiresAt,
        validationStatus: "valid",
        lastValidatedAt: new Date().toISOString()
      });
      return accessToken;
    }).finally(() => this.refreshes.delete(credential.id));
    this.refreshes.set(credential.id, refresh);
    return refresh;
  }

  private credential(binding: McpServerBinding): Credential | undefined {
    if (!binding.credentialId) return undefined;
    const credential = this.store.get<Credential>(binding.credentialId);
    if (!credential) throw new Error(`Credential not found: ${binding.credentialId}`);
    if (credential.credentialType === "environment") throw new Error(`Credential ${credential.id} is not an MCP Credential`);
    if (credential.mcpServer.id !== binding.id) throw new Error(`Credential ${credential.id} belongs to a different MCP Server`);
    return credential;
  }

  private authProvider(binding: McpServerBinding): AuthProvider | undefined {
    const initial = this.credential(binding);
    if (!initial) return undefined;
    const provider: AuthProvider = {
      token: async () => {
        const current = this.credential(binding);
        if (!current) return undefined;
        const secret = await this.accessToken(current);
        return secret && secret !== "oauth-pending" ? secret : undefined;
      }
    };
    if (initial.credentialType === "mcp-oauth") {
      provider.onUnauthorized = async () => {
        const current = this.credential(binding);
        if (!current || current.credentialType !== "mcp-oauth") return;
        await this.accessToken(current, true);
      };
    }
    return provider;
  }

  private client(binding: McpServerBinding): Promise<Client> {
    const key = `${binding.id}\u0000${binding.url}\u0000${binding.credentialId ?? "anonymous"}`;
    const existing = this.clients.get(key);
    if (existing) return existing;
    const pending = this.connect(binding).catch((error) => {
      if (this.clients.get(key) === pending) this.clients.delete(key);
      throw error;
    });
    this.clients.set(key, pending);
    return pending;
  }

  private async connect(binding: McpServerBinding): Promise<Client> {
    const client = new Client(MCP_CLIENT_INFO, {
      capabilities: {},
      versionNegotiation: { mode: "auto", probe: { timeoutMs: 5_000 } },
      inputRequired: { autoFulfill: false },
      cachePartition: binding.credentialId ?? `anonymous:${binding.id}`,
      defaultCacheTtlMs: 0
    });
    const authProvider = this.authProvider(binding);
    const transport = new StreamableHTTPClientTransport(
      new URL(binding.url),
      authProvider ? { authProvider, onInsufficientScope: "throw" } : { onInsufficientScope: "throw" }
    );
    try {
      await client.connect(transport, { timeout: 15_000 });
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw new Error(`MCP ${binding.name} connection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private inputSchema(tool: Tool): Record<string, unknown> {
    return typeof tool.inputSchema === "object" && tool.inputSchema !== null
      ? tool.inputSchema as Record<string, unknown>
      : { type: "object", properties: {} };
  }
}
