import {
  Box, Check, ChevronLeft, ChevronRight, Clipboard, Code2, KeyRound,
  Package, Plus, Settings2, Shield, Trash2, Variable
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type {
  Credential, Environment, EnvironmentCredential, EnvironmentDependency,
  EnvironmentPackageManager, EnvironmentVariable, Session
} from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, Loading, Modal, PageHeader, Status, Toolbar } from "../components/UI";

const managers: EnvironmentPackageManager[] = ["pip", "apt", "cargo", "gem", "go", "npm"];
const emptyDependency = (): EnvironmentDependency => ({ manager: "pip", name: "" });
const emptyVariable = (): EnvironmentVariable => ({ key: "", value: "" });

function requireCurrentEnvironment(value: unknown): Environment {
  const environment = value as Partial<Environment> | null;
  if (!environment || environment.kind !== "environment"
    || !Array.isArray(environment.dependencies)
    || !Array.isArray(environment.variables)
    || !Array.isArray(environment.credentialIds)
    || !Array.isArray(environment.networkAllowlist)
    || typeof environment.initializationScript !== "string"
    || !["read-only", "read-write", "read-write-no-delete"].includes(environment.filesystemMode ?? "")) {
    throw new Error("Environment 数据版本不匹配，请先执行数据迁移或重置；旧结构不会由前端兼容。");
  }
  return environment as Environment;
}

function requireCurrentEnvironments(values: unknown[]): Environment[] {
  return values.map(requireCurrentEnvironment);
}

export function EnvironmentsPage() {
  const [items, setItems] = useState<Environment[]>([]);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", description: "" });
  const navigate = useNavigate();
  const load = useCallback(() => api.list<Environment>("environments").then((result) => {
    setItems(requireCurrentEnvironments(result.items));
    setError("");
  }).catch((reason: Error) => {
    setItems([]);
    setError(reason.message);
  }), []);
  useEffect(() => { void load(); }, [load]);
  const create = async () => {
    try {
      const environment = await api.create<Environment>("environments", {
        ...form,
        dependencies: [],
        variables: [],
        initializationScript: "",
        credentialIds: []
      });
      setOpen(false);
      navigate(`/environments/${environment.id}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const filtered = items.filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="page">
    <PageHeader title="Environments" description="Session Sandbox 的可复现执行模板：环境变量、依赖层和一次性初始化脚本。" action={<button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />创建 Environment</button>} />
    {error && <ErrorBanner error={error} />}
    <div className="execution-boundary"><Shield size={19} /><div><strong>Environment 只作用于内置执行 Tool</strong><p>bash / glob / grep 进入 Session 命令容器；read / write / edit 由 Worker 在路径受限的持久 /workspace 上执行；MCP 由控制面代理调用。</p></div></div>
    <section className="panel"><Toolbar search={search} onSearch={setSearch} />{filtered.length ? <div className="table-wrap"><table><thead><tr><th>名称 / ID</th><th>环境变量</th><th>依赖包</th><th>初始化脚本</th><th>更新时间</th><th /></tr></thead><tbody>{filtered.map((item) => <tr key={item.id}>
      <td><Link className="resource-link" to={`/environments/${item.id}`}><span className="resource-icon blue"><Box size={16} /></span><span><strong>{item.name}</strong><small>{item.id}</small></span></Link></td>
      <td>{item.variables.length + item.credentialIds.length}</td>
      <td>{item.dependencies.length}</td>
      <td>{item.initializationScript.trim() ? "已配置" : "未配置"}</td>
      <td className="muted">{new Date(item.updatedAt).toLocaleString()}</td>
      <td><Link className="icon-button" to={`/environments/${item.id}`}><ChevronRight size={17} /></Link></td>
    </tr>)}</tbody></table></div> : <EmptyState title="暂无 Environment" description="创建一个执行模板，再由 Session 显式绑定。" />}</section>
    <Modal title="创建 Environment" open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button><button className="button primary" disabled={!form.name.trim()} onClick={() => void create()}>创建并配置</button></>}>
      <label>名称<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="例如：research-python" /></label>
      <label>描述<textarea rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="这个环境服务于什么任务" /></label>
    </Modal>
  </div>;
}

export function EnvironmentDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const [item, setItem] = useState<Environment>();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [credentials, setCredentials] = useState<EnvironmentCredential[]>([]);
  const [tab, setTab] = useState<"base" | "sessions">("base");
  const [variablesOpen, setVariablesOpen] = useState(false);
  const [dependenciesOpen, setDependenciesOpen] = useState(false);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [error, setError] = useState("");
  const [variables, setVariables] = useState<EnvironmentVariable[]>([]);
  const [credentialIds, setCredentialIds] = useState<string[]>([]);
  const [dependencies, setDependencies] = useState<EnvironmentDependency[]>([]);
  const [initializationScript, setInitializationScript] = useState("");
  const [meta, setMeta] = useState({ name: "", description: "" });

  const load = useCallback(() => Promise.all([
    api.get<Environment>("environments", id),
    api.list<Session>("sessions"),
    api.list<Credential>("credentials")
  ]).then(([environment, sessionResult, credentialResult]) => {
    const currentEnvironment = requireCurrentEnvironment(environment);
    const envCredentials = credentialResult.items.filter((credential): credential is EnvironmentCredential => credential.credentialType === "environment");
    setItem(currentEnvironment);
    setSessions(sessionResult.items.filter((session) => session.environmentId === id));
    setCredentials(envCredentials);
    setVariables(currentEnvironment.variables);
    setCredentialIds(currentEnvironment.credentialIds);
    setDependencies(currentEnvironment.dependencies);
    setInitializationScript(currentEnvironment.initializationScript);
    setMeta({ name: currentEnvironment.name, description: currentEnvironment.description });
  }).catch((reason: Error) => setError(reason.message)), [id]);
  useEffect(() => { void load(); }, [load]);

  const patch = async (body: unknown) => {
    try { await api.patch("environments", id, body); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); throw reason; }
  };
  const remove = async () => {
    if (!window.confirm("删除这个 Environment？有关联 Session 时服务端会拒绝。")) return;
    try { await api.remove("environments", id); navigate("/environments"); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const copyId = () => void navigator.clipboard.writeText(id);
  const boundCredentials = useMemo(() => credentials.filter((credential) => credentialIds.includes(credential.id)), [credentials, credentialIds]);

  if (error && !item) return <div className="page"><ErrorBanner error={error} /></div>;
  if (!item) return <Loading />;
  return <div className="page resource-reference-page">
    <div className="reference-title"><Link to="/environments"><ChevronLeft size={18} />Environments 详情页</Link></div>
    <section className="reference-identity">
      <div><h1>{item.name}</h1><div className="reference-meta"><span>ID：<code>{item.id}</code><button className="icon-button compact" onClick={copyId}><Clipboard size={13} /></button></span><span>创建时间：{new Date(item.createdAt).toLocaleString()}</span><span>更新时间：{new Date(item.updatedAt).toLocaleString()}</span><span>描述：{item.description || "暂无描述"}</span></div></div>
      <div className="reference-actions"><button className="button secondary" onClick={() => setMetaOpen(true)}><Settings2 size={14} />基本信息</button><button className="button secondary danger" onClick={() => void remove()}>删除</button></div>
    </section>
    {error && <ErrorBanner error={error} />}
    <div className="reference-tabs"><button className={tab === "base" ? "active" : ""} onClick={() => setTab("base")}>基础配置</button><button className={tab === "sessions" ? "active" : ""} onClick={() => setTab("sessions")}>关联 Session <span>{sessions.length}</span></button></div>

    {tab === "base" ? <div className="environment-config-grid">
      <section className="reference-card"><header><h3><Variable size={17} />环境变量</h3><button className="button secondary" onClick={() => setVariablesOpen(true)}>编辑</button></header>{item.variables.length || boundCredentials.length ? <div className="config-list">
        {item.variables.map((variable) => <div key={variable.key}><code>{variable.key}</code><span>{variable.value || "（空值）"}</span><small>普通变量</small></div>)}
        {boundCredentials.map((credential) => <div key={credential.id}><code>{credential.variableName}</code><span>••••••••</span><small><KeyRound size={12} />Vault · {credential.name}</small></div>)}
      </div> : <EmptyState title="暂无环境变量" description="添加普通变量，或显式绑定 Vault ENV Credential。" />}</section>

      <section className="reference-card"><header><h3><Package size={17} />依赖包</h3><button className="button secondary" onClick={() => setDependenciesOpen(true)}>编辑</button></header>{item.dependencies.length ? <div className="dependency-list">{item.dependencies.map((dependency, index) => <div key={`${dependency.manager}-${dependency.name}-${index}`}><span>{dependency.manager}</span><code>{dependency.name}</code></div>)}</div> : <EmptyState title="暂无依赖包" description="支持 pip、apt、cargo、gem、go 与 npm。" />}</section>

      <section className="reference-card initialization-card"><header><h3><Code2 size={17} />初始化脚本</h3><button className="button secondary" onClick={() => setScriptOpen(true)}>编辑</button></header><pre>{item.initializationScript || "# 在 Session Sandbox 首次创建后执行一次\n# 例如：mkdir -p /workspace/project"}</pre></section>

      <section className="execution-flow-card"><strong>实际执行路径</strong><div><span>模型 Tool Call</span><ChevronRight size={14} /><span>Harness Policy</span><ChevronRight size={14} /><span>Session Sandbox</span><ChevronRight size={14} /><span>/workspace</span></div><p>MCP Tool 走独立的 Control-plane MCP Proxy；不会安装这些依赖，也不会执行初始化脚本。</p></section>
    </div> : <section className="panel associated-sessions">{sessions.length ? <div className="table-wrap"><table><thead><tr><th>Session</th><th>状态</th><th>Agent</th><th>环境快照</th><th /></tr></thead><tbody>{sessions.map((session) => <tr key={session.id}><td><Link className="resource-link" to={`/sessions/${session.id}`}><span><strong>{session.name}</strong><small>{session.id}</small></span></Link></td><td><Status value={session.status} /></td><td><code>{session.agentId}</code></td><td>{new Date(session.environmentSnapshot.updatedAt).toLocaleString()}</td><td><Link className="icon-button" to={`/sessions/${session.id}`}><ChevronRight size={16} /></Link></td></tr>)}</tbody></table></div> : <EmptyState title="暂无关联 Session" description="创建 Session 时选择此 Environment。" />}</section>}

    <Modal title="编辑环境变量" className="modal-large" open={variablesOpen} onClose={() => setVariablesOpen(false)} footer={<><button className="button secondary" onClick={() => setVariablesOpen(false)}>取消</button><button className="button primary" onClick={() => void patch({ variables, credentialIds }).then(() => setVariablesOpen(false))}>保存</button></>}>
      <div className="modal-section-title"><div><strong>普通环境变量</strong><p>非秘密配置会写入 Session Sandbox；最多 20 个。</p></div><button className="text-action" disabled={variables.length >= 20} onClick={() => setVariables([...variables, emptyVariable()])}><Plus size={15} />添加（{variables.length}/20）</button></div>
      <div className="editable-rows">{variables.map((variable, index) => <div key={index}><input aria-label={`变量 Key ${index + 1}`} value={variable.key} onChange={(event) => setVariables(variables.map((item, itemIndex) => itemIndex === index ? { ...item, key: event.target.value } : item))} placeholder="变量 Key" /><input aria-label={`变量 Value ${index + 1}`} value={variable.value} onChange={(event) => setVariables(variables.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item))} placeholder="变量 Value" /><button className="icon-button danger" onClick={() => setVariables(variables.filter((_, itemIndex) => itemIndex !== index))}><Trash2 size={15} /></button></div>)}</div>
      <div className="modal-section-title vault-binding-title"><div><strong>Vault ENV Credential</strong><p>只有显式选中的秘密会在命令执行时临时注入，不返回明文。</p></div></div>
      <div className="credential-check-list">{credentials.length ? credentials.map((credential) => <button type="button" className={credentialIds.includes(credential.id) ? "selected" : ""} key={credential.id} onClick={() => setCredentialIds((current) => current.includes(credential.id) ? current.filter((value) => value !== credential.id) : [...current, credential.id])}><span className="resource-icon amber"><KeyRound size={15} /></span><div><strong>{credential.variableName}</strong><small>{credential.name} · 出网策略声明：{credential.egressPolicy === "restricted" ? credential.allowedDomains.join(", ") || "禁止出网" : "不限制"}</small></div>{credentialIds.includes(credential.id) && <Check size={16} />}</button>) : <p className="muted">Vault 中还没有 ENV Credential。</p>}</div>
    </Modal>

    <Modal title="编辑预装包" className="modal-large" open={dependenciesOpen} onClose={() => setDependenciesOpen(false)} footer={<><button className="button secondary" onClick={() => setDependenciesOpen(false)}>取消</button><button className="button primary" onClick={() => void patch({ dependencies: dependencies.filter((dependency) => dependency.name.trim()) }).then(() => setDependenciesOpen(false))}>保存</button></>}>
      <div className="editable-rows dependency-edit-rows">{dependencies.map((dependency, index) => <div key={index}><select aria-label={`包管理器 ${index + 1}`} value={dependency.manager} onChange={(event) => setDependencies(dependencies.map((item, itemIndex) => itemIndex === index ? { ...item, manager: event.target.value as EnvironmentPackageManager } : item))}>{managers.map((manager) => <option key={manager} value={manager}>{manager}</option>)}</select><input aria-label={`包名 ${index + 1}`} value={dependency.name} onChange={(event) => setDependencies(dependencies.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} placeholder="输入包名" /><button className="icon-button danger" onClick={() => setDependencies(dependencies.filter((_, itemIndex) => itemIndex !== index))}><Trash2 size={15} /></button></div>)}</div>
      <button className="text-action" disabled={dependencies.length >= 50} onClick={() => setDependencies([...dependencies, emptyDependency()])}><Plus size={15} />添加依赖包</button>
      <div className="security-note"><Package size={18} /><div><strong>依赖会构建为不可变 Environment 镜像层</strong><p>已有 Session 固定创建时的环境修订；更新后只影响新 Session。</p></div></div>
    </Modal>

    <Modal title="编辑初始化脚本" className="modal-large" open={scriptOpen} onClose={() => setScriptOpen(false)} footer={<><button className="button secondary" onClick={() => setScriptOpen(false)}>取消</button><button className="button primary" onClick={() => void patch({ initializationScript }).then(() => setScriptOpen(false))}>保存</button></>}>
      <label>Shell 脚本 <span>每个 Session Sandbox 创建后执行一次；建议只写入 /workspace。</span><textarea className="code-textarea init-script-editor" rows={16} value={initializationScript} onChange={(event) => setInitializationScript(event.target.value)} placeholder={"#!/bin/sh\nmkdir -p /workspace/project"} /></label>
    </Modal>

    <Modal title="编辑基本信息" open={metaOpen} onClose={() => setMetaOpen(false)} footer={<><button className="button secondary" onClick={() => setMetaOpen(false)}>取消</button><button className="button primary" disabled={!meta.name.trim()} onClick={() => void patch(meta).then(() => setMetaOpen(false))}>保存</button></>}>
      <label>名称<input value={meta.name} onChange={(event) => setMeta({ ...meta, name: event.target.value })} /></label>
      <label>描述<textarea rows={3} value={meta.description} onChange={(event) => setMeta({ ...meta, description: event.target.value })} /></label>
    </Modal>
  </div>;
}
