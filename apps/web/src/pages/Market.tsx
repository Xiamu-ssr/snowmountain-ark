import {
  AlertTriangle, BadgeCheck, Boxes, Download, ExternalLink, Eye, PackageCheck,
  Puzzle, RotateCcw, Search, ShieldCheck, SlidersHorizontal, Sparkles, Star,
  Store, Terminal
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MarketEntry, MarketSource } from "@snowmountain/contracts";
import { api } from "../api";
import { EmptyState, ErrorBanner, PageHeader } from "../components/UI";

const typeIcon = { mcp: Boxes, skill: Sparkles, plugin: Puzzle, cli: Terminal };
const typeLabel = { mcp: "MCP", skill: "Skill", plugin: "Plugin", cli: "CLI" };
const verificationLabel: Record<string, string> = {
  "snowmountain-reviewed": "雪山审查",
  "publisher-listed": "发布方收录",
  "namespace-verified": "官方命名空间",
  "registry-listed": "Registry 收录"
};
const accessLabel: Record<string, string> = {
  free: "公开",
  unknown: "未声明",
  "account-and-api-key": "账号 / API Key",
  "provider-dependent": "取决于服务商"
};

type FilterKey = "badges" | "access" | "verification" | "runtime" | "tags";
type FilterState = Record<FilterKey, string[]>;
interface FilterOption { value: string; label: string; count: number }

const emptyFilters = (): FilterState => ({ badges: [], access: [], verification: [], runtime: [], tags: [] });

function formatCount(value = 0): string {
  return new Intl.NumberFormat("zh-CN", { notation: value >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(value);
}

function runtimeMode(item: MarketEntry): "Remote" | "Local" {
  if (item.type !== "mcp") return "Local";
  return /http|remote/i.test(item.runtime) ? "Remote" : "Local";
}

function popularity(item: MarketEntry): number {
  return (item.popularity?.downloads ?? 0) + (item.popularity?.installs ?? 0) * 4 + (item.popularity?.stars ?? 0) * 12;
}

const provenanceTags = new Set(["clawhub", "wind", "mcp", "agent-skill", "streamable-http", "sse", "npm", "pypi", "oci"]);

function semanticTags(item: MarketEntry): string[] {
  const registry = item.registry?.toLowerCase();
  return item.tags.filter((tag) => {
    const normalized = tag.toLowerCase();
    return !(item.badges ?? []).includes(tag) && normalized !== registry && !provenanceTags.has(normalized);
  });
}

function counted(values: string[], labels: Record<string, string> = {}): FilterOption[] {
  const counts = new Map<string, number>();
  values.filter(Boolean).forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "zh-CN"))
    .map(([value, count]) => ({ value, count, label: labels[value] ?? value }));
}

export function MarketPage() {
  const [items, setItems] = useState<MarketEntry[]>([]);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [offline, setOffline] = useState(false);
  const [source, setSource] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [search, setSearch] = useState("");
  const [type, setType] = useState<MarketEntry["type"]>("skill");
  const [category, setCategory] = useState("all");
  const [filters, setFilters] = useState<FilterState>(emptyFilters);
  const [sort, setSort] = useState<"popular" | "name">("popular");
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

  const typedItems = useMemo(() => items.filter((item) => item.type === type), [items, type]);
  const categories = useMemo(() => counted(typedItems.map((item) => item.category ?? "未分类")), [typedItems]);
  const filterGroups = useMemo(() => ({
    badges: counted(typedItems.flatMap((item) => item.badges ?? [])),
    access: counted(typedItems.map((item) => item.access ?? "unknown"), accessLabel),
    verification: counted(typedItems.map((item) => item.verification ?? "registry-listed"), verificationLabel),
    runtime: counted(typedItems.map(runtimeMode)),
    tags: counted(typedItems.flatMap(semanticTags)).slice(0, 18)
  }), [typedItems]);
  const activeFilterCount = Object.values(filters).reduce((total, values) => total + values.length, 0);

  const filtered = useMemo(() => typedItems.filter((item) => {
    const haystack = `${item.title} ${item.description} ${item.category ?? ""} ${item.provider ?? ""} ${semanticTags(item).join(" ")}`.toLowerCase();
    const values: Record<FilterKey, string[]> = {
      badges: item.badges ?? [],
      access: [item.access ?? "unknown"],
      verification: [item.verification ?? "registry-listed"],
      runtime: [runtimeMode(item)],
      tags: semanticTags(item)
    };
    return (category === "all" || (item.category ?? "未分类") === category)
      && haystack.includes(search.trim().toLowerCase())
      && (Object.keys(filters) as FilterKey[]).every((key) => filters[key].length === 0 || filters[key].some((value) => values[key].includes(value)));
  }).sort((left, right) => sort === "name" ? left.title.localeCompare(right.title, "zh-CN") : popularity(right) - popularity(left)), [typedItems, search, category, filters, sort]);

  useEffect(() => { setVisible(60); setCategory("all"); setFilters(emptyFilters()); }, [type]);
  useEffect(() => setVisible(60), [search, category, filters, sort]);

  const toggleFilter = (key: FilterKey, value: string) => setFilters((current) => ({
    ...current,
    [key]: current[key].includes(value) ? current[key].filter((item) => item !== value) : [...current[key], value]
  }));

  const filterSection = (key: FilterKey, title: string, options: FilterOption[]) => options.length > 0 && <section className="market-filter-section">
    <h3>{title}</h3>
    <div>{options.map((option) => <button key={option.value} className={filters[key].includes(option.value) ? "active" : ""} onClick={() => toggleFilter(key, option.value)}>
      <span>{option.label}</span><small>{option.count}</small>
    </button>)}</div>
  </section>;

  return <div className="page market-page">
    <PageHeader title="雪山 Market" description="管理员能力目录：MCP、Skill、Plugin、CLI 分开浏览；分类、标签和来源各自独立。" action={<a className="button secondary" href={source || "#"} target="_blank" rel="noreferrer"><ExternalLink size={15} />打开独立 Market</a>} />
    {error && <ErrorBanner error={error} />}
    {offline && <div className="offline-banner"><Store size={18} /><div><strong>Market 实例暂不可达</strong><p>Ark 无法读取 {endpoint || "配置的 catalog endpoint"}；这代表集成故障，不代表 Market 尚未创建。</p></div></div>}

    <nav className="market-type-tabs" aria-label="资产类型">{(["mcp", "skill", "plugin", "cli"] as const).map((item) => <button key={item} className={type === item ? "active" : ""} onClick={() => setType(item)}><span>{typeLabel[item]}</span><strong>{formatCount(items.filter((entry) => entry.type === item).length)}</strong></button>)}</nav>

    <section className="market-discovery-bar">
      <label><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={`搜索你感兴趣的 ${typeLabel[type]}`} /></label>
      <div className="market-category-strip">
        <button className={category === "all" ? "active" : ""} onClick={() => setCategory("all")}><span>全部</span><small>{typedItems.length}</small></button>
        {categories.map((item) => <button key={item.value} className={category === item.value ? "active" : ""} onClick={() => setCategory(item.value)}><span>{item.label}</span><small>{item.count}</small></button>)}
      </div>
      <label className="market-sort"><span>排序</span><select aria-label="排序" value={sort} onChange={(event) => setSort(event.target.value as "popular" | "name")}><option value="popular">按热度</option><option value="name">按名称</option></select></label>
    </section>

    <div className="market-catalog-layout">
      <aside className="market-filter-panel">
        <header><span><SlidersHorizontal size={15} />筛选</span>{activeFilterCount > 0 && <button onClick={() => setFilters(emptyFilters())}><RotateCcw size={13} />清除 {activeFilterCount}</button>}</header>
        {filterSection("badges", "平台标签", filterGroups.badges)}
        {filterSection("access", "开放等级", filterGroups.access)}
        {filterSection("verification", "验证层级", filterGroups.verification)}
        {filterSection("runtime", "运行模式", filterGroups.runtime)}
        {filterSection("tags", "热门标签", filterGroups.tags)}
      </aside>

      <section className="market-results">
        <p className="market-result-count">{typeLabel[type]} · {category === "all" ? "全部分类" : category} · 找到 {filtered.length} 条</p>
        {filtered.length ? <>
          <div className="market-grid">{filtered.slice(0, visible).map((item) => { const Icon = typeIcon[item.type]; return <article className="market-card" key={item.id}>
            <header>
              <span className={`resource-icon ${item.type === "skill" ? "aqua" : item.type === "mcp" ? "blue" : item.type === "plugin" ? "violet" : "green"}`}><Icon size={18} /></span>
              <h3><a href={item.downloadUrl} target="_blank" rel="noreferrer">{item.title}</a></h3>
              <div className="market-badges">{item.badges?.slice(0, 2).map((badge) => <span key={badge}><BadgeCheck size={11} />{badge}</span>)}</div>
            </header>
            <div className="market-card-meta"><span>{item.category ?? "未分类"}</span><i /> <span>{item.provider ?? "unknown"}</span><i /> <span>{accessLabel[item.access ?? "unknown"] ?? item.access}</span><i /> <span>{runtimeMode(item)}</span></div>
            <p>{item.description}</p>
            <div className="tag-row">{semanticTags(item).slice(0, 4).map((tag) => <span key={tag}>{tag}</span>)}</div>
            <div className="permission-list"><ShieldCheck size={14} /><span>{verificationLabel[item.verification ?? ""] ?? item.verification ?? "未验证"}</span>{(item.risk?.length ?? 0) > 0 && <small><AlertTriangle size={12} />{item.risk?.length} 项风险</small>}</div>
            <footer>
              <span><Eye size={14} />{formatCount(item.popularity?.downloads ?? item.popularity?.installs ?? 0)}</span>
              <span><Star size={14} />{formatCount(item.popularity?.stars ?? 0)}</span>
              <span className="market-source"><PackageCheck size={14} />{item.registry ?? item.runtime}</span>
              <a href={item.downloadUrl} target="_blank" rel="noreferrer"><Download size={14} />详情</a>
            </footer>
          </article>; })}</div>
          {visible < filtered.length && <button className="button secondary market-more" onClick={() => setVisible((value) => value + 60)}>继续显示 · 尚有 {filtered.length - visible} 条</button>}
        </> : <EmptyState title={`暂无匹配的 ${typeLabel[type]}`} description={offline ? "Market 恢复连接后会显示 Git catalog。" : "调整搜索词、类内分类或标签筛选。"} />}
      </section>
    </div>

    <section className="market-provenance"><header><div><Store size={16} /><strong>来源渠道 · 仅作溯源</strong></div><small>来源不参与一级类型、二级分类或安全判断</small></header>{sources.map((item) => <div key={item.id}><span>{item.name}</span><strong>{item.itemCount}</strong><small>{item.note}</small></div>)}</section>
  </div>;
}
