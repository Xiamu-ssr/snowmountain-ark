import type { Agent, RuntimeProfile, Session } from "@snowmountain/contracts";
import { Store } from "./db.js";

export interface AgentRuntime {
  run(sessionId: string, content: string): Promise<void>;
  stop(sessionId: string): boolean;
}

export interface RuntimeAdapterManifest {
  engine: RuntimeProfile["engine"];
  version: string;
  capabilities: readonly string[];
  ownership: {
    session: "ark";
    events: "ark";
    workspace: "ark";
    secrets: "ark-proxy";
  };
}

export interface RuntimeAdapter extends AgentRuntime {
  readonly manifest: RuntimeAdapterManifest;
}

export class RuntimeRouter implements AgentRuntime {
  private readonly active = new Map<string, RuntimeProfile["engine"]>();

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<RuntimeProfile["engine"], RuntimeAdapter>
  ) {}

  async run(sessionId: string, content: string): Promise<void> {
    const profile = this.resolveProfile(sessionId);
    const engine = profile.engine;
    const adapter = this.adapters[engine];
    const missing = profile.capabilities.filter((capability) => !adapter.manifest.capabilities.includes(capability));
    if (missing.length) throw new Error(`Runtime Adapter ${engine}@${adapter.manifest.version} is missing declared capabilities: ${missing.join(", ")}`);
    this.active.set(sessionId, engine);
    try {
      await adapter.run(sessionId, content);
    } finally {
      this.active.delete(sessionId);
    }
  }

  stop(sessionId: string): boolean {
    const session = this.store.get<Session>(sessionId);
    const engine = this.active.get(sessionId) ?? session?.runtimeBinding?.engine;
    if (engine) return this.adapters[engine].stop(sessionId);
    try {
      return this.adapters[this.resolveEngine(sessionId)].stop(sessionId);
    } catch {
      return false;
    }
  }

  private resolveEngine(sessionId: string): RuntimeProfile["engine"] {
    return this.resolveProfile(sessionId).engine;
  }

  private resolveProfile(sessionId: string): RuntimeProfile {
    const session = this.store.get<Session>(sessionId);
    if (!session) throw new Error("Session not found");
    const current = this.store.get<Agent>(session.agentId);
    const version = current?.activeVersion ?? current?.version ?? 1;
    const agent = this.store.getAgentVersion(session.agentId, version) ?? current;
    if (!agent) throw new Error("Session Agent not found");
    const profile = this.store.get<RuntimeProfile>(agent.baseAgent, "system");
    if (!profile?.enabled) throw new Error(`Runtime Profile is unavailable: ${agent.baseAgent}`);
    return profile;
  }
}
