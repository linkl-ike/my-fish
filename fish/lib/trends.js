/**
 * trends.js —— 热梗库：定时抓 B站热搜 / 微博热搜 / 抖音热榜，用 LLM 提炼成「最近网上在聊什么」。
 *
 * 目的：让鱼知道外面的世界最近在聊什么梗 / 热点，聊天时能自然接上（「你看到那个 xx 了吗」）。
 *
 * 设计：
 *  - 默认每 refreshHours（6 小时）刷新一次；失败保留上一份，至少隔 30 分钟再试；
 *  - 三个源并发抓、各自超时 8s，单个失败不影响其它；全失败就不更新（旧数据继续用）；
 *  - 只存 5~7 条「梗 / 话题 + 一句人话解释」（explain ≤48 字）；
 *  - 上下文注入走 buildContextBlock（chat 与主动消息都会带）；主动开口由 idle reason 触发提示。
 */
import { getKv, setKv } from './db.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SOURCES = [
  {
    key: 'bili', label: 'B站',
    url: 'https://api.bilibili.com/x/web-interface/search/square?limit=20',
    headers: { Referer: 'https://www.bilibili.com/' },
    pick: (j) => (j?.data?.trending?.list ?? []).map((x) => x?.show_name),
  },
  {
    key: 'weibo', label: '微博',
    url: 'https://weibo.com/ajax/side/hotSearch',
    headers: { Referer: 'https://weibo.com/' },
    pick: (j) => (j?.data?.realtime ?? []).map((x) => x?.word),
  },
  {
    key: 'douyin', label: '抖音',
    url: 'https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=6383&channel=channel_pc_web&detail_list=1',
    headers: { Referer: 'https://www.douyin.com/' },
    pick: (j) => (j?.data?.word_list ?? []).map((x) => x?.word),
  },
];
const KEY = 'trends.items';
const LAST_TRY_KEY = 'trends.lastTry';
const BROWSE_KEY = 'trends.browsed';

export class Trends {
  /**
   * @param {object} deps
   * @param {object} deps.db
   * @param {(prompt: string, opts?: object) => Promise<string|null>} deps.callLlm
   * @param {(level: string, msg: string) => void} [deps.log]
   * @param {() => object} [deps.getConfig]
   */
  constructor({ db, callLlm, log, getConfig }) {
    this.db = db;
    this.callLlm = callLlm;
    this.log = log ?? (() => {});
    this.getConfig = getConfig ?? (() => ({}));
    this.busy = false;
  }

  cfg() {
    const c = this.getConfig()?.trends ?? {};
    return {
      enabled: c.enabled !== false,
      refreshHours: Math.max(1, Number(c.refreshHours ?? 6) || 6),
      // 每次提炼多少条（库容量；多出来的只在面板看，不进上下文）
      maxItems: Math.min(20, Math.max(5, Math.floor(Number(c.maxItems ?? 10) || 10))),
      // 每轮注入多少条（上下文预算；默认 5 条约 260 字）
      contextItems: Math.min(8, Math.max(1, Math.floor(Number(c.contextItems ?? 5) || 5))),
      // 热梗保留天数：超过就遗忘（默认 7 天；每次刷新 / 读取时过滤）
      keepDays: Math.min(30, Math.max(1, Math.floor(Number(c.keepDays ?? 7) || 7))),
      // 热梗库最多存多少条（默认 100；超过按最后出现时间淘汰最旧的）
      maxStored: Math.min(300, Math.max(20, Math.floor(Number(c.maxStored ?? 100) || 100))),
    };
  }

  enabled() { return this.cfg().enabled; }

  /**
   * 记下她刚刷到的视频标题（最近 20 条）——热梗提炼时当一个来源：
   * 她自己看过的视频里冒出来的梗 / 新词，比热榜更鲜活。
   */
  noteBrowsed(platform, watched) {
    try {
      const list = (Array.isArray(watched) ? watched : [])
        .map((w) => ({
          title: String(w?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
          author: String(w?.owner ?? w?.author ?? '').replace(/\s+/g, ' ').trim().slice(0, 20),
        }))
        .filter((x) => x.title !== '');
      if (list.length === 0) return;
      const prev = getKv(this.db, BROWSE_KEY, []);
      const arr = Array.isArray(prev) ? prev : [];
      const seen = new Set(arr.map((x) => x.title));
      const added = [];
      for (const x of list) {
        if (seen.has(x.title)) continue;
        seen.add(x.title);
        added.push({ ...x, platform, at: Date.now() });
      }
      if (added.length === 0) return;
      setKv(this.db, BROWSE_KEY, [...arr, ...added].slice(-20));
    } catch { /* 记梗失败不影响刷视频 */ }
  }

  /** 当前热梗库（{ at, items:[{name,explain}] }）或 null。 */
  get() {
    try {
      const v = getKv(this.db, KEY, null);
      if (!v || !Array.isArray(v.items) || v.items.length === 0) return null;
      const cfg = this.cfg();
      const now = Date.now();
      const keepMs = cfg.keepDays * 86_400_000;
      // 兼容旧数据（没有 at/lastAt）：按上次刷新时间当「最后出现」。
      const items = v.items
        .map((x) => ({
          ...x,
          at: Number(x?.at ?? v.at ?? now) || now,
          lastAt: Number(x?.lastAt ?? x?.at ?? v.at ?? now) || now,
        }))
        .filter((x) => now - x.lastAt <= keepMs)
        .sort((a, b) => b.lastAt - a.lastAt)
        .slice(0, cfg.maxStored);
      if (items.length === 0) return null;
      return { at: v.at ?? null, items };
    } catch { return null; }
  }

  /** 后台检查：到点就刷新；不阻塞 tick、失败不抛。 */
  async maybeRefresh() {
    if (this.busy || !this.enabled()) return false;
    const now = Date.now();
    const cur = this.get();
    if (cur && cur.at && now - cur.at < this.cfg().refreshHours * 3600_000) return false;
    const lastTry = Number(getKv(this.db, LAST_TRY_KEY, 0)) || 0;
    if (now - lastTry < 30 * 60_000) return false; // 失败也至少隔 30 分钟再试
    this.busy = true;
    try {
      setKv(this.db, LAST_TRY_KEY, now);
      const ok = await this.refresh();
      if (ok) this.log('info', `[fish-soul] 热梗库已更新：${(this.get()?.items ?? []).length} 条`);
      else this.log('warn', '[fish-soul] 热梗刷新没成功（热榜抓不到或提炼失败），先沿用旧数据');
      return ok;
    } catch (error) {
      this.log('warn', `[fish-soul] 热梗刷新失败：${String(error instanceof Error ? error.message : error)}`);
      return false;
    } finally {
      this.busy = false;
    }
  }

  /** 抓三个热榜（并发、各自超时 8s；失败跳过）。返回 [{source,title}] 或 []。 */
  async fetchHotTitles() {
    const out = [];
    await Promise.all(SOURCES.map(async (src) => {
      try {
        const r = await fetch(src.url, {
          headers: { 'User-Agent': UA, ...src.headers },
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) return;
        const j = await r.json();
        for (const t of (src.pick(j) ?? []).slice(0, 12)) {
          const s = String(t ?? '').replace(/\s+/g, ' ').trim();
          if (s !== '') out.push({ source: src.label, title: s });
        }
      } catch { /* 单个源失败不影响其它 */ }
    }));
    // 她自己刷到的视频标题也算一个来源（最鲜活：她真看过）
    try {
      const browsed = getKv(this.db, BROWSE_KEY, []);
      if (Array.isArray(browsed)) {
        for (const b of browsed.slice(-10)) {
          if (b && b.title) out.push({ source: '她刷到的', title: String(b.title).slice(0, 60) });
        }
      }
    } catch { /* 忽略 */ }
    return out;
  }

  /** 抓热榜 → LLM 提炼 → 写库。成功返回 true。 */
  async refresh() {
    const titles = await this.fetchHotTitles();
    if (titles.length < 5) return false;
    const list = titles.slice(0, 36).map((x) => `[${x.source}] ${x.title}`).join('\n');
    const raw = await this.callLlm(
      `下面是今天 B站 / 微博 / 抖音 的热榜标题（可能混有新闻、广告、明星八卦）。\n${list}\n\n` +
      '请提炼出 ' + this.cfg().maxItems + ' 个「最近网上大家在聊、能拿来闲聊的梗 / 热门话题」（跳过严肃新闻、时政、灾难、广告；带 [她刷到的] 的是她自己刷过的视频，优先看看里面有没有能聊的梗 / 话题）。' +
      '每个给：name（梗 / 话题名，≤14 字）+ explain（一句人话解释，≤40 字，像跟朋友说话）。' +
      '只输出 JSON 数组：[{"name":"...","explain":"..."}]，不要其它文字。',
      { maxTokens: 1200, feature: 'trends' },
    );
    if (raw === null || raw === undefined) {
      this.log('warn', '[fish-soul] 热梗提炼：模型没回内容（可能额度不够或调用失败）——这次跳过，下次再试');
      return false;
    }
    const text = String(raw).trim();
    // 模型有时会在 JSON 外面包一层解释或 json 围栏：优先取方括号里的数组，取不到再直接试整段。
    let arr = null;
    const m = text.match(/\[[\s\S]*\]/);
    if (m !== null) { try { arr = JSON.parse(m[0]); } catch { arr = null; } }
    if (arr === null) { try { arr = JSON.parse(text); } catch { arr = null; } }
    if (!Array.isArray(arr)) {
      this.log('warn', '[fish-soul] 热梗提炼：结果不是 JSON 数组（' + text.length + ' 字，开头：' + text.slice(0, 80).replace(/\s+/g, ' ') + '）——这次跳过，下次再试');
      return false;
    }
    const cfg = this.cfg();
    const fresh = (Array.isArray(arr) ? arr : [])
      .map((x) => ({
        name: String(x?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16),
        explain: String(x?.explain ?? '').replace(/\s+/g, ' ').trim().slice(0, 48),
      }))
      .filter((x) => x.name !== '')
      .slice(0, cfg.maxItems);
    if (fresh.length === 0) return false;
    // 累积保留：跟旧库按名字合并（老梗再出现只更新「最后出现」时间），
    // 超过保留天数的遗忘，最多留 maxStored 条（按最近出现排序）。
    const now = Date.now();
    const prev = this.get()?.items ?? [];
    const merged = new Map(prev.map((x) => [String(x.name).trim().toLowerCase(), x]));
    for (const x of fresh) {
      const key = x.name.trim().toLowerCase();
      const old = merged.get(key);
      if (old) merged.set(key, { ...old, explain: x.explain || old.explain, lastAt: now });
      else merged.set(key, { name: x.name, explain: x.explain, at: now, lastAt: now });
    }
    const keepMs = cfg.keepDays * 86_400_000;
    const next = [...merged.values()]
      .filter((x) => now - (x.lastAt ?? x.at ?? now) <= keepMs)
      .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
      .slice(0, cfg.maxStored);
    setKv(this.db, KEY, { at: now, items: next });
    return true;
  }

  /** 上下文里的一行（≤maxChars 字）；没有就空串。 */
  contextLine(maxChars = 300) {
    if (!this.enabled()) return '';
    const cur = this.get();
    if (!cur || cur.items.length === 0) return '';
    // 只注入前 contextItems 条（默认 5 条）：库可以大，上下文预算固定，不随库膨胀。
    const picked = cur.items.slice(0, this.cfg().contextItems);
    const line = '【最近网上在聊】' + picked.map((x, i) => (i + 1) + '. ' + x.name + (x.explain ? '（' + String(x.explain).slice(0, 36) + '）' : '')).join('；')
      + '。聊天时顺其自然用，别硬凹、别每句都甩梗。';
    return line.length > maxChars ? line.slice(0, maxChars) + '…' : line;
  }
}
