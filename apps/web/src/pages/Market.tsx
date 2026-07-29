import { AlertTriangle, BadgeCheck, Boxes, Download, ExternalLink, PackageCheck, Puzzle, Search, ShieldCheck, Sparkles, Store, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MarketEntry, MarketSource } from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, PageHeader } from "../components/UI";

const typeIcon = { mcp: Boxes, skill: Sparkles, plugin: Puzzle, cli: Terminal };
const typeLabel = { mcp: "MCP", skill: "Skill", plugin: "Plugin", cli: "CLI" };

export function MarketPage() {
  const [items, setItems] = useState<MarketEntry[]>([]);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [offline, setOffline] = useState(false);
  const [source, setSource] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [search, setSearch] = useState("");
  const [type, setType] = useState<MarketEntry["type"]>("skill");
  const [category, setCategory] = useState("all");
  const [visible, setVisible] = useState(60);
  const [error, setError] = useState("");

  useEffect(() => {
    api.market().then((result) => {
      setItems(result.items);
      setSources(result.sources ?? []);
      setOffline(Boolean(result.offline));
      setSource(result.source ?? "");
      setEndpoint(result.endpoint ?? "");
    }).catch((reason: Error) => setError(reason.message));
  }, []);

  const categories = useMemo(() => [...new Set(items.filter((item) => item.type === type).map((item) => item.category ?? "未分类"))].sort(), [items, type]);
  const filtered = useMemo(() => items.filter((item) => {
    const haystack = `${item.title} ${item.description} ${item.category ?? ""} ${item.provider ?? ""} ${item.registry ?? ""} ${item.tags.join(" ")}`.toLowerCase();
    return item.type === type
      && (category === "all" || (item.category ?? "未分类") === category)
      && haystack.includes(search.toLowerCase());
  }), [items, search, type, category]);

  useEffect(() => { setVisible(60); setCategory("all"); }, [type]);
  useEffect(() => setVisible(60), [search, category]);

  return <div className="page">
    <PageHeader title="雪山 Market" description={`管理员资产目录：${items.length} 条 MCP、Skill、Plugin 与 CLI 元数据。`} action={<a className="button secondary" href={source || "#"} target="_blank" rel="noreferrer"><ExternalLink size={15} />打开独立 Market</a>} />
    {error && <ErrorBanner error={error} />}
    {offline && <div className="offline-banner"><Store size={18} /><div><strong>Market 实例暂不可达</strong><p>Ark 无法读取 {endpoint || "配置的 catalog endpoint"}；这代表集成故障，不代表 Market 尚未创建。</p></div></div>}
    <div className="market-type-tabs">{(["mcp", "skill", "plugin", "cli"] as const).map((item) => <button key={item} className={type === item ? "active" : ""} onClick={() => setType(item)}><span>{typeLabel[item]}</span><strong>{items.filter((entry) => entry.type === item).length}</strong></button>)}</div>
    <section className="market-toolbar">
      <label><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索能力、分类、标签、发布方" /></label>
      <select aria-label={`${typeLabel[type]} 二级分类`} value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部 {typeLabel[type]} 二级分类</option>{categories.map((item) => <option key={item} value={item}>{item}</option>)}</select>
    </section>
    {filtered.length ? <>
      <p className="market-result-count">显示 {Math.min(visible, filtered.length)} / {filtered.length} 条 {typeLabel[type]}；分类在当前一级类型内生效。</p>
      <div className="market-grid">{filtered.slice(0, visible).map((item) => { const Icon = typeIcon[item.type]; return <article className="market-card" key={item.id}>
        <header><span className={`resource-icon ${item.type === "skill" ? "aqua" : item.type === "mcp" ? "blue" : item.type === "plugin" ? "violet" : "green"}`}><Icon size={17} /></span><span className="market-type">{typeLabel[item.type]}</span><span className="version-pill">{item.version}</span></header>
        <small className="market-origin">{item.category ?? "未分类"} · {item.provider ?? item.registry ?? "unknown"}</small>
        <h3>{item.title}</h3><p>{item.description}</p>
        {(item.badges?.length ?? 0) > 0 && <div className="market-badges">{item.badges?.map((badge) => <span key={badge}><BadgeCheck size={12} />{badge}</span>)}</div>}
        <div className="tag-row">{item.tags.filter((tag) => !item.badges?.includes(tag)).slice(0, 4).map((tag) => <span key={tag}>{tag}</span>)}</div>
        <div className="permission-list"><ShieldCheck size={15} /><span>{item.verification ?? "unreviewed"}</span>{(item.risk?.length ?? 0) > 0 && <small><AlertTriangle size={12} />{item.risk?.length} risks</small>}</div>
        <footer><span><PackageCheck size={14} />{item.runtime}</span><a href={item.downloadUrl} target="_blank" rel="noreferrer"><Download size={15} />详情</a></footer>
      </article>; })}</div>
      {visible < filtered.length && <button className="button secondary market-more" onClick={() => setVisible((value) => value + 60)}>继续显示 · 尚有 {filtered.length - visible} 条</button>}
    </> : <EmptyState title={`暂无匹配的 ${typeLabel[type]}`} description={offline ? "Market 恢复连接后会显示 Git catalog。" : "调整搜索词或二级分类。"} />}
    <section className="market-provenance"><header><div><Store size={16} /><strong>来源渠道 · 仅作溯源</strong></div><small>数量和渠道不参与一级类型或二级分类</small></header>{sources.map((item) => <div key={item.id}><span>{item.name}</span><strong>{item.itemCount}</strong><small>{item.note}</small></div>)}</section>
  </div>;
}
