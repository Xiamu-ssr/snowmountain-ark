import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Environment, EnvironmentDependency, Session, ToolCall } from "@snowmountain/contracts";
import { searchWeb } from "./web-search.js";

const execFileAsync = promisify(execFile);
const validSessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

function processErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & { stderr?: string; stdout?: string; code?: string | number };
  return [detail.message, detail.stderr, detail.stdout, detail.code].filter(Boolean).join("\n");
}

function isMissingContainerError(error: unknown): boolean {
  return /No such (?:object|container)|is not running/i.test(processErrorText(error));
}

function isContainerNameConflict(error: unknown): boolean {
  return /Conflict.*container name|name .* is already in use/i.test(processErrorText(error));
}

function assertSessionId(sessionId: string): void {
  if (!validSessionId.test(sessionId)) throw new Error("Invalid session ID");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function groupedDependencies(dependencies: EnvironmentDependency[]): Map<EnvironmentDependency["manager"], string[]> {
  const groups = new Map<EnvironmentDependency["manager"], string[]>();
  for (const dependency of dependencies) groups.set(dependency.manager, [...(groups.get(dependency.manager) ?? []), dependency.name]);
  return groups;
}

export function environmentInstallScript(dependencies: EnvironmentDependency[]): string {
  if (!dependencies.length) return "";
  const groups = groupedDependencies(dependencies);
  const apt = [...(groups.get("apt") ?? [])];
  if (groups.has("pip")) apt.push("python3", "python3-pip");
  if (groups.has("cargo")) apt.push("cargo");
  if (groups.has("gem")) apt.push("ruby-full");
  if (groups.has("go")) apt.push("golang-go");
  const commands = ["set -eu"];
  if (apt.length) {
    commands.push(
      "apt-get update",
      `DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${[...new Set(apt)].map(shellQuote).join(" ")}`,
      "rm -rf /var/lib/apt/lists/*"
    );
  }
  const pip = groups.get("pip");
  if (pip?.length) commands.push(`python3 -m pip install --no-cache-dir --break-system-packages ${pip.map(shellQuote).join(" ")}`);
  const npm = groups.get("npm");
  if (npm?.length) commands.push(`npm install --global ${npm.map(shellQuote).join(" ")}`);
  const cargo = groups.get("cargo");
  if (cargo?.length) commands.push(...cargo.map((name) => `cargo install --root /usr/local ${shellQuote(name)}`));
  const gem = groups.get("gem");
  if (gem?.length) commands.push(`gem install --no-document ${gem.map(shellQuote).join(" ")}`);
  const go = groups.get("go");
  if (go?.length) commands.push(...go.map((name) => `GOBIN=/usr/local/bin go install ${shellQuote(name.includes("@") ? name : `${name}@latest`)}`));
  return commands.join("\n");
}

export interface SandboxOptions {
  dataDir: string;
  driver: "local" | "docker" | "remote";
  image: string;
  workerUrl?: string | undefined;
  workerToken?: string | undefined;
  hostDataDir?: string | undefined;
}

export class Sandbox {
  private readonly imageBuilds = new Map<string, Promise<string>>();
  private readonly sessionContainerBuilds = new Map<string, Promise<void>>();
  private readonly readySessionContainers = new Set<string>();

  constructor(private readonly options: SandboxOptions) {}

  async provision(session: Session, environment: Environment, secretEnvironment: Record<string, string> = {}): Promise<string> {
    assertSessionId(session.id);
    if (this.options.driver === "remote") {
      await this.remote("/v1/provision", "POST", { session, environment, secretEnvironment });
      return "/workspace";
    }
    const workspace = await this.ensureWorkspace(session.id);
    if (this.options.driver === "docker") {
      const image = await this.environmentImage(environment);
      await this.ensureSessionContainer(session, environment, image);
    }
    return workspace;
  }

  private async ensureWorkspace(sessionId: string): Promise<string> {
    assertSessionId(sessionId);
    const workspace = resolve(this.options.dataDir, "workspaces", sessionId);
    await mkdir(workspace, { recursive: true });
    return workspace;
  }

  private containerName(sessionId: string): string {
    return `snowmountain-session-${createHash("sha256").update(sessionId).digest("hex").slice(0, 20)}`;
  }

  private environmentImageTag(environment: Environment): string {
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ id: environment.id, updatedAt: environment.updatedAt, dependencies: environment.dependencies, base: this.options.image }))
      .digest("hex")
      .slice(0, 24);
    return `snowmountain-environment:${fingerprint}`;
  }

  private async environmentImage(environment: Environment): Promise<string> {
    if (!environment.dependencies.length) return this.options.image;
    const tag = this.environmentImageTag(environment);
    try {
      await execFileAsync("docker", ["image", "inspect", tag], { timeout: 15_000, maxBuffer: 100_000 });
      return tag;
    } catch {
      // Build below. The in-process promise prevents duplicate builders for the same Environment revision.
    }
    const existing = this.imageBuilds.get(tag);
    if (existing) return existing;
    const build = this.buildEnvironmentImage(environment, tag).finally(() => this.imageBuilds.delete(tag));
    this.imageBuilds.set(tag, build);
    return build;
  }

  private async buildEnvironmentImage(environment: Environment, tag: string): Promise<string> {
    const builder = `snowmountain-env-build-${randomBytes(8).toString("hex")}`;
    const installScript = environmentInstallScript(environment.dependencies);
    try {
      await execFileAsync("docker", ["run", "-d", "--name", builder, this.options.image, "sh", "-lc", "while :; do sleep 3600; done"], { timeout: 60_000, maxBuffer: 500_000 });
      await execFileAsync("docker", ["exec", builder, "sh", "-lc", installScript], { timeout: 900_000, maxBuffer: 2_000_000 });
      await execFileAsync("docker", ["commit", builder, tag], { timeout: 120_000, maxBuffer: 500_000 });
      return tag;
    } finally {
      await execFileAsync("docker", ["rm", "-f", builder], { timeout: 30_000, maxBuffer: 100_000 }).catch(() => undefined);
    }
  }

  private async ensureSessionContainer(session: Session, environment: Environment, image: string): Promise<void> {
    const name = this.containerName(session.id);
    if (this.readySessionContainers.has(name)) return;
    const existingBuild = this.sessionContainerBuilds.get(name);
    if (existingBuild) return existingBuild;
    const build = this.ensureSessionContainerUnlocked(session, environment, image, name)
      .finally(() => this.sessionContainerBuilds.delete(name));
    this.sessionContainerBuilds.set(name, build);
    return build;
  }

  private async containerState(name: string): Promise<"running" | "stopped" | "missing"> {
    try {
      const { stdout } = await execFileAsync("docker", ["inspect", "-f", "{{.State.Running}}", name], { timeout: 60_000, maxBuffer: 100_000 });
      return stdout.trim() === "true" ? "running" : "stopped";
    } catch (error) {
      if (isMissingContainerError(error)) return "missing";
      throw error;
    }
  }

  private async ensureSessionContainerUnlocked(session: Session, environment: Environment, image: string, name: string): Promise<void> {
    const state = await this.containerState(name);
    if (state === "running") {
      this.readySessionContainers.add(name);
      return;
    }
    if (state === "stopped") await execFileAsync("docker", ["rm", "-f", name], { timeout: 60_000, maxBuffer: 100_000 });
    const workspace = await this.ensureWorkspace(session.id);
    const mountWorkspace = this.options.hostDataDir ? resolve(this.options.hostDataDir, "workspaces", session.id) : workspace;
    const resource = session.resourceConfig;
    const networkArgs = resource.networkMode === "deny" ? ["--network", "none"] : [];
    const environmentArgs = environment.variables.flatMap((variable) => ["-e", `${variable.key}=${variable.value}`]);
    const mountMode = environment.filesystemMode === "read-only" ? "ro" : "rw";
    let created = false;
    const start = () => execFileAsync("docker", [
      "run", "-d", "--name", name, ...networkArgs, "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", "128", "--memory", `${resource.memoryMiB}m`, "--cpus", String(resource.cpu),
      ...environmentArgs,
      "-v", `${mountWorkspace}:/workspace:${mountMode}`, "-w", "/workspace",
      image, "sh", "-lc", "while :; do sleep 3600; done"
    ], { timeout: 90_000, maxBuffer: 500_000 });
    try {
      try {
        await start();
        created = true;
      } catch (error) {
        if (!isContainerNameConflict(error)) throw error;
        const conflictState = await this.containerState(name);
        if (conflictState === "running") {
          this.readySessionContainers.add(name);
          return;
        }
        if (conflictState === "stopped") await execFileAsync("docker", ["rm", "-f", name], { timeout: 60_000, maxBuffer: 100_000 });
        await start();
        created = true;
      }
      if (environment.initializationScript.trim()) {
        await execFileAsync("docker", ["exec", name, "sh", "-lc", environment.initializationScript], { timeout: Math.min(resource.maxRuntimeSeconds, 3600) * 1000, maxBuffer: 2_000_000 });
      }
      this.readySessionContainers.add(name);
    } catch (error) {
      if (created) await execFileAsync("docker", ["rm", "-f", name], { timeout: 60_000, maxBuffer: 100_000 }).catch(() => undefined);
      throw error;
    }
  }

  async workspacePath(sessionId: string, requested: string): Promise<string> {
    const workspace = await this.ensureWorkspace(sessionId);
    const relativePath = requested === "/workspace"
      ? ""
      : requested.startsWith("/workspace/")
        ? requested.slice("/workspace/".length)
        : requested;
    const target = resolve(workspace, relativePath);
    if (target !== workspace && !target.startsWith(`${workspace}${sep}`)) throw new Error("Path escapes the session workspace");
    const existing = existsSync(target) ? target : dirname(target);
    if (existsSync(existing)) {
      const resolvedExisting = await realpath(existing);
      const resolvedWorkspace = await realpath(workspace);
      if (resolvedExisting !== resolvedWorkspace && !resolvedExisting.startsWith(`${resolvedWorkspace}${sep}`)) throw new Error("Symlink escapes the session workspace");
    }
    return target;
  }

  async execute(call: ToolCall, session: Session, environment: Environment, secretEnvironment: Record<string, string> = {}): Promise<unknown> {
    if (this.options.driver === "remote") return this.remote("/v1/execute", "POST", { call, session, environment, secretEnvironment });
    await this.ensureWorkspace(session.id);
    if (["bash", "glob", "grep"].includes(call.name)) await this.provision(session, environment, secretEnvironment);
    switch (call.name) {
      case "bash":
        return this.runCommand(session, environment, String(call.input.command ?? ""), secretEnvironment);
      case "read": {
        const filePath = await this.workspacePath(session.id, String(call.input.file_path ?? ""));
        return { content: await readFile(filePath, "utf8"), file_path: this.publicPath(session.id, filePath) };
      }
      case "write": {
        const filePath = await this.workspacePath(session.id, String(call.input.file_path ?? ""));
        const content = String(call.input.content ?? "");
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, content, "utf8");
        return { bytes_written: Buffer.byteLength(content), file_path: this.publicPath(session.id, filePath) };
      }
      case "edit": {
        const filePath = await this.workspacePath(session.id, String(call.input.file_path ?? ""));
        const before = String(call.input.old_string ?? "");
        const after = String(call.input.new_string ?? "");
        const source = await readFile(filePath, "utf8");
        if (!source.includes(before)) throw new Error("edit old_string was not found");
        await writeFile(filePath, source.replace(before, after), "utf8");
        return { replacements: 1, file_path: this.publicPath(session.id, filePath) };
      }
      case "glob":
        return this.runCommand(session, environment, "find . -type f -maxdepth 6 | sort | head -200", {});
      case "grep": {
        const query = String(call.input.pattern ?? "").replaceAll("'", "'\\''");
        return this.runCommand(session, environment, `grep -RIn -- '${query}' . | head -200`, {});
      }
      case "web_fetch": {
        const response = await fetch(String(call.input.url), { signal: AbortSignal.timeout(15_000) });
        const text = await response.text();
        return { status: response.status, content: text.slice(0, 50_000) };
      }
      case "web_search":
        return searchWeb(String(call.input.query ?? ""), { ...(typeof call.input.max_results === "number" ? { maxResults: call.input.max_results } : {}) });
      default:
        throw new Error(`Unsupported tool: ${String(call.name)}`);
    }
  }

  private publicPath(sessionId: string, path: string): string {
    const workspace = resolve(this.options.dataDir, "workspaces", sessionId);
    const suffix = relative(workspace, path);
    return suffix ? `/workspace/${suffix}` : "/workspace";
  }

  private async runCommand(session: Session, environment: Environment, command: string, secretEnvironment: Record<string, string>): Promise<unknown> {
    const resource = session.resourceConfig;
    if (this.options.driver === "docker") {
      const secretArgs = Object.entries(secretEnvironment).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
      const name = this.containerName(session.id);
      const execute = () => execFileAsync("docker", ["exec", ...secretArgs, name, "sh", "-lc", command], {
          timeout: Math.min(Math.max(resource.maxRuntimeSeconds, 1), 3600) * 1000,
          maxBuffer: 2_000_000
        });
      let output: Awaited<ReturnType<typeof execute>>;
      try {
        output = await execute();
      } catch (error) {
        if (!isMissingContainerError(error)) throw error;
        this.readySessionContainers.delete(name);
        await this.provision(session, environment, secretEnvironment);
        output = await execute();
      }
      const { stdout, stderr } = output;
      return { stdout, stderr, exit_code: 0, driver: "docker-session" };
    }
    const workspace = await this.ensureWorkspace(session.id);
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-lc", command], {
      cwd: workspace,
      timeout: Math.min(Math.max(resource.maxRuntimeSeconds, 1), 3600) * 1000,
      maxBuffer: 2_000_000,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: workspace,
        ...Object.fromEntries(environment.variables.map((variable) => [variable.key, variable.value])),
        ...secretEnvironment
      }
    });
    const canonicalWorkspace = await realpath(workspace);
    const normalizePath = (value: string) => value.replaceAll(canonicalWorkspace, "/workspace").replaceAll(workspace, "/workspace");
    return { stdout: normalizePath(stdout), stderr: normalizePath(stderr), exit_code: 0, driver: "local-development" };
  }

  async inspect(sessionId: string): Promise<{ path: string; exists: boolean; bytes: number }> {
    if (this.options.driver === "remote") return this.remote("/v1/inspect", "POST", { sessionId }) as Promise<{ path: string; exists: boolean; bytes: number }>;
    const workspace = await this.ensureWorkspace(sessionId);
    const info = await stat(workspace);
    return { path: "/workspace", exists: info.isDirectory(), bytes: info.size };
  }

  async destroy(sessionId: string): Promise<void> {
    assertSessionId(sessionId);
    if (this.options.driver === "remote") {
      await this.remote("/v1/session", "DELETE", { sessionId });
      return;
    }
    if (this.options.driver === "docker") {
      this.readySessionContainers.delete(this.containerName(sessionId));
      await execFileAsync("docker", ["rm", "-f", this.containerName(sessionId)], { timeout: 30_000, maxBuffer: 100_000 }).catch(() => undefined);
    }
    await rm(resolve(this.options.dataDir, "workspaces", sessionId), { recursive: true, force: true });
  }

  private async remote(path: string, method: string, body: unknown): Promise<unknown> {
    if (!this.options.workerUrl || !this.options.workerToken) throw new Error("Remote Sandbox Worker is not configured");
    const response = await fetch(`${this.options.workerUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.options.workerToken}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(path === "/v1/execute" || path === "/v1/provision" ? 910_000 : 30_000)
    });
    if (!response.ok) throw new Error(`Sandbox Worker returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
    return response.json();
  }
}
