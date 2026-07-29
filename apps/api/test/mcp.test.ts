import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent, McpOAuthCredential, Vault } from "@snowmountain/contracts";
import { Store } from "../src/db.js";
import { McpProxy } from "../src/mcp.js";
import { openSecret, sealSecret } from "../src/vault.js";

test("discovers and calls a Streamable HTTP MCP through the proxy", async () => {
  let listRequests = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const rpc = JSON.parse(body) as { id: string | number; method: string; params?: Record<string, unknown> };
      assert.equal(request.headers["mcp-protocol-version"], "2026-07-28");
      assert.equal(request.headers["mcp-method"], rpc.method);
      assert.equal((rpc.params?._meta as Record<string, unknown>)?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
      if (rpc.method === "tools/call") assert.equal(request.headers["mcp-name"], "echo");
      if (rpc.method === "tools/list") listRequests += 1;
      const result = rpc.method === "server/discover"
        ? {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "public",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "echo-test", version: "1.0.0" } }
          }
        : rpc.method === "tools/list"
          ? { resultType: "complete", ttlMs: 60_000, cacheScope: "private", tools: [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] }
          : { resultType: "complete", content: [{ type: "text", text: String((rpc.params?.arguments as Record<string, unknown>)?.value ?? "") }] };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP test server did not bind");
  const root = await mkdtemp(join(tmpdir(), "snowmountain-mcp-"));
  const store = new Store(join(root, "test.db"));
  try {
    const agent = store.create<Agent>("agent", {
      kind: "agent", name: "MCP Agent", description: "", version: 1,
      baseAgent: "test", model: { provider: "mock", name: "mock" }, systemPrompt: "",
      skillIds: [], mcpIds: [], subAgentIds: [], tags: [],
      toolPolicies: { bash: "deny", read: "deny", write: "deny", edit: "deny", glob: "deny", grep: "deny", web_fetch: "deny", web_search: "deny" },
      mcpServers: [{ id: "echo-server", name: "Echo Server", url: `http://127.0.0.1:${address.port}/mcp`, permission: "full", source: "manual" }]
    });
    const proxy = new McpProxy(store);
    const discovered = await proxy.listTools(agent);
    assert.deepEqual(discovered.errors, []);
    assert.equal(discovered.tools.length, 1);
    assert.equal(discovered.tools[0]?.exposedName, "mcp__echo_server__echo");
    assert.equal((await proxy.listTools(agent)).tools.length, 1);
    assert.equal(listRequests, 1);
    const result = await proxy.call(discovered.tools[0]!, { value: "snowmountain" });
    assert.match(JSON.stringify(result), /snowmountain/);
  } finally {
    store.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("lets the official SDK fall back to a legacy MCP Server", async () => {
  let discovers = 0;
  let initializes = 0;
  const server = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const rpc = JSON.parse(body) as { id?: string | number; method: string };
      if (rpc.method === "server/discover") {
        discovers += 1;
        assert.equal(request.headers["mcp-protocol-version"], "2026-07-28");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }));
        return;
      }
      if (rpc.method === "initialize") {
        initializes += 1;
        assert.equal(request.headers["mcp-protocol-version"], undefined);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "legacy-test", version: "1.0.0" } }
        }));
        return;
      }
      if (rpc.method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      assert.equal(rpc.method, "tools/list");
      assert.equal(request.headers["mcp-protocol-version"], "2025-11-25");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Legacy MCP test server did not bind");
  const root = await mkdtemp(join(tmpdir(), "snowmountain-mcp-legacy-"));
  const store = new Store(join(root, "test.db"));
  try {
    const agent = store.create<Agent>("agent", {
      kind: "agent", name: "Legacy MCP Agent", description: "", version: 1,
      baseAgent: "test", model: { provider: "mock", name: "mock" }, systemPrompt: "",
      skillIds: [], mcpIds: [], subAgentIds: [], tags: [],
      toolPolicies: { bash: "deny", read: "deny", write: "deny", edit: "deny", glob: "deny", grep: "deny", web_fetch: "deny", web_search: "deny" },
      mcpServers: [{ id: "legacy-server", name: "Legacy Server", url: `http://127.0.0.1:${address.port}/mcp`, permission: "full", source: "manual" }]
    });
    assert.deepEqual((await new McpProxy(store).listTools(agent)).errors, []);
    assert.equal(discovers, 1);
    assert.equal(initializes, 1);
  } finally {
    store.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes an expired OAuth client-credentials token outside the Sandbox", async () => {
  let tokenRequests = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url === "/token") {
        tokenRequests += 1;
        assert.equal(request.headers.authorization, `Basic ${Buffer.from("client:secret").toString("base64")}`);
        assert.match(body, /grant_type=client_credentials/);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "fresh-access-token", expires_in: 3600 }));
        return;
      }
      assert.equal(request.headers.authorization, "Bearer fresh-access-token");
      const rpc = JSON.parse(body) as { id: string | number; method: string };
      response.writeHead(200, { "content-type": "application/json" });
      assert.equal(request.headers["mcp-protocol-version"], "2026-07-28");
      assert.equal(request.headers["mcp-method"], rpc.method);
      const result = rpc.method === "server/discover"
        ? {
            resultType: "complete",
            ttlMs: 60_000,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "oauth-test", version: "1.0.0" } }
          }
        : { resultType: "complete", ttlMs: 60_000, cacheScope: "private", tools: [] };
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("OAuth test server did not bind");
  const root = await mkdtemp(join(tmpdir(), "snowmountain-oauth-"));
  const store = new Store(join(root, "test.db"));
  try {
    const vault = store.create<Vault>("vault", { kind: "vault", name: "Test Vault", description: "" });
    const mcpServer = { id: "oauth-server", name: "OAuth Server", url: `http://127.0.0.1:${address.port}/mcp` };
    const credential = store.create<McpOAuthCredential>("credential", {
      kind: "credential", name: "OAuth MCP", description: "", vaultId: vault.id,
      credentialType: "mcp-oauth", mcpServer, validationStatus: "valid",
      secretCiphertext: sealSecret("expired-token"), expiresAt: new Date(0).toISOString(),
      clientId: "client", clientSecretCiphertext: sealSecret("secret"),
      tokenUrl: `http://127.0.0.1:${address.port}/token`, scopes: ["mcp.read"]
    });
    const agent = store.create<Agent>("agent", {
      kind: "agent", name: "OAuth Agent", description: "", version: 1,
      baseAgent: "test", model: { provider: "mock", name: "mock" }, systemPrompt: "",
      skillIds: [], mcpIds: [], subAgentIds: [], tags: [],
      toolPolicies: { bash: "deny", read: "deny", write: "deny", edit: "deny", glob: "deny", grep: "deny", web_fetch: "deny", web_search: "deny" },
      mcpServers: [{ id: "oauth-server", name: "OAuth Server", url: credential.mcpServer.url, permission: "full", source: "manual", credentialId: credential.id }]
    });
    const proxy = new McpProxy(store);
    assert.deepEqual((await proxy.listTools(agent)).errors, []);
    assert.deepEqual((await proxy.listTools(agent)).errors, []);
    assert.equal(tokenRequests, 1);
    const refreshed = store.get<McpOAuthCredential>(credential.id);
    assert.equal(openSecret(refreshed!.secretCiphertext), "fresh-access-token");
    assert.ok(Date.parse(refreshed!.expiresAt ?? "") > Date.now());
  } finally {
    store.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
