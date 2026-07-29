import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Environment, Session, ToolCall } from "@snowmountain/contracts";
import { environmentInstallScript, Sandbox } from "../src/sandbox.js";

const now = new Date().toISOString();
const environment: Environment = {
  id: "env-test", kind: "environment", name: "test", description: "", createdAt: now, updatedAt: now,
  dependencies: [], variables: [], initializationScript: "", credentialIds: [],
  networkAllowlist: [], filesystemMode: "read-write-no-delete"
};
const session: Session = {
  id: "sesn-test", kind: "session", name: "test", description: "", createdAt: now, updatedAt: now,
  agentId: "agent-test", environmentId: "env-test", environmentSnapshot: environment, memoryStoreIds: [], status: "idle",
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, workspacePath: "/workspace",
  resourceConfig: { cpu: 1, memoryMiB: 512, maxRuntimeSeconds: 3600, networkMode: "full" }
};

function call(name: ToolCall["name"], input: Record<string, unknown>): ToolCall {
  return { id: `call-${name}`, name, input };
}

test("persists files across replaceable tool executions", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-sandbox-"));
  const sandbox = new Sandbox({ dataDir: root, driver: "local", image: "alpine:3.20" });
  try {
    await sandbox.execute(call("write", { file_path: "/workspace/runtime-probe.txt", content: "snowmountain-ark-managed-agent-probe" }), session, environment);
    const result = await sandbox.execute(call("read", { file_path: "/workspace/runtime-probe.txt" }), session, environment) as { content: string };
    assert.equal(result.content, "snowmountain-ark-managed-agent-probe");
    const pwd = await sandbox.execute(call("bash", { command: "pwd" }), session, environment) as { stdout: string };
    assert.equal(pwd.stdout.trim(), "/workspace");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects path traversal outside the session workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "snowmountain-sandbox-"));
  const sandbox = new Sandbox({ dataDir: root, driver: "local", image: "alpine:3.20" });
  try {
    await assert.rejects(() => sandbox.execute(call("write", { file_path: "../../escape.txt", content: "no" }), session, environment), /escapes the session workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("builds immutable Environment dependencies with their package managers", () => {
  const script = environmentInstallScript([
    { manager: "apt", name: "git" }, { manager: "pip", name: "httpx==0.28.1" },
    { manager: "npm", name: "tsx@4.19.4" }, { manager: "go", name: "golang.org/x/tools/gopls@latest" }
  ]);
  assert.match(script, /apt-get install -y --no-install-recommends 'git'/);
  assert.match(script, /pip install --no-cache-dir --break-system-packages 'httpx==0.28.1'/);
  assert.match(script, /npm install --global 'tsx@4.19.4'/);
  assert.match(script, /go install 'golang.org\/x\/tools\/gopls@latest'/);
});
