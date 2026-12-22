/**
 * 蓝果短剧 · HGhub 内容源（HPP 1.0）· v2.0.0
 * ---------------------------------------------------------------------------
 * 数据来源
 *   - 页面：https://languodrama.com（SSR，首页/分类/榜单）
 *   - 接口：https://api1.languotv.com（详情/播放/搜索/评论；api2、api3 为回退）
 *   - 图床：pic.* 域名下发的封面是 AES-128-CBC 密文，交给宿主原生 transform 解密
 *
 * 工程约定（对照 HPP 1.0 协议）
 *   1. 每个能力方法都是 (params, ctx)；传递后无需透传 signal —— 宿主自动归属本次调用；
 *      但所有网络调用仍带上 ctx.signal，并 honor ctx.deadline。
 *   2. 非 2xx 的 http 响应由本插件映射为协议错误码：401→AUTH_REQUIRED，404→NOT_FOUND，
 *      429→RATE_LIMITED（retryAfterSec），5xx/其他→UPSTREAM_ERROR（可重试）。
 *      上游“响应成功但结构不认识”→ UPSTREAM_CHANGED。
 *      CANCELLED / TIMEOUT 是控制流错误，任何 catch 都先判断并原样上抛。
 *   3. 分页游标是自包含 JSON：{"page":N}。HTML 页的 next 以页面 pager 是否含 N+1 页为准。
 *   4. 数据映射对空值、NaN、重复 id、越界数组做防御；单条坏数据只丢一条。
 *   5. 详情集数以 API episodes 为准；数量不足时按 episode_count 补齐并标 locked（不伪造可播）。
 *   6. 播放地址按 params.codecs 排序；auth_key 首段是签发秒数，按 10 分钟窗口估算 expiresAt。
 *   7. 模块级变量只做缓存（运行时随时会被卸载重建），不承载业务状态。
 *
 * 历史记录（上一版的坑，不再犯）
 *   - 曾用正则在整页 HTML 里捞字段，误把推荐区/其它 JSON 当详情；现改为解析
 *     <script id="videoInitialData"> 的 JSON，接口可用时完全不依赖它。
 *   - 曾在某集没有地址时回退到第一集（返回错集）；现在明确 CONTENT_LOCKED / NOT_FOUND。
 *   - 曾把 type 写成 'video'（非法 MediaType）；短剧统一 'short'。
 *   - 曾把不可播集标成 playable（协议没有该字段）；现在用 locked + lockReason。
 *   - 曾把 CANCELLED/TIMEOUT 吞掉；现在 isControlError() 优先上抛。
 */
export const meta = {
  id: 'languo.direct',
  name: '蓝果短剧',
  version: '2.0.0',
  protocol: 1,
  kind: 'source',
  author: 'liming1s',
  homepage: 'https://github.com/liming1s/languo-hghub',
  updateUrl: 'https://raw.githubusercontent.com/liming1s/languo-hghub/main/direct/languo.direct.source.js',
  description:
    '蓝果短剧（languo.ai → languodrama.com）：首页三分区、原创/短剧/GV 与标签分类、最新/最热排序、日周月榜、短剧与 GV 搜索、分集 HLS/HEVC 播放与只读评论；封面按站点 AES-CBC 图床协议交给宿主解密。',
  mature: true,
  // 只用于「粘贴链接选插件」；图床与播放 CDN 不参与匹配
  linkDomains: ['languodrama.com', 'www.languodrama.com', 'languo.ai', 'www.languo.ai'],
  defaultHeaders: {
    Referer: 'https://languodrama.com/',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 25, playback: 30 },
};

const SITE = 'https://languodrama.com';
// 站点 <meta name="ll-api-base"> 的默认值；api2/api3 为同源镜像，运行时会从首页 meta 学习当前地址
const API_CANDIDATES = ['https://api1.languotv.com', 'https://api2.languotv.com', 'https://api3.languotv.com'];
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 图床 pic.* 的图片整体是 AES-128-CBC 密文（明文是 JPEG/WebP，PKCS#7 填充）
const IMAGE_KEY_ASCII = 'f5d965df75336270';
const IMAGE_IV_ASCII = '97b60394abc2fbe1';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const PAGE_LIMIT_DEFAULT = 20;
const PAGE_LIMIT_MAX = 50;
const EPISODE_MAX = 5000;
const STREAM_TTL_WINDOW_MS = 10 * 60 * 1000; // CDN auth_key 窗口
const EXPIRY_SAFETY_MS = 60 * 1000;

const SORTS = [
  { id: 'latest', label: '最近更新' },
  { id: 'hot', label: '最热' },
];

const RANKS = [
  { id: 'rank:day', label: '日榜' },
  { id: 'rank:week', label: '周榜' },
  { id: 'rank:month', label: '月榜' },
];

const RANK_PATH = { day: '/ranking/', week: '/ranking/week/', month: '/ranking/month/' };

// 站点模板里的"查看更多"目标（home.listSection 用）
const FLOOR_PATH = {
  featured_drama: '/duanju/hot/',
  latest_drama: '/duanju/',
  featured_gv: '/gv/',
  latest: '/duanju/',
};

// 分类兜底表：getCategories 会先读 /duanju/、/gv/ 页面上的标签链接，失败时才用这份
const DRAMA_TAGS = [
  { slug: 'ai-drama', label: 'AI短剧' },
  { slug: 'urban', label: '都市' },
  { slug: 'xiaoyuan', label: '校园' },
  { slug: 'qihuan', label: '奇幻' },
  { slug: 'zhichang', label: '职场' },
  { slug: 'sm', label: 'sm' },
  { slug: 'gufeng', label: '古风' },
  { slug: 'xianxia', label: '仙侠' },
  { slug: 'rural', label: '乡村' },
  { slug: 'youth', label: '青春' },
  { slug: 'mystery', label: '悬疑' },
  { slug: 'dananzhu', label: '大男主' },
];

const GV_TAGS = [
  { slug: 'xiaoxianrou', label: '小鲜肉' },
  { slug: 'jirounan', label: '肌肉男' },
  { slug: 'shuaigeziwei', label: '帅哥自慰' },
  { slug: 'zhengzhuangxizhuang', label: '正装西装' },
  { slug: 'xiongnanbear', label: '熊男Bear' },
  { slug: 'oumeinanshen', label: '欧美男神' },
  { slug: 'tsweiniang', label: 'TS伪娘' },
  { slug: 'zhunutiaojiao', label: '主奴调教' },
  { slug: 'shunan', label: '熟男' },
];

const TRENDING = ['都市', '校园', 'AI短剧', '悬疑', '古风', '肌肉男', '熊男', '原创'];

export default function (hg) {
  // ── 运行时小工具 ────────────────────────────────────────────────────────

  const norm = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  const trim = (v) => norm(v).replace(/\s+/g, ' ').trim();
  const numOf = (v) => {
    if (v == null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const firstNum = (s) => {
    const m = norm(s).match(/(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : NaN;
  };
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const isControlError = (e) => !!e && (e.code === 'CANCELLED' || e.code === 'TIMEOUT');
  const fallbackable = (e) =>
    !!e && (e.code === 'NOT_FOUND' || e.code === 'UPSTREAM_ERROR' || e.code === 'UPSTREAM_CHANGED' || e.code === 'NETWORK');
  const fail = (code, message, options) => {
    throw new hg.PluginError(code, message, options);
  };

  function budget(ctx, max) {
    if (!ctx || ctx.deadline == null) return max;
    const left = Number(ctx.deadline) - Date.now();
    if (!Number.isFinite(left)) return max;
    if (left <= 0) fail('TIMEOUT', '调用已超时');
    return Math.max(500, Math.min(max, Math.floor(left)));
  }

  function pageOf(cursor) {
    if (cursor == null || cursor === '') return 1;
    const s = String(cursor);
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n > 0 ? n : 1;
    }
    try {
      const j = JSON.parse(s);
      const n = Number(j && j.page);
      return Number.isInteger(n) && n > 0 ? n : 1;
    } catch (e) {
      return 1;
    }
  }
  const cursorOf = (page) => JSON.stringify({ page });
  const limitOf = (limit, def, max) => {
    const n = Number(limit);
    if (!Number.isFinite(n) || n <= 0) return def;
    return Math.min(Math.floor(n), max);
  };
  const pagedPath = (base, page) => (page > 1 ? base.replace(/\/+$/, '') + '/' + page + '/' : base);

  function toMs(value) {
    if (value == null || value === '') return undefined;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
    }
    let s = trim(value).replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(s)) s += '+08:00'; // 站点时间均为北京时间
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : undefined;
  }

  function parseCount(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
    const m = trim(value).match(/([\d.]+)\s*(万|亿)?/);
    if (!m) return undefined;
    let n = Number(m[1]);
    if (!Number.isFinite(n)) return undefined;
    if (m[2] === '万') n *= 10000;
    else if (m[2] === '亿') n *= 100000000;
    return Math.max(0, Math.round(n));
  }

  const isHttp = (u) => /^https?:\/\//i.test(norm(u));

  // ── 站点线路 / API 线路 ────────────────────────────────────────────────

  function siteBase() {
    const cur = hg.endpoint && hg.endpoint.current && hg.endpoint.current.url;
    const u = trim(cur);
    return u ? u.replace(/\/+$/, '') : SITE;
  }

  let apiBase = API_CANDIDATES[0];

  function learnApiBase(html) {
    if (typeof html !== 'string' || html.indexOf('ll-api-base') < 0) return;
    const tag = /<meta[^>]*ll-api-base[^>]*>/i.exec(html);
    if (!tag) return;
    const m = /content=["']([^"']+)["']/i.exec(tag[0]);
    if (m && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(m[1])) {
      apiBase = m[1].replace(/\/+$/, '');
    }
  }

  function apiBases() {
    const list = [apiBase];
    for (const b of API_CANDIDATES) if (b !== apiBase) list.push(b);
    return list;
  }

  // ── 错误映射 ────────────────────────────────────────────────────────────

  function httpError(status, headers) {
    if (status === 401) return new hg.PluginError('AUTH_REQUIRED', '需要登录');
    if (status === 404) return new hg.PluginError('NOT_FOUND', '内容不存在');
    if (status === 429) {
      const ra = Number(headers && (headers['retry-after'] || headers['Retry-After']));
      return new hg.PluginError(
        'RATE_LIMITED',
        '请求过于频繁',
        Number.isFinite(ra) && ra > 0 ? { retryAfterSec: Math.ceil(ra) } : undefined,
      );
    }
    if (status === 400) return new hg.PluginError('INVALID_ARGUMENT', '上游拒绝了请求参数');
    return new hg.PluginError('UPSTREAM_ERROR', '上游返回 HTTP ' + (status || '无响应'));
  }

  function envelopeError(body) {
    const msg = trim(body && (body.msg || body.message));
    if (/不存在|已下架/.test(msg)) return new hg.PluginError('NOT_FOUND', msg || '内容不存在');
    if (/登录/.test(msg)) return new hg.PluginError('AUTH_REQUIRED', msg || '需要登录');
    if (/解锁|会员|权限/.test(msg)) return new hg.PluginError('CONTENT_LOCKED', msg || '内容受保护');
    if (/频繁|限流/.test(msg)) return new hg.PluginError('RATE_LIMITED', msg || '请求过于频繁');
    return new hg.PluginError('UPSTREAM_ERROR', msg || '接口返回失败');
  }

  // ── 网络层：JSON API（单入口 + 镜像回退） ────────────────────────────────

  function apiHeaders() {
    const o = siteBase();
    return {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': UA,
      Origin: o,
      Referer: o + '/',
    };
  }

  async function apiGet(path, ctx, opts) {
    const o = opts || {};
    let lastError = null;
    for (const base of apiBases()) {
      let res;
      try {
        const req = {
          url: base + path,
          headers: apiHeaders(),
          responseType: 'json',
          signal: ctx && ctx.signal,
          timeoutMs: budget(ctx, 15000),
          maxBytes: MAX_JSON_BYTES,
          retry: 1,
        };
        if (o.query) req.query = o.query;
        if (o.ttl) req.cache = { ttlSec: o.ttl, staleIfErrorSec: 600 };
        res = await hg.http.fetch(req);
      } catch (err) {
        if (isControlError(err)) throw err;
        lastError = err;
        // 业务错误（如宿主层已经抛出的 UPSTREAM_CHANGED）不换线路；网络/上游故障才换
        if (err && err.code && err.code !== 'NETWORK' && err.code !== 'UPSTREAM_ERROR') throw err;
        continue;
      }

      try {
        if (!res || !res.ok) throw httpError(res ? res.status : 0, res && res.headers);
        const body = res.data;
        if (!body || typeof body !== 'object') {
          throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回结构已变化');
        }
        // 站点的信封是 {status:1|0, msg, data}；status 缺失时若还有 data 也放行，避免轻微改版就整页失败
        if (typeof body.status === 'number' && body.status !== 1) throw envelopeError(body);
        if (base !== apiBase) apiBase = base;
        return body.data === undefined ? null : body.data;
      } catch (err) {
        if (isControlError(err)) throw err;
        lastError = err;
        if (err && err.code === 'UPSTREAM_ERROR') continue; // 换一个 API 镜像再试
        throw err;
      }
    }
    if (lastError && lastError.code) throw lastError;
    throw new hg.PluginError('UPSTREAM_ERROR', (lastError && lastError.message) || '接口暂时不可用');
  }

  // ── 网络层：HTML 页面 ────────────────────────────────────────────────────

  async function pageText(path, ctx, ttlSec, allow404) {
    const base = siteBase();
    const req = {
      url: base + path,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': UA,
        Referer: base + '/',
      },
      responseType: 'text',
      signal: ctx && ctx.signal,
      timeoutMs: budget(ctx, 15000),
      maxBytes: MAX_HTML_BYTES,
      retry: 1,
    };
    if (ttlSec) req.cache = { ttlSec, staleIfErrorSec: 600 };
    const res = await hg.http.fetch(req);
    if (!res) throw new hg.PluginError('UPSTREAM_ERROR', '站点没有响应');
    if (res.status === 404 && allow404) return null;
    if (!res.ok) throw httpError(res.status, res.headers);
    const text = typeof res.data === 'string' ? res.data : '';
    learnApiBase(text);
    return text;
  }

  async function pageDoc(path, ctx, ttlSec, allow404) {
    const text = await pageText(path, ctx, ttlSec, allow404);
    if (text === null) return null;
    return hg.html.parse(text);
  }

  // ── 封面／资源引用 ──────────────────────────────────────────────────────

  const COVER_TRANSFORM = {
    type: 'aes-cbc',
    key: hg.codec.base64Encode(hg.codec.utf8Encode(IMAGE_KEY_ASCII)),
    iv: hg.codec.base64Encode(hg.codec.utf8Encode(IMAGE_IV_ASCII)),
    padding: 'pkcs7', // 实测解出 ffd8...ffd9（none 会多一个 0x01 填充字节）
  };

  function stripAuthKey(raw) {
    let url = norm(raw);
    const hash = url.indexOf('#');
    if (hash >= 0) url = url.slice(0, hash); // #fb=... 是站点的备用画质锚点，不需要
    const q = url.indexOf('?');
    if (q < 0) return url;
    const kept = url
      .slice(q + 1)
      .split('&')
      .filter((kv) => kv && kv.indexOf('auth_key=') !== 0);
    return kept.length ? url.slice(0, q) + '?' + kept.join('&') : url.slice(0, q);
  }

  function coverRef(raw) {
    let url = trim(raw);
    if (!url) return undefined;
    if (url.indexOf('//') === 0) url = 'https:' + url;
    if (url.charAt(0) === '/') url = siteBase() + url;
    if (!isHttp(url)) return undefined;
    if (/cover-placeholder/i.test(url)) return undefined;
    url = stripAuthKey(url);
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch (e) {
      return undefined;
    }
    if (host.indexOf('pic.') === 0) {
      return { url, transform: COVER_TRANSFORM };
    }
    return url;
  }

  // ── 数据映射：API 条目 ──────────────────────────────────────────────────

  function tagsOf(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const t of raw) {
      const name = trim(typeof t === 'string' ? t : t && (t.name || t.title));
      if (name && name.length <= 30 && out.indexOf(name) < 0) out.push(name);
      if (out.length >= 20) break;
    }
    return out.length ? out : undefined;
  }

  function itemFromApi(row) {
    if (!row || typeof row !== 'object') return null;
    const rawId = row.id != null ? row.id : row.video_id;
    const id = rawId != null ? String(rawId).trim() : '';
    const title = trim(row.title);
    if (!/^\d+$/.test(id) || !title) return null;

    const item = { id, title: title.slice(0, 200), type: 'short', entryEpisodeId: '1' };

    const cover = coverRef(row.cover || row.cover_full || row.wide_cover);
    if (cover) item.cover = cover;
    const backdrop = coverRef(row.wide_cover || row.cover_full);
    if (backdrop) item.backdrop = backdrop;

    if (row.description) item.description = trim(row.description).slice(0, 5000);

    const tags = tagsOf(row.tags);
    if (tags) item.tags = tags;

    const score = numOf(row.score);
    if (score != null && score > 0) item.score = clamp(score, 0, 10);

    const created = toMs(row.created_at);
    if (created != null) {
      item.publishedAt = created;
      const ym = /^(\d{4})/.exec(trim(row.created_at));
      const year = ym ? Number(ym[1]) : new Date(created).getUTCFullYear();
      if (Number.isInteger(year) && year > 1900) item.year = year;
    }

    const epCount = numOf(row.episode_count);
    if (epCount != null && epCount > 0) item.episodeCount = Math.floor(epCount);
    const total = numOf(row.total_episodes);
    if (total != null && total > 0) item.totalEpisodes = Math.floor(total);

    if (row.is_finished === true) item.status = 'finished';
    else if (row.is_finished === false) item.status = 'ongoing';

    const duration = numOf(row.duration);
    if (duration != null && duration > 0) item.durationSec = duration;

    const counts = row.counts && typeof row.counts === 'object' ? row.counts : null;
    const stats = {};
    const hot = numOf(row.hot) != null ? numOf(row.hot) : counts ? numOf(counts.hot) : undefined;
    if (hot != null) {
      stats.plays = hot;
      stats.hot = hot;
    }
    const like = numOf(row.like_count) != null ? numOf(row.like_count) : counts ? numOf(counts.like) : undefined;
    if (like != null) stats.likes = like;
    const collect = numOf(row.collect_count) != null ? numOf(row.collect_count) : counts ? numOf(counts.collect) : undefined;
    if (collect != null) stats.favorites = collect;
    const comment = numOf(row.comment_count) != null ? numOf(row.comment_count) : counts ? numOf(counts.comment) : undefined;
    if (comment != null) stats.comments = comment;
    if (Object.keys(stats).length) item.stats = stats;

    if (row.is_original === 1 || row.is_original === true) item.badge = '原创';
    else if (row.is_hot === 1 || row.is_hot === true) item.badge = '热播';
    else if (row.is_new === 1 || row.is_new === true) item.badge = '新';

    return item;
  }

  // ── 数据映射：HTML 卡片 ─────────────────────────────────────────────────

  function textOf(node) {
    return node ? trim(node.text()) : '';
  }

  function mediaItemFromCard(card) {
    const a = card.first('a.ll-card__body') || card.first('a');
    if (!a) return null;
    const href = norm(a.attr('href'));
    const m = href.match(/\/video\/(\d+)\//);
    if (!m) return null;

    const img = card.first('img');
    let title = textOf(card.first('h3'));
    if (!title && img) title = trim(img.attr('alt'));
    if (!title) return null;

    const item = { id: m[1], title: title.slice(0, 200), type: 'short', entryEpisodeId: '1' };

    const cover = coverRef(img ? img.attr('data-src') || img.attr('src') : '');
    if (cover) item.cover = cover;

    const score = firstNum(textOf(card.first('.ll-card__score')));
    if (Number.isFinite(score) && score > 0) item.score = clamp(score, 0, 10);

    const epNum = firstNum(textOf(card.first('.ll-card__ep')));
    if (Number.isFinite(epNum) && epNum > 0) item.episodeCount = epNum;

    const badge = textOf(card.first('.ll-badge'));
    if (badge) item.badge = badge.slice(0, 8);

    const tags = [];
    const tagNodes = card.select('.ll-card__tags a').concat(card.select('.ll-card__tags span'));
    for (const t of tagNodes) {
      const name = textOf(t);
      if (name && name.length <= 30 && tags.indexOf(name) < 0) tags.push(name);
      if (tags.length >= 20) break;
    }
    if (tags.length) item.tags = tags;

    return item;
  }

  function cardsOf(root, limit) {
    const out = [];
    const seen = {};
    for (const card of root.select('article.ll-card')) {
      const item = mediaItemFromCard(card);
      if (!item || seen[item.id]) continue;
      seen[item.id] = true;
      out.push(item);
      if (limit && out.length >= limit) break;
    }
    return out;
  }

  function rankItemsOf(board) {
    const out = [];
    const seen = {};
    for (const li of board.select('li.llb-rank-item')) {
      const a = li.first('a.llb-rank-item__main');
      if (!a) continue;
      const m = norm(a.attr('href')).match(/\/video\/(\d+)\//);
      if (!m || seen[m[1]]) continue;
      const title = textOf(a);
      if (!title) continue;
      seen[m[1]] = true;

      const item = { id: m[1], title: title.slice(0, 200), type: 'short', entryEpisodeId: '1' };

      const img = li.first('img');
      const cover = coverRef(img ? img.attr('data-src') || img.attr('src') : '');
      if (cover) item.cover = cover;

      const score = firstNum(textOf(li.first('.llb-rank-score')));
      if (Number.isFinite(score) && score > 0) item.score = clamp(score, 0, 10);

      const epNum = firstNum(textOf(li.first('.llb-rank-poster small')));
      if (Number.isFinite(epNum) && epNum > 0) item.episodeCount = epNum;

      const tags = [];
      const tagNodes = li.select('.llb-rank-tags a').concat(li.select('.llb-rank-tags span'));
      for (const t of tagNodes) {
        const name = textOf(t);
        if (name && name.length <= 30 && tags.indexOf(name) < 0) tags.push(name);
        if (tags.length >= 20) break;
      }
      if (tags.length) item.tags = tags;

      item.badge = '#' + (out.length + 1);
      out.push(item);
    }
    return out;
  }

  // ── 分页（HTML） ────────────────────────────────────────────────────────

  function hasNextPage(doc, page) {
    const want = new RegExp('/' + (page + 1) + '/$');
    for (const a of doc.select('nav.ll-pager a')) {
      const href = norm(a.attr('href')).split('?')[0].split('#')[0];
      if (href && want.test(href)) return true;
    }
    return false;
  }

  function pageFromDoc(doc, page) {
    const items = cardsOf(doc, 100);
    const next = hasNextPage(doc, page) ? cursorOf(page + 1) : null;
    return { items, next };
  }

  // ── 首页分区 ────────────────────────────────────────────────────────────

  async function getSections(params, ctx) {
    const sections = [];
    try {
      const doc = await pageDoc('/', ctx, 600, false);
      if (doc) {
        for (const block of doc.select('section.ll-section')) {
          const floor = norm(block.attr('data-floor'));
          const title = textOf(block.first('h2')) || '精选';
          const items = cardsOf(block, 24);
          if (!items.length) continue;
          sections.push({
            id: floor || 'floor-' + sections.length,
            title,
            layout: 'row',
            imageAspect: floor === 'featured_gv' ? 'landscape' : 'portrait',
            items,
            more: true,
          });
        }
      }
    } catch (e) {
      if (isControlError(e)) throw e;
    }

    if (sections.length) return { items: sections, next: null };

    // 首页改版时的兜底：API 最新列表
    try {
      const data = await apiGet('/api/videos', ctx, { query: { page: 1, size: PAGE_LIMIT_DEFAULT, sort: 'new' }, ttl: 300 });
      const items = Array.isArray(data && data.items) ? data.items.map(itemFromApi).filter(Boolean) : [];
      if (items.length) {
        return {
          items: [{ id: 'latest', title: '最新上线', layout: 'row', imageAspect: 'portrait', items, more: false }],
          next: null,
        };
      }
    } catch (e) {
      if (isControlError(e)) throw e;
    }
    fail('UPSTREAM_CHANGED', '首页结构已变化');
  }

  async function listSection(params, ctx) {
    const id = trim(params && params.sectionId);
    const path = FLOOR_PATH[id];
    if (!path) fail('NOT_FOUND', '未知分区');
    const page = pageOf(params && params.cursor);
    const doc = await pageDoc(pagedPath(path, page), ctx, 120, true);
    if (!doc) return { items: [], next: null };
    return pageFromDoc(doc, page);
  }

  // ── 信息流 ──────────────────────────────────────────────────────────────

  async function feedList(params, ctx) {
    const page = pageOf(params && params.cursor);
    const limit = limitOf(params && params.limit, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX);
    const data = await apiGet('/api/videos', ctx, {
      query: { page, size: limit, sort: 'new' },
      ttl: 120,
    });
    const rows = data && Array.isArray(data.items) ? data.items : null;
    if (!rows) fail('UPSTREAM_CHANGED', '列表结构已变化');
    const items = rows.map(itemFromApi).filter(Boolean).slice(0, 100);
    const out = { items, next: nextFromPagination(data.pagination, page) };
    const total = numOf(data.pagination && data.pagination.total);
    if (total != null) out.total = total;
    return out;
  }

  function nextFromPagination(pg, page) {
    const pages = pg && typeof pg === 'object' ? numOf(pg.pages) : undefined;
    return pages != null && pages > page ? cursorOf(page + 1) : null;
  }

  // ── 分类 ────────────────────────────────────────────────────────────────

  function tagsFromDoc(doc, prefix) {
    const out = [];
    const seen = {};
    if (!doc) return out;
    for (const a of doc.select('a')) {
      const href = norm(a.attr('href'));
      if (href.indexOf(prefix) !== 0) continue;
      const slug = href.slice(prefix.length).replace(/\/+$/, '');
      if (!slug || slug.indexOf('/') >= 0 || seen[slug]) continue;
      const label = textOf(a);
      if (!label || label.length > 30) continue;
      seen[slug] = true;
      out.push({ slug, label });
    }
    return out;
  }

  function categoryOf(id) {
    if (id === 'original') return { base: '/original/', hotBase: '/original/hot/' };
    if (id === 'drama') return { base: '/duanju/', hotBase: '/duanju/hot/' };
    if (id === 'gv') return { base: '/gv/', hotBase: '/gv/hot/' };
    const at = id.indexOf(':');
    if (at > 0) {
      const group = id.slice(0, at);
      const slug = id.slice(at + 1);
      if ((group === 'drama' || group === 'gv') && slug) {
        const p = (group === 'drama' ? '/duanju/tags/' : '/gv/tags/') + encodeURIComponent(slug) + '/';
        return { base: p, hotBase: p + 'hot/' };
      }
    }
    return { base: '/duanju/', hotBase: '/duanju/hot/' };
  }

  async function getCategories(params, ctx) {
    let dTags = null;
    let gTags = null;
    try {
      dTags = tagsFromDoc(await pageDoc('/duanju/', ctx, 3600, false), '/duanju/tags/');
    } catch (e) {
      if (isControlError(e)) throw e;
    }
    try {
      gTags = tagsFromDoc(await pageDoc('/gv/', ctx, 3600, false), '/gv/tags/');
    } catch (e) {
      if (isControlError(e)) throw e;
    }
    const dList = dTags && dTags.length ? dTags : DRAMA_TAGS;
    const gList = gTags && gTags.length ? gTags : GV_TAGS;

    const out = [
      { id: 'original', label: '蓝果原创', sorts: SORTS },
      { id: 'drama', label: '男同短剧', sorts: SORTS },
      ...dList.map((t) => ({ id: 'drama:' + t.slug, label: t.label, sorts: SORTS })),
      { id: 'gv', label: '男同GV', sorts: SORTS },
      ...gList.map((t) => ({ id: 'gv:' + t.slug, label: t.label, sorts: SORTS })),
      { id: 'rank', label: '排行榜', children: RANKS },
    ];
    return out;
  }

  function getCatalogFilters(params) {
    const id = trim(params && params.categoryId);
    if (id === 'rank' || id.indexOf('rank:') === 0) return {};
    return { sorts: SORTS };
  }

  async function catalogList(params, ctx) {
    const id = trim(params && params.categoryId) || 'drama';

    if (id === 'rank' || id.indexOf('rank:') === 0) {
      const key = id === 'rank' ? 'day' : id.slice(5);
      const path = RANK_PATH[key] || RANK_PATH.day;
      const doc = await pageDoc(path, ctx, 300, true);
      if (!doc) return { items: [], next: null };
      const items = [];
      for (const board of doc.select('section.llb-board')) {
        for (const it of rankItemsOf(board)) items.push(it);
      }
      return { items: items.slice(0, 100), next: null };
    }

    const page = pageOf(params && params.cursor);
    const sort = trim(params && params.sort);
    const c = categoryOf(id);
    const base = sort === 'hot' && c.hotBase ? c.hotBase : c.base;
    const doc = await pageDoc(pagedPath(base, page), ctx, 120, true);
    if (!doc) return { items: [], next: null }; // 分类被上游删除 / 页码越界：空页收口
    return pageFromDoc(doc, page);
  }

  // ── 搜索 ────────────────────────────────────────────────────────────────

  function searchKindOf(params) {
    const f = params && params.filters;
    if (f && typeof f === 'object') {
      for (const key of ['kind', 'type']) {
        const v = f[key];
        if (Array.isArray(v)) {
          if (v[0] === 'gv') return 'gv';
        } else if (v === 'gv') return 'gv';
      }
    }
    return 'video';
  }

  function getSearchFilters() {
    return [
      {
        id: 'kind',
        label: '内容类型',
        options: [
          { id: 'video', label: '短剧' },
          { id: 'gv', label: 'GV' },
        ],
        multiple: false,
      },
    ];
  }

  async function searchSearch(params, ctx) {
    const q = trim(params && params.query);
    if (!q) return { items: [], next: null };
    const page = pageOf(params && params.cursor);
    const limit = limitOf(params && params.limit, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX);
    const type = searchKindOf(params);
    const data = await apiGet('/api/search', ctx, {
      query: { q, type, page, size: limit },
      ttl: 30,
    });
    const rows = data && Array.isArray(data.items) ? data.items : null;
    if (!rows) fail('UPSTREAM_CHANGED', '搜索接口结构已变化');
    const items = rows.map(itemFromApi).filter(Boolean).slice(0, 100);
    const out = { items, next: nextFromPagination(data.pagination, page) };
    const total = numOf(data.pagination && data.pagination.total);
    if (total != null) out.total = total;
    return out;
  }

  async function searchSuggest(params, ctx) {
    const q = trim(params && params.query);
    if (!q) return [];
    try {
      const data = await apiGet('/api/search/suggest', ctx, { query: { q }, ttl: 60 });
      const out = [];
      const push = (v) => {
        const s = typeof v === 'string' ? trim(v) : trim(v && (v.name || v.title || v.text));
        if (s && out.indexOf(s) < 0) out.push(s);
      };
      if (data && Array.isArray(data.phrases)) for (const v of data.phrases) push(v);
      if (data && Array.isArray(data.tags)) for (const v of data.tags) push(v);
      if (!out.length && data && Array.isArray(data.content)) for (const v of data.content) push(v);
      return out.slice(0, 8);
    } catch (e) {
      if (isControlError(e)) throw e;
      return [];
    }
  }

  // ── 详情 ────────────────────────────────────────────────────────────────

  function peopleOf(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const p of raw) {
      const name = trim(typeof p === 'string' ? p : p && (p.name || p.title));
      if (name && out.length < 50) out.push({ name });
    }
    return out.length ? out : undefined;
  }

  function episodesFromApi(data) {
    const rows = Array.isArray(data.episodes) ? data.episodes : [];
    const list = [];
    const seen = {};
    for (const ep of rows) {
      if (!ep || typeof ep !== 'object') continue;
      const n = numOf(ep.ep_num);
      if (!Number.isInteger(n) || n <= 0 || n > EPISODE_MAX || seen[n]) continue;
      seen[n] = true;
      const e = { id: String(n), index: 0, episodeNumber: n, label: '第' + n + '集' };
      const title = trim(ep.title);
      if (title && title !== e.label) e.title = title.slice(0, 200);
      const dur = numOf(ep.duration);
      if (dur != null && dur > 0) e.durationSec = dur;
      if (ep.status === 0) {
        e.locked = true;
        e.lockReason = '暂不可播';
      }
      list.push(e);
    }

    // 接口声明有 N 集但只返了部分时，补 locked 占位；不伪造可播
    const declared = Math.max(numOf(data.episode_count) || 0, numOf(data.total_episodes) || 0);
    if (declared > 0) {
      const upto = Math.min(declared, EPISODE_MAX);
      for (let n = 1; n <= upto; n++) {
        if (seen[n]) continue;
        list.push({ id: String(n), index: 0, episodeNumber: n, label: '第' + n + '集', locked: true, lockReason: '暂未放出' });
      }
    }

    list.sort((a, b) => a.episodeNumber - b.episodeNumber);
    for (let i = 0; i < list.length; i++) list[i].index = i + 1;
    if (!list.length) list.push({ id: '1', index: 1, episodeNumber: 1, label: '第1集' });
    return list;
  }

  function detailFromApi(data, fallbackId) {
    const item = itemFromApi(data);
    if (!item) return null;
    const id = item.id || String(fallbackId);
    const episodes = episodesFromApi(data);
    const detail = Object.assign({}, item, {
      id,
      playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }],
      episodeCount: episodes.length,
    });
    const totalEp = numOf(data.total_episodes);
    if (totalEp != null && totalEp > 0) detail.totalEpisodes = Math.floor(totalEp);
    const dur = numOf(data.duration);
    if (dur != null && dur > 0) detail.durationSec = dur;

    const people = peopleOf(data.actors);
    if (people) detail.people = people;

    if (data.interaction && typeof data.interaction === 'object') {
      const inte = {};
      if (data.interaction.liked === true) inte.liked = true;
      if (data.interaction.collected === true) inte.favorited = true;
      if (Object.keys(inte).length) detail.interaction = inte;
    }
    return detail;
  }

  function parseInitial(html) {
    const m = /<script[^>]*id=["']videoInitialData["'][^>]*>([\s\S]*?)<\/script>/i.exec(norm(html));
    if (!m) return null;
    const raw = m[1].replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function detailFromInitial(init, fallbackId) {
    if (!init || typeof init !== 'object') return null;
    const id = init.id != null ? String(init.id) : String(fallbackId);
    const title = trim(init.title);
    if (!/^\d+$/.test(id) || !title) return null;

    const item = { id, title: title.slice(0, 200), type: 'short', entryEpisodeId: '1' };
    const cover = coverRef(init.coverSrc || init.posterSrc);
    if (cover) item.cover = cover;
    if (init.description) item.description = trim(init.description).slice(0, 5000);
    const tags = tagsOf(init.tags);
    if (tags) {
      item.tags = tags;
      if (tags.indexOf('蓝果原创') >= 0) item.badge = '原创';
    }
    const created = toMs(init.time);
    if (created != null) {
      item.publishedAt = created;
      const ym = /^(\d{4})/.exec(trim(init.time));
      if (ym) item.year = Number(ym[1]);
    }
    const stats = {};
    const views = parseCount(init.views);
    if (views != null) {
      stats.plays = views;
      stats.hot = views;
    }
    const likes = numOf(init.likesNum);
    if (likes != null) stats.likes = likes;
    const collects = numOf(init.collectsNum);
    if (collects != null) stats.favorites = collects;
    const commentsCount = numOf(init.commentsCount);
    if (commentsCount != null) stats.comments = commentsCount;
    if (Object.keys(stats).length) item.stats = stats;

    // 从 trackingEpisodes 推总集数（旧版只内嵌当前集 ±1 的播放源，不能拿它当全集）
    let total = 0;
    const tracking = init.trackingEpisodes && typeof init.trackingEpisodes === 'object' ? init.trackingEpisodes : null;
    if (tracking) {
      for (const key of Object.keys(tracking)) {
        const row = tracking[key];
        if (!row || typeof row !== 'object') continue;
        const t = numOf(row.total_episode);
        if (t != null && t > total) total = t;
        const e = numOf(row.episode);
        if (e != null && e > total) total = e;
      }
    }
    const fallbackEp = numOf(init.ep) || 0;
    if (fallbackEp > total) total = fallbackEp;
    total = Math.min(Math.max(total, 1), EPISODE_MAX);

    const episodes = [];
    for (let n = 1; n <= total; n++) {
      episodes.push({ id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' });
    }
    item.episodeCount = episodes.length;
    return Object.assign(item, {
      playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }],
    });
  }

  async function getDetail(params, ctx) {
    const id = trim(params && params.id);
    if (!/^\d+$/.test(id)) fail('INVALID_ARGUMENT', '缺少作品 ID');

    let apiError = null;
    try {
      const data = await apiGet('/api/videos/' + encodeURIComponent(id), ctx, { ttl: 60 });
      const detail = detailFromApi(data, id);
      if (detail) return detail;
      throw new hg.PluginError('UPSTREAM_CHANGED', '详情接口结构已变化');
    } catch (e) {
      if (isControlError(e)) throw e;
      apiError = e;
      if (!fallbackable(e)) throw e;
    }

    // 接口不可用或结构变化：退回详情页内嵌 JSON
    let html = null;
    try {
      html = await pageText('/video/' + encodeURIComponent(id) + '/', ctx, 0, true);
    } catch (e) {
      if (isControlError(e)) throw e;
    }
    if (html) {
      const init = parseInitial(html);
      const detail = detailFromInitial(init, id);
      if (detail) return detail;
    }
    if (apiError) throw apiError;
    fail('NOT_FOUND', '内容不存在');
  }

  // ── 播放 ────────────────────────────────────────────────────────────────

  function streamOf(url, codec, label) {
    if (!isHttp(url)) return null;
    return {
      url,
      kind: 'media',
      format: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive',
      codec,
      label,
    };
  }

  function streamsFromPlay(data) {
    const out = [];
    if (data && isHttp(data.video_url)) {
      const s = streamOf(data.video_url, 'h264', '标准');
      if (s) out.push(s);
    }
    if (data && isHttp(data.video_url_hevc)) {
      const s = streamOf(data.video_url_hevc, 'hevc', 'HEVC');
      if (s) out.push(s);
    }
    return out;
  }

  function streamsFromInitial(init, epNum, mediaId) {
    const out = [];
    if (!init || typeof init !== 'object') return out;
    if (init.id != null && String(init.id) !== String(mediaId)) return out;
    const key = String(epNum);
    const main = init.epPlaySrcs && typeof init.epPlaySrcs === 'object' ? init.epPlaySrcs[key] : null;
    const hevc = init.epPlaySrcsHevc && typeof init.epPlaySrcsHevc === 'object' ? init.epPlaySrcsHevc[key] : null;
    if (isHttp(main)) {
      const s = streamOf(main, 'h264', '标准');
      if (s) out.push(s);
    }
    if (isHttp(hevc)) {
      const s = streamOf(hevc, 'hevc', 'HEVC');
      if (s) out.push(s);
    }
    if (!out.length && Number(init.ep) === Number(epNum)) {
      const v = streamOf(init.videoSrc, 'h264', '标准');
      if (v) out.push(v);
      const h = streamOf(init.videoSrcHevc, 'hevc', 'HEVC');
      if (h) out.push(h);
    }
    return out;
  }

  function authExpiryOf(url) {
    const m = norm(url).match(/[?&]auth_key=(\d{9,})-/);
    if (!m) return null;
    const ts = Number(m[1]);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return ts * 1000 + STREAM_TTL_WINDOW_MS - EXPIRY_SAFETY_MS;
  }

  async function resolvePlayback(params, ctx) {
    const mediaId = trim(params && params.mediaId);
    const episodeId = trim(params && params.episodeId);
    if (!/^\d+$/.test(mediaId)) fail('INVALID_ARGUMENT', '缺少作品 ID');
    if (!/^\d+$/.test(episodeId)) fail('INVALID_ARGUMENT', '缺少分集 ID');
    const epNum = Number(episodeId);
    if (!Number.isFinite(epNum) || epNum <= 0) fail('INVALID_ARGUMENT', '分集 ID 无效');

    let streams = [];
    let durationSec;
    let apiError = null;
    try {
      const data = await apiGet('/api/videos/' + encodeURIComponent(mediaId) + '/play', ctx, {
        query: { ep: epNum },
      });
      if (data && typeof data === 'object') {
        streams = streamsFromPlay(data);
        durationSec = numOf(data.duration);
      }
    } catch (e) {
      if (isControlError(e)) throw e;
      apiError = e;
      if (!fallbackable(e)) throw e;
    }

    if (!streams.length) {
      // 回退：单集页内嵌数据（/video/{id}/ep-{n}/）
      let html = null;
      try {
        html = await pageText('/video/' + encodeURIComponent(mediaId) + '/ep-' + epNum + '/', ctx, 0, true);
      } catch (e) {
        if (isControlError(e)) throw e;
      }
      let init = html ? parseInitial(html) : null;
      if (!init) {
        try {
          const alt = await pageText('/video/' + encodeURIComponent(mediaId) + '/?ep=' + epNum, ctx, 0, true);
          init = alt ? parseInitial(alt) : null;
        } catch (e) {
          if (isControlError(e)) throw e;
        }
      }
      if (init) streams = streamsFromInitial(init, epNum, mediaId);
    }

    if (!streams.length) {
      if (apiError) throw apiError;
      fail('CONTENT_LOCKED', '这一集暂时没有可用的播放地址');
    }

    // 按宿主给出的 codec 偏好排序（未在列表中的排在最后）
    const pref = Array.isArray(params && params.codecs) ? params.codecs : [];
    const rankOf = (codec) => {
      const i = pref.indexOf(codec);
      return i < 0 ? 99 : i;
    };
    streams.sort((a, b) => rankOf(a.codec) - rankOf(b.codec));

    const out = { streams: streams.slice(0, 16) };
    if (durationSec != null && durationSec > 0) out.durationSec = durationSec;

    let expireAt = null;
    for (const s of streams) {
      const t = authExpiryOf(s.url);
      if (t != null && (expireAt == null || t < expireAt)) expireAt = t;
    }
    if (expireAt != null && expireAt > Date.now()) out.expiresAt = expireAt;
    return out;
  }

  // ── 评论（只读） ────────────────────────────────────────────────────────

  function commentFromApi(c, depth) {
    if (!c || typeof c !== 'object') return null;
    const id = c.id != null ? String(c.id) : '';
    const text = trim(c.text);
    if (!id || !text) return null;
    const out = {
      id,
      author: { name: trim(c.nickname) || '匿名' },
      text: text.slice(0, 5000),
    };
    const created = toMs(c.created_at);
    if (created != null) out.createdAt = created;
    const likes = numOf(c.like_count);
    if (likes != null) out.likes = likes;
    if (c.liked === true) out.liked = true;
    const replyCount = numOf(c.reply_count);
    if (replyCount != null) out.replyCount = replyCount;
    if (c.is_pinned === true || c.is_pinned === 1) out.pinned = true;
    const region = trim(c.ip_region);
    if (region) out.region = region;
    const d = depth || 0;
    if (d < 2 && Array.isArray(c.reply_list)) {
      const replies = [];
      for (const r of c.reply_list) {
        const rr = commentFromApi(r, d + 1);
        if (rr) replies.push(rr);
        if (replies.length >= 3) break;
      }
      if (replies.length) out.replies = replies;
    }
    return out;
  }

  async function commentsList(params, ctx) {
    const target = params && params.target;
    if (!target || target.kind !== 'media') fail('UNSUPPORTED', '仅支持作品评论');
    const mediaId = trim(target.mediaId);
    if (!/^\d+$/.test(mediaId)) fail('INVALID_ARGUMENT', '无效的作品 ID');
    const epText = trim(target.episodeId) || '1';
    if (!/^\d+$/.test(epText)) fail('INVALID_ARGUMENT', '无效的分集 ID');
    const page = pageOf(params && params.cursor);
    const limit = limitOf(params && params.limit, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX);

    const data = await apiGet('/api/videos/' + encodeURIComponent(mediaId) + '/comments', ctx, {
      query: { ep: Number(epText), page, size: limit },
      ttl: 30,
    });
    const rows = data && Array.isArray(data.items) ? data.items : null;
    if (!rows) fail('UPSTREAM_CHANGED', '评论接口结构已变化');
    const items = rows.map((c) => commentFromApi(c, 0)).filter(Boolean).slice(0, 100);
    const out = { items, next: nextFromPagination(data.pagination, page) };
    const total = numOf(data.pagination && data.pagination.total);
    if (total != null) out.total = total;
    return out;
  }

  // ── 链接识别 ────────────────────────────────────────────────────────────

  function matchUrl(params) {
    let u;
    try {
      u = new URL(norm(params && params.url));
    } catch (e) {
      return null;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'languodrama.com' && host !== 'languo.ai') return null;
    const m = u.pathname.match(/\/video\/(\d+)\//);
    if (!m) return null;
    const out = { mediaId: m[1] };
    const epPath = u.pathname.match(/\/ep-(\d+)\/?$/);
    const epQuery = u.searchParams.get('ep') || u.searchParams.get('episode') || '';
    const ep = epPath ? epPath[1] : epQuery;
    if (/^\d+$/.test(ep)) out.episodeId = ep;
    return out;
  }

  // ── 能力注册 ────────────────────────────────────────────────────────────

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '蓝果短剧', url: SITE }];
      },
    },

    home: {
      getSections,
      listSection,
    },

    feed: {
      list: feedList,
    },

    catalog: {
      getCategories,
      getFilters: getCatalogFilters,
      list: catalogList,
    },

    search: {
      search: searchSearch,
      suggest: searchSuggest,
      getFilters: getSearchFilters,
      trending() {
        return TRENDING.slice();
      },
    },

    media: {
      getDetail,
      resolvePlayback,
      matchUrl,
    },

    comments: {
      list: commentsList,
    },
  };
}
