import type { Agent, Environment, PolicyDecision, SessionResourceConfig, ToolCall, ToolName } from "@snowmountain/contracts";

const destructiveShell = [
  /\brm\s+-rf\s+(\/|~|\$HOME)\b/i,
  /\bgit\s+push\b.*\s--force(?:-with-lease)?\b/i,
  /\b(?:curl|wget)\b.*\|\s*(?:sh|bash)\b/i,
  /\b(?:shutdown|reboot|mkfs|dd\s+if=)\b/i,
  /\b(?:crontab|launchctl|systemctl\s+enable)\b/i
];

export function decidePolicy(
  call: ToolCall,
  agent: Agent,
  environment: Environment,
  networkMode: SessionResourceConfig["networkMode"] = "full"
): PolicyDecision {
  const mode = agent.toolPolicies[call.name as ToolName] ?? "deny";
  if (mode === "deny") return { effect: "deny", reason: `${call.name} is disabled for this agent`, rule: "tool.disabled" };
  if (mode === "approval") return { effect: "approval", reason: `${call.name} requires explicit approval`, rule: "tool.approval" };

  if (environment.filesystemMode === "read-only" && ["write", "edit"].includes(call.name)) {
    return { effect: "deny", reason: "Environment filesystem is read-only", rule: "filesystem.read-only" };
  }

  if (call.name === "bash") {
    const command = String(call.input.command ?? "");
    if (destructiveShell.some((pattern) => pattern.test(command))) {
      return { effect: "deny", reason: "Command crosses the destructive-action boundary", rule: "shell.destructive" };
    }
  }

  if (call.name === "web_search" && networkMode === "deny") {
    return { effect: "deny", reason: "Session network mode denies outbound access", rule: "network.disabled" };
  }

  if (call.name === "web_fetch") {
    const rawUrl = String(call.input.url ?? "");
    try {
      const url = new URL(rawUrl);
      if (networkMode === "deny") {
        return { effect: "deny", reason: "Session network mode denies outbound access", rule: "network.disabled" };
      }
      const allowed = environment.networkAllowlist.length === 0 || environment.networkAllowlist.some((entry) => {
        const pattern = entry.trim().toLowerCase();
        const hostname = url.hostname.toLowerCase();
        return pattern === "*" || pattern === hostname || (pattern.startsWith("*.") && hostname.endsWith(pattern.slice(1)));
      });
      if (!allowed) {
        return { effect: "deny", reason: `${url.hostname} is outside the environment capability grant`, rule: "network.egress" };
      }
    } catch {
      return { effect: "deny", reason: "Invalid network target", rule: "network.invalid-url" };
    }
  }

  return { effect: "allow", reason: mode === "workspace" ? "Allowed inside the session workspace" : "Allowed by agent policy", rule: `tool.${mode}` };
}
