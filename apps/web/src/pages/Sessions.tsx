import {
  Activity, Bot, Box, Braces, Check, ChevronRight, Clock3, Code2, CornerDownLeft,
  KeyRound, MessageSquareText, Pause, Plus, Radio, Search, Send, Square,
  TerminalSquare, Trash2, Zap
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { Agent, ApiKey, Environment, MemoryStore, Session, SessionEvent, SessionEventType } from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, Loading, Modal, PageHeader, Status, Toolbar } from "../components/UI";

const MarkdownMessage = lazy(() => import("../components/MarkdownMessage"));

export function SessionsPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [memories, setMemories] = useState<MemoryStore[]>([]);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(searchParams.get("create") === "1");
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", agentId: searchParams.get("agentId") ?? "", environmentId: "", memoryStoreIds: [] as string[] });
  const load = useCallback(() => Promise.all([
    api.list<Session>("sessions"), api.list<Agent>("agents"), api.list<Environment>("environments"), api.list<MemoryStore>("memory-stores")
  ]).then(([sessionResult, agentResult, environmentResult, memoryResult]) => {
    setSessions(sessionResult.items); setAgents(agentResult.items); setEnvironments(environmentResult.items); setMemories(memoryResult.items);
    setForm((current) => ({ ...current, agentId: current.agentId || agentResult.items[0]?.id || "", environmentId: current.environmentId || environmentResult.items[0]?.id || "" }));
  }).catch((reason: Error) => setError(reason.message)), []);
  useEffect(() => { void load(); }, [load]);
  const filtered = sessions.filter((session) => `${session.name} ${session.id}`.toLowerCase().includes(search.toLowerCase()));
  const nameOf = (items: Array<{ id: string; name: string }>, id: string) => items.find((item) => item.id === id)?.name ?? id;

  const create = async () => {
    try {
      const session = await api.create<Session>("sessions", {
        name: form.name || `${nameOf(agents, form.agentId)} · ${new Date().toLocaleString()}`,
        description: "Created from the Snowmountain control plane",
        agentId: form.agentId, environmentId: form.environmentId, memoryStoreIds: form.memoryStoreIds
      });
      setOpen(false); navigate(`/sessions/${session.id}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const remove = async (id: string) => { try { await api.remove("sessions", id); await load(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } };

  return <div className="page">
    <PageHeader title="Sessions" description="Session 只绑定 Agent；对话、工具调用、模型 Tokens 与调试事件完整记录，可随时回放。" action={<button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />创建 Session</button>} />
    {error && <ErrorBanner error={error} />}
    <section className="panel"><Toolbar search={search} onSearch={setSearch}><span className="quiet-chip"><Radio size={14} />SSE 实时事件</span></Toolbar>
      {filtered.length ? <div className="table-wrap"><table><thead><tr><th>Session 名称 / ID</th><th>状态</th><th>Agent</th><th>Environment</th><th>Tokens</th><th>更新时间</th><th /></tr></thead><tbody>{filtered.map((session) => <tr key={session.id}>
        <td><Link className="resource-link" to={`/sessions/${session.id}`}><span className="resource-icon blue"><MessageSquareText size={16} /></span><span><strong>{session.name}</strong><small>{session.id}</small></span></Link></td>
        <td><Status value={session.status} /></td><td>{nameOf(agents, session.agentId)}</td><td>{nameOf(environments, session.environmentId)}</td><td><span className="token-pair">{session.inputTokens}<i>/</i>{session.outputTokens}</span></td><td className="muted">{new Date(session.updatedAt).toLocaleString()}</td><td><div className="row-actions"><Link className="icon-button" to={`/sessions/${session.id}`}><ChevronRight size={17} /></Link><button className="icon-button danger" aria-label={`删除 ${session.name}`} onClick={() => void remove(session.id)}><Trash2 size={15} /></button></div></td>
      </tr>)}</tbody></table></div> : <EmptyState title="还没有 Session" description="选择 Agent 与 Environment，创建一个可回放的运行实例。" />}
    </section>
    <Modal title="创建 Session" open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button><button className="button primary" onClick={() => void create()} disabled={!form.agentId || !form.environmentId}>创建</button></>}>
      <label>名称<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="不填则自动生成" /></label>
      <label>Agent <span>必填；Session 自动跟随 Agent 当前版本</span><select value={form.agentId} onChange={(event) => setForm({ ...form, agentId: event.target.value })}>{agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name} · 当前 V{agent.activeVersion ?? agent.version}</option>)}</select></label>
      <label>Environment <span>必填</span><select value={form.environmentId} onChange={(event) => setForm({ ...form, environmentId: event.target.value })}>{environments.map((environment) => <option value={environment.id} key={environment.id}>{environment.name}</option>)}</select></label>
      <fieldset className="memory-selector"><legend>Memory Stores <span>可多选</span></legend>{memories.map((memory) => <label key={memory.id}><input type="checkbox" checked={form.memoryStoreIds.includes(memory.id)} onChange={(event) => setForm({ ...form, memoryStoreIds: event.target.checked ? [...form.memoryStoreIds, memory.id] : form.memoryStoreIds.filter((id) => id !== memory.id) })} />{memory.name}<small>{memory.files.length} Markdown files</small></label>)}</fieldset>
      <div className="security-note"><Box size={18} /><div><strong>计算资源由平台托管</strong><p>Session 只选择 Agent、Environment 和 Memory；CPU、内存、超时与网络边界由 Sandbox Policy/API 默认值实施。</p></div></div>
    </Modal>
  </div>;
}

function payloadContent(event: SessionEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.content === "string") return payload.content;
  if (typeof payload.message === "string") return payload.message;
  if (event.type === "model_request_end") return `${payload.inputTokens ?? 0} input → ${payload.outputTokens ?? 0} output · ${payload.cacheReadTokens ?? 0} cache read · ${payload.cacheWriteTokens ?? 0} cache write`;
  return JSON.stringify(payload, null, 2);
}

function eventSummary(event: SessionEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (event.type === "user" || event.type === "assistant" || event.type === "thinking" || event.type === "error") return payloadContent(event);
  if (event.type === "tool_use" || event.type === "mcp_use") {
    const call = payload.call as { name?: string; input?: Record<string, unknown> } | undefined;
    return `${call?.name ?? "tool"}${call?.input ? ` · ${JSON.stringify(call.input)}` : ""}`;
  }
  if (event.type === "tool_result" || event.type === "mcp_result") {
    const result = payload.result as { ok?: boolean; error?: { message?: string } } | undefined;
    return result?.ok === false
      ? `${String(payload.name ?? payload.bindingId ?? "tool")} 失败 · ${String(result.error?.message ?? "未知错误")}`
      : `${String(payload.name ?? payload.bindingId ?? "tool")} 已返回结果`;
  }
  if (event.type === "model_request_start") return `${String(payload.model ?? "模型")} 开始推理`;
  if (event.type === "model_request_end") return `${String(payload.model ?? "模型")} · ${payload.inputTokens ?? 0} in / ${payload.outputTokens ?? 0} out · ${Number(payload.durationMs ?? 0).toLocaleString()} ms`;
  if (event.type === "compaction") return `${String(payload.runtime ?? "Runtime")} 已压缩上下文${payload.automatic ? " · 自动" : ""}`;
  if (event.type === "policy") return `${String(payload.effect ?? "policy")} · ${String(payload.reason ?? "")}`;
  if (event.type === "status") return String(payload.status ?? payload.threadStatus ?? "状态变化");
  if (event.type === "approval_request") return "历史审批请求";
  if (event.type === "approval_result") return `历史审批结果 · ${payload.allowed ? "允许" : "拒绝"}`;
  if (event.type === "subagent_use" || event.type === "subagent_result") return `子 Agent · ${String(payload.agentId ?? "")}`;
  return payloadContent(event);
}

function eventDetailMarkdown(event: SessionEvent, mode: "preview" | "debug"): string {
  if (mode === "debug") return `\`\`\`json\n${JSON.stringify(event.payload, null, 2)}\n\`\`\``;
  const payload = event.payload as Record<string, unknown>;
  if (["user", "assistant", "thinking", "error"].includes(event.type)) return payloadContent(event);
  if (event.type === "tool_use" || event.type === "mcp_use") {
    const call = payload.call as { name?: string; input?: Record<string, unknown> } | undefined;
    return `### ${call?.name ?? "Tool call"}\n\n\`\`\`json\n${JSON.stringify(call?.input ?? {}, null, 2)}\n\`\`\``;
  }
  if (event.type === "tool_result" || event.type === "mcp_result" || event.type === "subagent_result") {
    return `### Result\n\n\`\`\`json\n${JSON.stringify(payload.result ?? payload, null, 2)}\n\`\`\``;
  }
  if (event.type === "model_request_start" || event.type === "model_request_end") {
    return `### ${event.type === "model_request_start" ? "Model request" : "Model response"}\n\n- Model: \`${String(payload.model ?? "unknown")}\`\n- Reasoning effort: \`${String(payload.reasoningEffort ?? "model default")}\`\n- Tool choice: \`${String(payload.toolChoice ?? "-")}\`\n- Input / Output: ${Number(payload.inputTokens ?? 0).toLocaleString()} / ${Number(payload.outputTokens ?? 0).toLocaleString()}\n- Reasoning tokens: ${Number(payload.reasoningTokens ?? 0).toLocaleString()}\n- Duration: ${Number(payload.durationMs ?? 0).toLocaleString()} ms`;
  }
  if (event.type === "status") return `### Session status\n\n\`${String(payload.status ?? payload.threadStatus ?? "unknown")}\``;
  if (event.type === "policy") return `### Runtime policy\n\n**${String(payload.rule ?? payload.effect ?? "policy")}**\n\n${String(payload.reason ?? "")}`;
  if (event.type === "compaction") return `### Context compact\n\n${String(payload.summary ?? "Context was compacted.")}`;
  return `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

const eventIcons: Record<SessionEventType, typeof Activity> = {
  user: MessageSquareText, assistant: Bot, thinking: Activity, tool_use: TerminalSquare,
  tool_result: Braces, policy: Zap, status: Radio, error: Pause,
  model_request_start: Activity, model_request_end: Code2,
  approval_request: Pause, approval_result: Check,
  mcp_use: TerminalSquare, mcp_result: Braces,
  subagent_use: Bot, subagent_result: Bot, compaction: Braces
};

const previewLabels: Partial<Record<SessionEventType, string>> = {
  user: "User", assistant: "Agent", thinking: "Agent · Thinking", tool_use: "Tool Use",
  tool_result: "Tool Result", compaction: "Context Compact", status: "Session", error: "Error", approval_request: "Approval Required", approval_result: "Approval Result"
};

function EventItem({ event, selected, mode, onSelect }: { event: SessionEvent; selected: boolean; mode: "preview" | "debug"; onSelect(): void }) {
  const Icon = eventIcons[event.type];
  const label = mode === "debug" ? event.type : previewLabels[event.type] ?? event.type.replaceAll("_", " ");
  return <button className={`event-item type-${event.type} ${selected ? "selected" : ""}`} onClick={onSelect}>
    <span className="event-kind"><i><Icon size={13} /></i><strong>{label}</strong></span>
    <span className="event-content">{eventSummary(event)}</span>
    <time>{new Date(event.createdAt).toLocaleTimeString()}</time>
  </button>;
}

export function SessionDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const [session, setSession] = useState<Session>();
  const [agent, setAgent] = useState<Agent>();
  const [environment, setEnvironment] = useState<Environment>();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [selected, setSelected] = useState<SessionEvent>();
  const [message, setMessage] = useState("");
  const [mode, setMode] = useState<"preview" | "debug">("preview");
  const [tab, setTab] = useState<"timeline" | "tokens">("timeline");
  const [eventType, setEventType] = useState<"all" | SessionEventType>("all");
  const [eventSearch, setEventSearch] = useState("");
  const [apiOpen, setApiOpen] = useState(false);
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [error, setError] = useState("");
  const eventScrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const refreshResource = useCallback(async () => {
    try {
      const current = await api.get<Session>("sessions", id);
      setSession(current);
      setAgent((previous) => previous?.id === current.agentId ? previous : undefined);
      setEnvironment((previous) => previous?.id === current.environmentId ? previous : undefined);
      const [agentMeta, currentEnvironment] = await Promise.all([
        api.get<Agent>("agents", current.agentId), api.get<Environment>("environments", current.environmentId)
      ]);
      const activeVersion = agentMeta.activeVersion ?? agentMeta.version;
      const activeAgent = activeVersion === agentMeta.version ? agentMeta : await api.agentVersion(agentMeta.id, activeVersion) as Agent;
      setAgent({ ...activeAgent, activeVersion }); setEnvironment(currentEnvironment);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }, [id]);

  useEffect(() => {
    let closed = false;
    const refreshEvents = () => api.events(id).then((result) => {
      if (!closed) setEvents((current) => {
        const byId = new Map([...current, ...result.items].map((event) => [event.id, event]));
        return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
      });
    }).catch((reason: Error) => setError((current) => current || reason.message));
    void Promise.all([refreshResource(), refreshEvents()]);
    const timer = window.setInterval(() => { void refreshResource(); void refreshEvents(); }, 1500);
    const source = new EventSource(api.eventStreamUrl(id));
    const eventTypes = Object.keys(eventIcons) as SessionEventType[];
    const receive = (nativeEvent: Event) => {
      const data = (nativeEvent as MessageEvent<unknown>).data;
      if (typeof data !== "string" || !data.trim()) return;
      let event: SessionEvent;
      try { event = JSON.parse(data) as SessionEvent; }
      catch { return; }
      setEvents((current) => current.some((value) => value.id === event.id) ? current : [...current, event].sort((a, b) => a.sequence - b.sequence));
      if (event.type === "status" || event.type === "approval_request" || event.type === "approval_result") void refreshResource();
    };
    eventTypes.forEach((type) => source.addEventListener(type, receive));
    source.onerror = () => setError((current) => current || "实时事件连接暂时中断，正在自动重连");
    return () => { closed = true; window.clearInterval(timer); eventTypes.forEach((type) => source.removeEventListener(type, receive)); source.close(); };
  }, [id, refreshResource]);

  useEffect(() => {
    const container = eventScrollRef.current;
    if (container && stickToBottom.current) container.scrollTop = container.scrollHeight;
  }, [events, tab]);

  useEffect(() => {
    if (!selected && events.length) setSelected(events.at(-1));
  }, [events, selected]);

  const send = async () => {
    if (!message.trim() || ["queued", "running", "waiting_approval"].includes(session?.status ?? "")) return;
    const content = message; setMessage(""); setError("");
    try { await api.interact(id, content); await refreshResource(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const stop = async () => { try { await api.stop(id); await refreshResource(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } };
  const remove = async () => { try { await api.remove("sessions", id); navigate("/sessions"); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } };
  const openApi = async () => { setApiOpen(true); try { setApiKeys((await api.list<ApiKey>("api-keys")).items); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } };

  const visibleEvents = useMemo(() => {
    const source = mode === "debug" ? events : events.filter((event) => !["model_request_start", "model_request_end", "policy"].includes(event.type));
    const query = eventSearch.trim().toLowerCase();
    return source.filter((event) => {
      if (eventType !== "all" && event.type !== eventType) return false;
      return !query || `${event.type} ${eventSummary(event)} ${JSON.stringify(event.payload)}`.toLowerCase().includes(query);
    });
  }, [eventSearch, eventType, events, mode]);
  const tokenEvents = useMemo(() => events.filter((event) => event.type === "model_request_end"), [events]);
  const tokenTotals = useMemo(() => tokenEvents.reduce((totals, event) => {
    const payload = event.payload as Record<string, unknown>;
    totals.input += Number(payload.inputTokens ?? 0); totals.output += Number(payload.outputTokens ?? 0);
    totals.cacheRead += Number(payload.cacheReadTokens ?? 0); totals.cacheWrite += Number(payload.cacheWriteTokens ?? 0);
    return totals;
  }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), [tokenEvents]);
  const busy = ["queued", "running", "waiting_approval"].includes(session?.status ?? "");
  if (error && !session) return <div className="page"><ErrorBanner error={error} /></div>;
  if (!session || !agent || !environment) return <Loading />;

  const publicApiBase = `${window.location.origin}${String(import.meta.env.VITE_API_URL ?? "").replace(/\/$/, "")}`;
  const eventEndpoint = `${publicApiBase}/api/v1/sessions/${session.id}/events`;
  const curl = `curl ${eventEndpoint} \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer $SNOWMOUNTAIN_API_KEY" \\\n  -d '{
    "events": [{
      "id": "evt-your-product-001",
      "type": "user.message",
      "content": [{ "type": "text", "text": "分析贵州茅台并给出证据" }]
    }],
    "response_mode": "async"
  }'`;
  const acceptedOutput = `{
  "object": "session.event.accepted",
  "session_id": "${session.id}",
  "job_id": "job-...",
  "status": "queued",
  "event_cursor": ${events.at(-1)?.sequence ?? 0}
}`;
  const stream = `curl -N "${eventEndpoint}/stream?after=${events.at(-1)?.sequence ?? 0}" \\\n  -H "Authorization: Bearer $SNOWMOUNTAIN_API_KEY"`;

  return <div className="session-page">
    <header className="session-header"><div className="session-title"><Link to="/sessions">Sessions</Link><ChevronRight size={14} /><div><h1>{session.name}</h1><span>{session.id}</span></div><Status value={session.status} /></div><div className="session-stats"><div><Clock3 size={15} /><span>更新时间<strong>{new Date(session.updatedAt).toLocaleTimeString()}</strong></span></div><div><Bot size={15} /><span>Agent<strong>{agent.name} · 当前 V{agent.activeVersion ?? agent.version}</strong></span></div><div><Box size={15} /><span>Environment<strong>{environment.name}</strong></span></div><div><Code2 size={15} /><span>输入 / 输出<strong>{tokenTotals.input} / {tokenTotals.output}</strong></span></div><button className="button secondary" onClick={() => void openApi()}><KeyRound size={14} />API 接入</button>{busy && <button className="button secondary danger" onClick={() => void stop()}><Square size={13} />停止</button>}<button className="icon-button danger" aria-label="删除 Session" onClick={() => void remove()}><Trash2 size={15} /></button></div></header>
    {error && <ErrorBanner error={error} />}
    <div className="session-workbench">
      <section className="event-pane"><div className="event-toolbar"><div className="mode-toggle"><button className={mode === "preview" ? "active" : ""} onClick={() => setMode("preview")}>预览模式</button><button className={mode === "debug" ? "active" : ""} onClick={() => setMode("debug")}>调试模式</button></div><select className="event-filter" aria-label="事件类型" value={eventType} onChange={(event) => setEventType(event.target.value as "all" | SessionEventType)}><option value="all">All events</option>{Object.keys(eventIcons).map((type) => <option key={type} value={type}>{type}</option>)}</select><label className="event-search"><Search size={14} /><input value={eventSearch} onChange={(event) => setEventSearch(event.target.value)} placeholder="搜索事件" /></label><div className="event-tabs"><button className={tab === "timeline" ? "active" : ""} onClick={() => setTab("timeline")}>时间线</button><button className={tab === "tokens" ? "active" : ""} onClick={() => setTab("tokens")}>Tokens</button></div><span className="event-count">{visibleEvents.length} events</span></div>
        <div className="event-scroll" ref={eventScrollRef} onScroll={(event) => { const element = event.currentTarget; stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; }}>{tab === "timeline" ? visibleEvents.length ? <div className="compact-timeline">{visibleEvents.map((event) => <EventItem key={event.id} event={event} mode={mode} selected={selected?.id === event.id} onSelect={() => setSelected(event)} />)}</div> : <EmptyState title="没有匹配事件" description="调整事件类型或搜索条件。" /> : <TokenView events={tokenEvents} />}</div>
        <div className="task-composer"><textarea aria-label="给 Agent 分配一个任务" value={message} disabled={busy} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void send(); }} placeholder={session.status === "running" ? "Agent 正在运行…" : "给 Agent 分配一个任务"} /><button className="composer-command" aria-label="斜杠命令">/</button><button className="send-button" onClick={() => void send()} disabled={!message.trim() || busy}>{busy ? <Activity size={18} className="pulse-icon" /> : <Send size={18} />}</button><small><CornerDownLeft size={12} />⌘ Enter</small></div>
      </section>
      <aside className="inspector"><div className="inspector-title"><strong>{selected ? mode === "debug" ? selected.type : previewLabels[selected.type] ?? selected.type.replaceAll("_", " ") : "事件详情"}</strong><span>{selected ? `#${selected.sequence}` : "未选择"}</span></div>{selected ? <><dl><div><dt>开始时间</dt><dd>{new Date(selected.createdAt).toLocaleTimeString()}</dd></div><div><dt>Event ID</dt><dd>{selected.id}</dd></div><div><dt>Sequence</dt><dd>#{selected.sequence}</dd></div><div><dt>Type</dt><dd>{selected.type}</dd></div></dl><div className="event-detail-content"><h3>Content</h3><div className="inspector-markdown"><Suspense fallback={<Loading />}><MarkdownMessage content={eventDetailMarkdown(selected, mode)} /></Suspense></div></div></> : <div className="inspector-empty"><Activity size={24} /><strong>选择一个事件</strong><p>右侧会按 Markdown 渲染完整事件内容。</p></div>}</aside>
    </div>
    <Modal title="快捷 API 接入" open={apiOpen} onClose={() => setApiOpen(false)} className="api-access-modal" footer={<button className="button primary" onClick={() => setApiOpen(false)}>我已完成调用</button>}>
      <div className="api-steps">
        <section><span>STEP 1</span><h3>获取 API Key</h3><p>API Key 只给产品服务端使用，不应放进浏览器或客户端。{apiKeys.length ? ` 当前租户已有 ${apiKeys.length} 个 Key。` : " 当前尚无 Key，请先到平台管理创建。"}</p>{apiKeys.map((key) => <div className="api-key-row" key={key.id}><KeyRound size={15} /><strong>{key.name}</strong><code>{key.keyPrefix}…</code></div>)}</section>
        <section><span>STEP 2</span><h3>向 Session 发送 User Event</h3><p>产品的一次用户输入对应一个 <code>user.message</code>。默认异步受理；改为 <code>response_mode: sync</code> 可在同一 HTTP 响应中拿到本轮事件。</p><div className="api-code-head"><strong>请求</strong><button className="button secondary" onClick={() => void navigator.clipboard.writeText(curl)}>复制</button></div><pre>{curl}</pre><div className="api-code-head"><strong>异步受理输出</strong></div><pre>{acceptedOutput}</pre></section>
        <section><span>STEP 3</span><h3>消费 Agent 输出事件</h3><p>产品后端通过 SSE 持续接收 <code>assistant.message</code>、<code>tool.call</code>、<code>tool.result</code> 和 <code>session.status</code>；断线后用最后的 sequence 作为 <code>after</code> 恢复。</p><div className="api-code-head"><strong>SSE 示例</strong><button className="button secondary" onClick={() => void navigator.clipboard.writeText(stream)}>复制</button></div><pre>{stream}</pre></section>
      </div>
    </Modal>
  </div>;
}

function TokenView({ events }: { events: SessionEvent[] }) {
  const requests = events.map((event) => {
    const payload = event.payload as Record<string, unknown>;
    return {
      event,
      model: String(payload.model ?? "unknown"),
      input: Number(payload.inputTokens ?? 0), output: Number(payload.outputTokens ?? 0),
      cacheRead: Number(payload.cacheReadTokens ?? 0), cacheWrite: Number(payload.cacheWriteTokens ?? 0),
      duration: Number(payload.durationMs ?? 0)
    };
  });
  const groups = [...requests.reduce((map, request) => {
    const current = map.get(request.model) ?? { model: request.model, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, duration: 0 };
    current.requests += 1; current.input += request.input; current.output += request.output;
    current.cacheRead += request.cacheRead; current.cacheWrite += request.cacheWrite; current.duration += request.duration;
    map.set(request.model, current);
    return map;
  }, new Map<string, { model: string; requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; duration: number }>()).values()];
  const totals = groups.reduce((value, group) => ({ input: value.input + group.input, output: value.output + group.output, cacheRead: value.cacheRead + group.cacheRead, cacheWrite: value.cacheWrite + group.cacheWrite }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  return <div className="token-view wide"><div className="token-summary"><div><span>Input</span><strong>{totals.input.toLocaleString()}</strong></div><div><span>Output</span><strong>{totals.output.toLocaleString()}</strong></div><div><span>Cache read</span><strong>{totals.cacheRead.toLocaleString()}</strong></div><div><span>Cache write</span><strong>{totals.cacheWrite.toLocaleString()}</strong></div></div><h3>按模型聚合</h3>{groups.length ? <><table><thead><tr><th>模型</th><th>请求数</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>总耗时</th></tr></thead><tbody>{groups.map((group) => <tr key={group.model}><td><strong>{group.model}</strong></td><td>{group.requests}</td><td>{group.input.toLocaleString()}</td><td>{group.output.toLocaleString()}</td><td>{group.cacheRead.toLocaleString()}</td><td>{group.cacheWrite.toLocaleString()}</td><td>{(group.duration / 1000).toFixed(1)}s</td></tr>)}</tbody></table><details className="token-request-details"><summary>查看 {requests.length} 次模型请求明细</summary><div className="table-wrap"><table><thead><tr><th>#</th><th>模型</th><th>Input</th><th>Output</th><th>耗时</th></tr></thead><tbody>{requests.map((request) => <tr key={request.event.id}><td>#{request.event.sequence}</td><td>{request.model}</td><td>{request.input.toLocaleString()}</td><td>{request.output.toLocaleString()}</td><td>{request.duration.toLocaleString()} ms</td></tr>)}</tbody></table></div></details></> : <EmptyState title="暂无模型请求" description="运行任务后，Tokens 会先按模型汇总；单次请求明细可按需展开。" />}</div>;
}
