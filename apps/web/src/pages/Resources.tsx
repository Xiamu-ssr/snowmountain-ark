import { Brain, ChevronDown, ChevronRight, FileText, Folder, FolderTree, Plus, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { MemoryFile, MemoryStore, Session } from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, Loading, Modal, PageHeader, Toolbar } from "../components/UI";

export function MemoryPage() {
  const [items, setItems] = useState<MemoryStore[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", description: "" });
  const load = useCallback(() => Promise.all([api.list<MemoryStore>("memory-stores"), api.list<Session>("sessions")])
    .then(([result, sessionResult]) => { setItems(result.items); setSessions(sessionResult.items); })
    .catch((reason: Error) => setError(reason.message)), []);
  useEffect(() => { void load(); }, [load]);
  const create = async () => {
    try { await api.create("memory-stores", form); setOpen(false); setForm({ name: "", description: "" }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const filtered = items.filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="page">
    <PageHeader title="Memory Stores" description="每个 Store 是一棵 Markdown 路径树；Session 只读绑定，人类/API 显式写入。" action={<button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />创建 Memory Store</button>} />
    {error && <ErrorBanner error={error} />}
    <div className="security-note memory-policy-note"><FolderTree size={18} /><div><strong>抽象：虚拟 Markdown 文件夹</strong><p>路径负责组织与按需定位，内容存放长期知识；Session compact 不会覆盖这棵树。</p></div></div>
    <section className="panel"><Toolbar search={search} onSearch={setSearch} />{filtered.length ? <div className="table-wrap"><table><thead><tr><th>名称 / ID</th><th>描述</th><th>关联 Session</th><th>文件</th><th>存储用量</th><th /></tr></thead><tbody>{filtered.map((item) => <tr key={item.id}><td><Link className="resource-link" to={`/memory/${item.id}`}><span className="resource-icon green"><Brain size={16} /></span><span><strong>{item.name}</strong><small>{item.id}</small></span></Link></td><td>{item.description || <span className="muted">暂无描述</span>}</td><td>{sessions.filter((session) => session.memoryStoreIds.includes(item.id)).length}</td><td>{item.files.length}</td><td>{item.files.reduce((sum, file) => sum + new Blob([file.content]).size, 0)} B</td><td><Link className="icon-button" to={`/memory/${item.id}`}><ChevronRight size={17} /></Link></td></tr>)}</tbody></table></div> : <EmptyState title="暂无 Memory Store" description="创建一棵路径树，存放跨 Session 稳定知识。" />}</section>
    <Modal title="创建 Memory Store" open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button><button className="button primary" onClick={() => void create()} disabled={!form.name.trim()}>创建</button></>}>
      <label>名称<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
      <label>描述<textarea rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="这棵记忆树存放什么，以及何时应该查询" /></label>
    </Modal>
  </div>;
}

interface TreeNode {
  name: string;
  path: string;
  file?: MemoryFile;
  children: TreeNode[];
}

function memoryTree(files: MemoryFile[]): TreeNode[] {
  const root: TreeNode = { name: "/", path: "/", children: [] };
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    const segments = file.path.replace(/^\//, "").split("/");
    let parent = root;
    segments.forEach((name, index) => {
      const path = `/${segments.slice(0, index + 1).join("/")}`;
      let node = parent.children.find((child) => child.name === name);
      if (!node) { node = { name, path, children: [] }; parent.children.push(node); }
      if (index === segments.length - 1) node.file = file;
      parent = node;
    });
  }
  return root.children;
}

function MemoryTree({ nodes, selectedId, onSelect, depth = 0 }: { nodes: TreeNode[]; selectedId: string | undefined; onSelect(file: MemoryFile): void; depth?: number }) {
  return <>{nodes.map((node) => node.file
    ? <button key={node.path} className={`memory-tree-file ${selectedId === node.file.id ? "active" : ""}`} style={{ paddingLeft: 16 + depth * 16 }} onClick={() => onSelect(node.file!)}><FileText size={14} /><span>{node.name}</span></button>
    : <div className="memory-tree-folder" key={node.path}><div style={{ paddingLeft: 12 + depth * 16 }}><ChevronDown size={13} /><Folder size={14} /><strong>{node.name}</strong></div><MemoryTree nodes={node.children} selectedId={selectedId} onSelect={onSelect} depth={depth + 1} /></div>)}</>;
}

export function MemoryDetailPage() {
  const { id = "" } = useParams();
  const [store, setStore] = useState<MemoryStore>();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<MemoryFile>();
  const [sourceMode, setSourceMode] = useState<"online" | "import">("online");
  const [error, setError] = useState("");
  const [form, setForm] = useState({ path: "", content: "" });
  const load = useCallback(() => Promise.all([api.get<MemoryStore>("memory-stores", id), api.list<Session>("sessions")])
    .then(([nextStore, result]) => {
      setStore(nextStore);
      setSessions(result.items.filter((session) => session.memoryStoreIds.includes(id)));
      setSelectedId((current) => nextStore.files.some((file) => file.id === current) ? current : nextStore.files[0]?.id);
    }).catch((reason: Error) => setError(reason.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  const showCreate = () => { setEditing(undefined); setSourceMode("online"); setForm({ path: "", content: "" }); setOpen(true); };
  const showEdit = (file: MemoryFile) => { setEditing(file); setSourceMode("online"); setForm({ path: file.path.replace(/^\//, "").replace(/\.md$/, ""), content: file.content }); setOpen(true); };
  const save = async () => {
    try {
      const body = { path: form.path, content: form.content };
      const saved = editing
        ? await api.updateMemoryFile<MemoryStore>(id, editing.id, body).then((nextStore) => nextStore.files.find((file) => file.id === editing.id) ?? editing)
        : await api.addMemoryFile<MemoryFile>(id, body);
      setOpen(false); await load(); setSelectedId(saved.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const remove = async (fileId: string) => {
    try { await api.removeMemoryFile(id, fileId); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    const relative = file.name.replace(/\.md$/i, "");
    setForm({ path: relative, content: await file.text() });
  };
  const bytes = useMemo(() => store?.files.reduce((sum, file) => sum + new Blob([file.content]).size, 0) ?? 0, [store]);
  const selected = store?.files.find((file) => file.id === selectedId);
  const tree = useMemo(() => memoryTree(store?.files ?? []), [store]);
  if (error && !store) return <div className="page"><ErrorBanner error={error} /></div>;
  if (!store) return <Loading />;
  return <div className="page">
    <div className="detail-hero"><Link className="back-link" to="/memory">Memory</Link><ChevronRight size={15} /><span>{store.name}</span><div className="detail-actions"><button className="button primary" onClick={showCreate}><Plus size={15} />创建 Memory</button></div></div>
    {error && <ErrorBanner error={error} />}
    <section className="identity-card"><span className="resource-icon large green"><Brain size={24} /></span><div><h1>{store.name}</h1><p>{store.description || "暂无描述"}</p><small>{store.id} · {store.files.length} Markdown files · {bytes} B · {sessions.length} Sessions</small></div></section>
    <section className="memory-workspace panel">
      <aside><header><FolderTree size={15} /><strong>路径树</strong><span>{store.files.length}</span></header>{tree.length ? <MemoryTree nodes={tree} selectedId={selectedId} onSelect={(file) => setSelectedId(file.id)} /> : <p>暂无文件</p>}</aside>
      <article>{selected ? <><header><div><FileText size={16} /><span><strong>{selected.path}</strong><small>更新于 {new Date(selected.updatedAt).toLocaleString()}</small></span></div><div><button className="button secondary" onClick={() => showEdit(selected)}>编辑</button><button className="icon-button danger" onClick={() => void remove(selected.id)}><Trash2 size={14} /></button></div></header><pre>{selected.content}</pre></> : <EmptyState title="路径树为空" description="创建第一个 Markdown Memory；路径会自然形成文件夹层级。" />}</article>
    </section>
    <Modal title={editing ? "编辑 Memory" : "创建 Memory"} open={open} onClose={() => setOpen(false)} footer={<><button className="button secondary" onClick={() => setOpen(false)}>取消</button><button className="button primary" disabled={!form.path.trim() || !form.content.trim()} onClick={() => void save()}>{editing ? "保存" : "创建"}</button></>}>
      {!editing && <div className="memory-source-mode"><span>内容来源</span><label><input type="radio" checked={sourceMode === "online"} onChange={() => setSourceMode("online")} />在线编辑</label><label><input type="radio" checked={sourceMode === "import"} onChange={() => setSourceMode("import")} />导入文件</label></div>}
      {sourceMode === "import" && !editing && <label className="memory-upload"><Upload size={18} /><span>选择 Markdown 文件</span><input type="file" accept=".md,text/markdown,text/plain" onChange={(event) => void importFile(event.target.files?.[0])} /></label>}
      <label>路径<div className="memory-path-input"><span>/</span><input value={form.path} onChange={(event) => setForm({ ...form, path: event.target.value })} placeholder="preferences/formatting" /><span>.md</span></div><small>输入文件夹路径 + 文件名；前缀 / 与后缀 .md 自动补全。</small></label>
      <label>内容<textarea rows={12} value={form.content} onChange={(event) => setForm({ ...form, content: event.target.value })} placeholder="请输入 Memory 内容" /></label>
    </Modal>
  </div>;
}
