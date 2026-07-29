import {
  AlertCircle, CheckCircle2, ChevronLeft, ChevronRight, KeyRound,
  LockKeyhole, Plus, ServerCog, Shield, Trash2, Variable
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { Agent, Credential, CredentialMcpServer, Vault } from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, Loading, Modal, PageHeader, Toolbar } from "../components/UI";

type CredentialType = Credential["credentialType"];
type CredentialForm = {
  name: string;
  description: string;
  credentialType: CredentialType;
  mcpServerId: string;
  customServerId: string;
  customServerName: string;
  customServerUrl: string;
  secret: string;
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  scopes: string;
  variableName: string;
  egressPolicy: "restricted" | "unrestricted";
  allowedDomains: string;
};

const emptyCredentialForm = (): CredentialForm => ({
  name: "",
  description: "",
  credentialType: "mcp-oauth",
  mcpServerId: "",
  customServerId: "",
  customServerName: "",
  customServerUrl: "",
  secret: "",
  clientId: "",
  clientSecret: "",
  tokenUrl: "",
  scopes: "",
  variableName: "",
  egressPolicy: "restricted",
  allowedDomains: ""
});

const credentialLabels: Record<CredentialType, { title: string; description: string }> = {
  "mcp-oauth": { title: "MCP OAuth", description: "适用于支持 OAuth 的 MCP Server，支持自动续期" },
  "mcp-static": { title: "MCP 静态凭证", description: "适用于 API Key、静态 Bearer Token 场景" },
  environment: { title: "ENV", description: "显式授予 Sandbox 内 CLI、OpenAPI 调用" }
};

export function VaultsPage() {
  const [items, setItems] = useState<Vault[]>([]);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const navigate = useNavigate();
  const load = useCallback(() => Promise.all([api.list<Vault>("vaults"), api.list<Credential>("credentials")])
    .then(([vaults, credentialResult]) => { setItems(vaults.items); setCredentials(credentialResult.items); })
    .catch((reason: Error) => setError(reason.message)), []);
  useEffect(() => { void load(); }, [load]);
  const create = async () => {
    try {
      const vault = await api.create<Vault>("vaults", { name, description });
      setOpen(false);
      navigate(`/vaults/${vault.id}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const filtered = items.filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="page">
    <PageHeader title="Credentials Vault" description="租户级加密凭证目录；保存后明文不可回读，使用方只保存 Credential 引用。" action={<button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />创建 Vault</button>} />
    {error && <ErrorBanner error={error} />}
    <div className="vault-banner"><Shield size={22} /><div><strong>AES-256-GCM · one-way display · explicit binding</strong><p>MCP Credential 只在控制面代理解密；ENV Credential 必须被 Environment 显式绑定，且会进入 Sandbox 进程。</p></div><CheckCircle2 size={18} /></div>
    <section className="panel"><Toolbar search={search} onSearch={setSearch} />{filtered.length ? <div className="card-grid">{filtered.map((item) => <Link className="vault-card" to={`/vaults/${item.id}`} key={item.id}><div className="vault-card-head"><span className="resource-icon amber"><KeyRound size={17} /></span><ChevronRight size={16} /></div><h3>{item.name}</h3><p>{item.description || "集中托管凭证"}</p><small>{item.id}</small><div className="vault-card-foot"><span><ServerCog size={14} />{credentials.filter((value) => value.vaultId === item.id).length} Credentials</span><span>{new Date(item.updatedAt).toLocaleDateString()}</span></div></Link>)}</div> : <EmptyState title="暂无 Vault" description="创建 Vault 后再添加 MCP 或 ENV Credential。" />}</section>
    <Modal title="创建 Vault" open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button><button className="button primary" onClick={() => void create()} disabled={!name.trim()}>创建 Vault</button></>}>
      <label>名称<input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：production-credentials" /></label>
      <label>描述<textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
    </Modal>
  </div>;
}

export function VaultDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const [vault, setVault] = useState<Vault>();
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [mcpServers, setMcpServers] = useState<CredentialMcpServer[]>([]);
  const [open, setOpen] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validated, setValidated] = useState(false);
  const [validationReceipt, setValidationReceipt] = useState("");
  const [customServer, setCustomServer] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState<CredentialForm>(emptyCredentialForm);

  const load = useCallback(() => Promise.all([
    api.get<Vault>("vaults", id),
    api.list<Credential>("credentials"),
    api.list<Agent>("agents")
  ]).then(([nextVault, credentialResult, agentResult]) => {
    setVault(nextVault);
    setCredentials(credentialResult.items.filter((item) => item.vaultId === id));
    const unique = new Map<string, CredentialMcpServer>();
    for (const binding of agentResult.items.flatMap((agent) => agent.mcpServers ?? [])) unique.set(binding.id, { id: binding.id, name: binding.name, url: binding.url });
    for (const credential of credentialResult.items) if (credential.credentialType !== "environment") unique.set(credential.mcpServer.id, credential.mcpServer);
    setMcpServers([...unique.values()]);
  }).catch((reason: Error) => setError(reason.message)), [id]);
  useEffect(() => { void load(); }, [load]);

  const selectedServer = useMemo<CredentialMcpServer | undefined>(() => customServer
    ? form.customServerId && form.customServerName && form.customServerUrl ? { id: form.customServerId, name: form.customServerName, url: form.customServerUrl } : undefined
    : mcpServers.find((server) => server.id === form.mcpServerId), [customServer, form, mcpServers]);
  const reset = (credentialType: CredentialType = "mcp-oauth") => {
    setForm({ ...emptyCredentialForm(), credentialType });
    setValidated(false);
    setValidationReceipt("");
    setCustomServer(false);
    setError("");
  };
  const chooseType = (credentialType: CredentialType) => { setForm({ ...form, credentialType }); setValidated(false); };
  const mcpPayload = () => ({
    credentialType: form.credentialType,
    vaultId: id,
    name: form.name,
    description: form.description,
    mcpServer: selectedServer,
    secret: form.secret,
    ...(form.credentialType === "mcp-oauth" ? {
      clientId: form.clientId || undefined,
      clientSecret: form.clientSecret || undefined,
      tokenUrl: form.tokenUrl || undefined,
      scopes: form.scopes.split(/\s+/).filter(Boolean)
    } : {})
  });
  const validate = async () => {
    setValidating(true); setError("");
    try {
      if (!selectedServer) throw new Error("请选择或填写 MCP Server");
      const result = await api.validateCredential(mcpPayload());
      setValidated(result.valid && Boolean(result.validationReceipt));
      setValidationReceipt(result.validationReceipt ?? "");
      if (!result.valid) setError(`MCP Server 校验失败（HTTP ${result.status ?? "unknown"}）`);
    } catch (reason) { setValidated(false); setValidationReceipt(""); setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setValidating(false); }
  };
  const create = async () => {
    try {
      if (form.credentialType === "environment") {
        await api.create("credentials", {
          credentialType: "environment",
          vaultId: id,
          name: form.name,
          description: form.description,
          variableName: form.variableName,
          secret: form.secret,
          egressPolicy: form.egressPolicy,
          allowedDomains: form.allowedDomains.split(/[\n,]/).map((value) => value.trim()).filter(Boolean)
        });
      } else {
        if (!selectedServer || !validated) throw new Error("请先校验 MCP Credential");
        await api.create("credentials", { ...mcpPayload(), validationReceipt });
      }
      setOpen(false); reset(); await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const removeCredential = async (credentialId: string) => {
    try { await api.remove("credentials", credentialId); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const removeVault = async () => {
    if (!window.confirm("删除这个 Vault？仍包含或被引用的 Credential 会阻止删除。")) return;
    try { await api.remove("vaults", id); navigate("/vaults"); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };

  if (error && !vault) return <div className="page"><ErrorBanner error={error} /></div>;
  if (!vault) return <Loading />;
  const hasMcpSecret = form.credentialType === "mcp-oauth"
    ? Boolean(form.secret || (form.clientId && form.clientSecret && form.tokenUrl))
    : Boolean(form.secret);
  const canCreate = Boolean(form.name.trim() && (form.credentialType === "environment"
    ? form.variableName.trim() && form.secret
    : selectedServer && validated && hasMcpSecret));
  return <div className="page resource-reference-page">
    <div className="reference-title"><Link to="/vaults"><ChevronLeft size={18} />Vault 详情页</Link></div>
    <section className="reference-identity"><div><h1>{vault.name}</h1><div className="reference-meta"><span>ID：<code>{vault.id}</code></span><span>创建时间：{new Date(vault.createdAt).toLocaleString()}</span><span>更新时间：{new Date(vault.updatedAt).toLocaleString()}</span><span>描述：{vault.description || "暂无描述"}</span></div></div><div className="reference-actions"><button className="button secondary danger" onClick={() => void removeVault()}>删除</button><button className="button primary" onClick={() => { reset(); setOpen(true); }}><Plus size={15} />添加 Credential</button></div></section>
    {error && <ErrorBanner error={error} />}
    <section className="panel resource-detail-table">{credentials.length ? <div className="table-wrap"><table><thead><tr><th>名称 / ID</th><th>Credential 类型</th><th>绑定目标</th><th>声明的出网范围</th><th>校验</th><th>更新时间</th><th /></tr></thead><tbody>{credentials.map((credential) => <tr key={credential.id}><td><span className="resource-link"><span className="resource-icon amber">{credential.credentialType === "environment" ? <Variable size={15} /> : <KeyRound size={15} />}</span><span><strong>{credential.name}</strong><small>{credential.id}</small></span></span></td><td>{credentialLabels[credential.credentialType].title}</td><td>{credential.credentialType === "environment" ? <code>{credential.variableName}</code> : <><strong>{credential.mcpServer.name}</strong><small className="block-id">{credential.mcpServer.url}</small></>}</td><td>{credential.credentialType === "environment" ? credential.egressPolicy === "restricted" ? credential.allowedDomains.join(" · ") || "禁止出网" : "不限制" : "Control-plane proxy"}</td><td><span className={`credential-status ${credential.validationStatus}`}>{credential.validationStatus}</span></td><td>{new Date(credential.updatedAt).toLocaleString()}</td><td><button className="icon-button danger" onClick={() => void removeCredential(credential.id)}><Trash2 size={15} /></button></td></tr>)}</tbody></table></div> : <EmptyState title="暂无 Credential" description="添加 MCP OAuth、MCP 静态凭证或 Sandbox ENV。" />}</section>

    <Modal title="创建 Credential" className="credential-modal" open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button>{form.credentialType !== "environment" && <button className="button secondary" disabled={!form.name || !selectedServer || !hasMcpSecret || validating} onClick={() => void validate()}>{validating ? "校验中…" : validated ? "已校验" : "校验"}</button>}<button className="button primary" disabled={!canCreate} onClick={() => void create()}>创建</button></>}>
      <div className="credential-warning"><AlertCircle size={18} /><span>提交前请使用“校验”确认 Token / Client 凭据可用；保存后明文不可再次查看，修改时需要重新填写。</span></div>
      <label>名称<input value={form.name} onChange={(event) => { setForm({ ...form, name: event.target.value }); setValidated(false); }} placeholder="如 lark-prod-vault，仅本组织可见，建议 kebab-case" /></label>
      <div className="credential-type-field"><span>Credential 类型</span><div className="credential-type-cards">{(Object.keys(credentialLabels) as CredentialType[]).map((type) => <button type="button" className={form.credentialType === type ? "selected" : ""} key={type} onClick={() => chooseType(type)}><strong>{credentialLabels[type].title}</strong><p>{credentialLabels[type].description}</p></button>)}</div></div>

      {form.credentialType !== "environment" ? <>
        <label>MCP Server<select value={customServer ? "__custom" : form.mcpServerId} onChange={(event) => { const value = event.target.value; setCustomServer(value === "__custom"); setForm({ ...form, mcpServerId: value === "__custom" ? "" : value }); setValidated(false); }}><option value="">请选择</option>{mcpServers.map((server) => <option key={server.id} value={server.id}>{server.name} · {server.url}</option>)}<option value="__custom">＋ 添加自定义 MCP Server</option></select></label>
        {customServer && <div className="custom-server-grid"><label>Server ID<input value={form.customServerId} onChange={(event) => { setForm({ ...form, customServerId: event.target.value }); setValidated(false); }} placeholder="github-mcp" /></label><label>Server 名称<input value={form.customServerName} onChange={(event) => { setForm({ ...form, customServerName: event.target.value }); setValidated(false); }} placeholder="GitHub MCP" /></label><label className="wide">Streamable HTTP URL<input value={form.customServerUrl} onChange={(event) => { setForm({ ...form, customServerUrl: event.target.value }); setValidated(false); }} placeholder="https://example.com/mcp" /></label></div>}
        <label>{form.credentialType === "mcp-static" ? "密钥值" : "Access token（非必填）"}<input type="password" value={form.secret} onChange={(event) => { setForm({ ...form, secret: event.target.value }); setValidated(false); }} placeholder="输入后仅用于校验和加密保存" /></label>
        {form.credentialType === "mcp-oauth" && <div className="oauth-panel"><strong>OAuth Client credentials（非必填）</strong><div className="form-grid two"><label>Client ID<input value={form.clientId} onChange={(event) => { setForm({ ...form, clientId: event.target.value }); setValidated(false); }} /></label><label>Client Secret<input type="password" value={form.clientSecret} onChange={(event) => { setForm({ ...form, clientSecret: event.target.value }); setValidated(false); }} /></label></div><label>Token URL<input value={form.tokenUrl} onChange={(event) => { setForm({ ...form, tokenUrl: event.target.value }); setValidated(false); }} placeholder="https://auth.example.com/oauth/token" /></label><label>Scopes <span>空格分隔</span><input value={form.scopes} onChange={(event) => { setForm({ ...form, scopes: event.target.value }); setValidated(false); }} /></label></div>}
      </> : <>
        <div className="form-grid two"><label>变量名<input value={form.variableName} onChange={(event) => setForm({ ...form, variableName: event.target.value.toUpperCase() })} placeholder="API_TOKEN" /></label><label>Value 值<input type="password" value={form.secret} onChange={(event) => setForm({ ...form, secret: event.target.value })} placeholder="保存后不可回读" /></label></div>
        <div className="egress-field"><span>出网范围</span><label><input type="radio" checked={form.egressPolicy === "restricted"} onChange={() => setForm({ ...form, egressPolicy: "restricted" })} />受限</label><label><input type="radio" checked={form.egressPolicy === "unrestricted"} onChange={() => setForm({ ...form, egressPolicy: "unrestricted" })} />不受限</label></div>
        {form.egressPolicy === "restricted" && <label>允许的域名 <span>每行或逗号分隔；例如 api.example.com、*.example.com</span><textarea rows={5} value={form.allowedDomains} onChange={(event) => setForm({ ...form, allowedDomains: event.target.value })} /></label>}
        <div className="security-note"><LockKeyhole size={18} /><div><strong>ENV Credential 是显式 Sandbox 能力</strong><p>模型上下文和 UI 看不到明文，但 Sandbox 内代码可以使用它；域名范围目前是策略声明，CLI 出口网关接入前不能视为强制隔离。</p></div></div>
      </>}
    </Modal>
  </div>;
}
