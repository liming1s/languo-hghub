/**
 * 红果短剧 · HGhub 内容源（HPP 1.0）· v2.0.0
 * ---------------------------------------------------------------------------
 * 数据来源
 *   官网 SSR：https://hongguoduanju.com
 *     - 首页 homeSections / bannerList
 *     - /category/{real-drama|comic-drama|ai-drama} 列表与 /category/{type}/{slug} 筛选
 *     - /rank/{route} 四个热播榜
 *     - /detail?series_id= 详情、集数、可播集数与 vid_list
 *     - /incent_resource/suggestion 官方联想词（免签名）
 *   App 级搜索：经自建只读端点 http://103.236.97.121:23920/hg/search（失败自动回退官方联想词）
 *   公开播放：https://hongguoduanju.com/video/public/{vid}/360p.mp4
 *
 * 权限说明（如实呈现，不伪造可用性）
 *   官网为游客提供前 N 集（通常 5 集）公开 MP4；其余集在官网页面标记不可播。
 *   本插件只把确实有公开 vid 且在前 N 集内的集标记为可播，其余集：
 *     - 仍保留完整集数与集号
 *     - locked = true，并给出 lockReason
 *     - resolvePlayback 返回 CONTENT_LOCKED
 *   不调用 App 的 V5/CENC 取流，因为 HPP 1.0 播放器没有 CENC 解密能力。
 *
 * 工程约定（对照 HPP 1.0）
 *   - (params, ctx) 形态；所有网络调用带 ctx.signal，并 honor ctx.deadline
 *   - 非 2xx 映射：401 AUTH_REQUIRED、404 NOT_FOUND、429 RATE_LIMITED、400 INVALID_ARGUMENT、
 *     其余 UPSTREAM_ERROR；页面结构变化 UPSTREAM_CHANGED
 *   - CANCELLED / TIMEOUT 是控制错误：任何 catch 先判断并上抛
 *   - 分页游标自包含 JSON；分类/榜单用 {page:N}，搜索用 {v:1,q,o,s,p}
 *   - SSR 页面中的 _ROUTER_DATA 用括号配平截取；JSON 先保护 >2^53 的整数 ID 再解析
 *   - 图片地址统一归一化：把 fqnovelpic.com/byteimg.com 的 novel-pic 资源改写成
 *     p6-novel.byteimg.com 的稳定 JPEG 模板，避免 HEIC/签名过期
 *   - 详情集数：以 SSR 声明集数为准；vid_list 与 episodeSummaries[].item_id 合并出
 *     可播 vid 映射；拿不到公开 vid 的集标 locked
 *   - 播放：只使用官方公开 360P MP4；普通分集用集号索引 vid，EP id 用稳定集号
 *
 * 已知边界
 *   - 官方未提供“最新”分类排序；分类页只提供默认热度序
 *   - 搜索结果来自 App 搜索，按身份注册设备；端点不可用时退化为官方联想词
 *   - 搜索游标来自后台返回的 search_id/passback/next_offset，形状不透明
 */

export const meta = {
  id: 'hongguo.direct',
  name: '红果短剧',
  version: '2.0.0',
  protocol: 1,
  kind: 'source',
  author: 'liming1s',
  homepage: 'https://github.com/liming1s/languo-hghub',
  updateUrl: 'https://raw.githubusercontent.com/liming1s/languo-hghub/main/hongguo/hongguo.direct.source.js',
  description:
    '红果短剧（hongguoduanju.com）：官网 SSR 首页、分类筛选、热播榜与完整分集信息；App 级搜索（游标分页，失败回退官方联想词）；游客可直接播放官方公开的前 N 集 360P MP4，后段按平台权限锁定。',
  mature: false,
  allowInsecureHttp: true,
  linkDomains: ['hongguoduanju.com', 'www.hongguoduanju.com', 'm.hongguoduanju.com'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Referer: 'https://hongguoduanju.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  },
  timeouts: { read: 25, playback: 35 },
};

const SITE = 'https://hongguoduanju.com';
// 只读搜索端点（由现有 relay 转发到本机 hgsrv; 仅 GET）
const SEARCH_RELAY = 'http://103.236.97.121:23920/hg';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const EPISODE_MAX = 5000;

const CATEGORIES = [
  { id: 'real-drama', label: '真人剧' },
  { id: 'comic-drama', label: '漫剧' },
  { id: 'ai-drama', label: 'AI剧' },
];

const RANKS = [
  { id: 'rank:hot-drama', route: 'hot-drama', label: '热播总榜' },
  { id: 'rank:hot-real-drama', route: 'hot-real-drama', label: '真人剧热播榜' },
  { id: 'rank:hot-comic-drama', route: 'hot-comic-drama', label: '漫剧热播榜' },
  { id: 'rank:hot-ai-drama', route: 'hot-ai-drama', label: 'AI剧热播榜' },
];

// 首页 tab 的“更多”入口
const HOME_SECTION_SOURCES = {
  'home-all': { kind: 'rank', route: 'hot-drama' },
  'home-human': { kind: 'category', id: 'real-drama' },
  'home-comic': { kind: 'category', id: 'comic-drama' },
  'home-ai': { kind: 'category', id: 'ai-drama' },
};

const TRENDING = ['都市', '逆袭', '甜宠', '战神', '总裁', '古装', '重生', '穿越', '悬疑', '修仙'];

export default function (hg) {
  // ── 基础工具 ────────────────────────────────────────────────────────────

  const norm = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  const trim = (v) => norm(v).replace(/\s+/g, ' ').trim();
  const clip = (v, n) => {
    const s = norm(v);
    return s.length > n ? s.slice(0, n) : s;
  };
  const numOf = (v) => {
    if (v == null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(trim(v));
    return Number.isFinite(n) ? n : undefined;
  };
  const numText = (v) => {
    const m = norm(v).match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : undefined;
  };
  const countOf = (v) => {
    if (v == null || v === '') return undefined;
    if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
    const m = norm(v).match(/(-?\d+(?:\.\d+)?)\s*(万|亿)?/);
    if (!m) return undefined;
    let n = Number(m[1]);
    if (!Number.isFinite(n)) return undefined;
    if (m[2] === '万') n *= 10000;
    else if (m[2] === '亿') n *= 100000000;
    return Math.round(n);
  };
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const isControlError = (e) => !!e && (e.code === 'CANCELLED' || e.code === 'TIMEOUT');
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

  const pageOf = (cursor) => {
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
  };
  const cursorOf = (page) => JSON.stringify({ page });

  function toMs(v) {
    if (v == null || v === '') return undefined;
    let n = NaN;
    if (typeof v === 'number') n = v;
    else if (/^\d+$/.test(trim(v))) n = Number(trim(v));
    if (Number.isFinite(n) && n > 0) {
      if (n > 1e12) return Math.round(n);
      if (n > 1e9) return Math.round(n * 1000);
    }
    const s = trim(v).replace(' ', 'T');
    if (!s) return undefined;
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : undefined;
  }

  // ── 大整数安全的 JSON 解析 ──────────────────────────────────────────────
  // 官方 suggestion 返回的 series_id 是 19 位 JSON number。QuickJS 的 JSON.parse
  // 会把它四舍五入到 2^53 精度；先把字符串外 >=16 位的整数包成字符串再解析。
  function protectBigInts(text) {
    const s = norm(text);
    let out = '';
    let i = 0;
    while (i < s.length) {
      const c = s.charAt(i);
      if (c === '"') {
        const start = i;
        i++;
        while (i < s.length) {
          const ch = s.charAt(i);
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === '"') {
            i++;
            break;
          }
          i++;
        }
        out += s.slice(start, i);
        continue;
      }
      if (c === '-' || (c >= '0' && c <= '9')) {
        const start = i;
        if (c === '-') i++;
        const dstart = i;
        while (i < s.length) {
          const d = s.charAt(i);
          if (d >= '0' && d <= '9') i++;
          else break;
        }
        const digits = i - dstart;
        let plainInt = true;
        if (i < s.length) {
          const nx = s.charAt(i);
          if (nx === '.' || nx === 'e' || nx === 'E') plainInt = false;
        }
        if (plainInt && digits >= 16) out += '"' + s.slice(start, i) + '"';
        else out += s.slice(start, i);
        continue;
      }
      out += c;
      i++;
    }
    return out;
  }

  function parseJsonKeepIds(text) {
    return JSON.parse(protectBigInts(text));
  }

  // ── SSR _ROUTER_DATA ────────────────────────────────────────────────────

  function extractRouterData(html) {
    const text = norm(html);
    const re = /_ROUTER_DATA\s*=\s*\{/g;
    let m;
    while ((m = re.exec(text))) {
      const start = text.indexOf('{', m.index);
      if (start < 0) break;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let j = start; j < text.length; j++) {
        const ch = text.charAt(j);
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              end = j;
              break;
            }
          }
        }
      }
      if (end < 0) break;
      try {
        const obj = parseJsonKeepIds(text.slice(start, end + 1));
        if (obj && obj.loaderData && typeof obj.loaderData === 'object') return obj;
      } catch (e) {
        // 继续尝试下一个 _ROUTER_DATA 赋值
      }
      re.lastIndex = start + 1;
    }
    return null;
  }

  function findLoaderPage(rd, test) {
    const ld = rd && rd.loaderData;
    if (!ld || typeof ld !== 'object') return null;
    for (const key of Object.keys(ld)) {
      const v = ld[key];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        try {
          if (test(v)) return v;
        } catch (e) {
          // 某个 loader 数据的形状异常，不影响其他 key 的尝试
        }
      }
    }
    return null;
  }

  // ── 网络层：官网页面 ────────────────────────────────────────────────────

  async function fetchPage(path, ctx, ttlSec, allow404) {
    const req = {
      url: SITE + path,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: SITE + '/',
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
    const html = typeof res.data === 'string' ? res.data : '';
    if (!html) throw new hg.PluginError('UPSTREAM_ERROR', '站点返回空页面');
    const rd = extractRouterData(html);
    if (!rd) throw new hg.PluginError('UPSTREAM_CHANGED', '页面结构已变化');
    return { rd: rd, html: html };
  }

  // ── 图片与字段映射 ──────────────────────────────────────────────────────

  function imageRef(raw) {
    let u = trim(raw);
    if (!u) return undefined;
    u = u.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
    if (u.substring(0, 5).toLowerCase() === 'http:') u = 'https' + u.substring(4);
    if (u.indexOf('//') === 0) u = 'https:' + u;
    if (u.charAt(0) === '/') u = SITE + u;
    if (!/^https?:\/\//i.test(u)) return undefined;
    try {
      const host = new URL(u).hostname.toLowerCase();
      const isBdImg = host === 'byteimg.com' || host.slice(-12) === '.byteimg.com'
        || host === 'fqnovelpic.com' || host.slice(-15) === '.fqnovelpic.com';
      if (isBdImg && u.indexOf('/novel-pic/') >= 0) {
        let rest = u.slice(u.indexOf('/novel-pic/') + 11);
        const cut = rest.search(/[~?#]/);
        if (cut >= 0) rest = rest.slice(0, cut);
        if (rest) return 'https://p6-novel.byteimg.com/novel-pic/' + rest + '~tplv-shrink:640:0.image';
      }
    } catch (e) {
      // 保留原地址
    }
    return u;
  }

  function collectTags(out, seen, raw) {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const it of raw) {
        let name = '';
        if (typeof it === 'string') name = it;
        else if (it && typeof it === 'object') name = it.name || it.title || it.label || it.content;
        name = trim(name);
        if (name && name.length <= 30 && !seen[name]) {
          seen[name] = true;
          out.push(name);
        }
        if (out.length >= 20) break;
      }
    } else if (typeof raw === 'string') {
      const name = trim(raw);
      if (name && name.length <= 30 && !seen[name]) {
        seen[name] = true;
        out.push(name);
      }
    }
  }

  function tagsOf(src) {
    const out = [];
    const seen = {};
    collectTags(out, seen, src.tags);
    collectTags(out, seen, src.tag_links);
    collectTags(out, seen, src.tagLinks);
    collectTags(out, seen, src.tag_infos);
    collectTags(out, seen, src.category_list);
    collectTags(out, seen, src.categoryList);
    return out.length ? out : undefined;
  }

  function firstNonEmpty() {
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      if (v != null) {
        const s = trim(v);
        if (s) return s;
      }
    }
    return '';
  }

  function itemFromData(raw, opts) {
    if (!raw || typeof raw !== 'object') return null;
    let src = raw;
    if (raw.video_data && typeof raw.video_data === 'object' && !Array.isArray(raw.video_data)) {
      src = Object.assign({}, raw, raw.video_data);
    }

    let rawId = (opts && opts.id) || src.series_id || src.seriesId || src.book_id || src.id;
    const id = rawId != null ? trim(rawId) : '';
    if (!/^\d{1,30}$/.test(id)) return null;

    const title = firstNonEmpty(src.series_name, src.series_title, src.title, src.raw_book_name, src.name, src.cell_name);
    if (!title) return null;

    const item = { id: id, title: title.slice(0, 200), type: 'short', entryEpisodeId: '1' };

    const cover = imageRef(firstNonEmpty(src.series_cover, src.cover, src.cover_url, src.horiz_cover, src.posterSrc, src.poster));
    if (cover) item.cover = cover;

    const backdrop = imageRef(firstNonEmpty(src.background_cover_pc, src.background_cover, src.wide_cover));
    if (backdrop) item.backdrop = backdrop;

    const desc = firstNonEmpty(src.series_intro, src.video_desc, src.sub_title, src.description, src.abstract, src.abstract_text, src.intro);
    if (desc) item.description = desc.slice(0, 5000);

    const tags = tagsOf(src);
    if (tags) item.tags = tags;

    let score = numOf(src.rating);
    if (score == null) score = numOf(src.score);
    if (score == null) score = numText(src.scoreText);
    if (score != null && score > 0) item.score = clamp(score, 0, 10);

    let epCount = numOf(src.episode_cnt);
    if (epCount == null) epCount = numOf(src.episodeCount);
    if (epCount == null && src.series_episode_info) epCount = numOf(src.series_episode_info.episode_cnt);
    if (epCount != null && epCount > 0) item.episodeCount = Math.floor(epCount);

    let totalEp = numOf(src.total_episodes);
    if (totalEp == null) totalEp = numOf(src.totalEpisodes);
    if (totalEp == null && src.series_episode_info) totalEp = numOf(src.series_episode_info.episode_total_cnt);
    if (totalEp != null && totalEp > 0) item.totalEpisodes = Math.floor(totalEp);

    const rt = firstNonEmpty(src.episode_right_text, src.episodeRightText);
    if (rt) {
      if (rt.charAt(0) === '全' || rt.indexOf('完结') >= 0) item.status = 'finished';
      else if (rt.indexOf('更新') >= 0 || rt.indexOf('连载') >= 0) item.status = 'ongoing';
    }
    if (!item.status) {
      if (src.is_finished === true || src.isFinished === true) item.status = 'finished';
      else if (src.is_finished === false) item.status = 'ongoing';
    }
    if (rt && rt.length <= 8) item.badge = rt;
    if (!item.totalEpisodes && item.status === 'finished' && item.episodeCount) item.totalEpisodes = item.episodeCount;

    const createdSource = firstNonEmpty(src.first_visible_time, src.create_time, src.publishedAt, src.created_at);
    const created = toMs(createdSource);
    if (created != null) {
      item.publishedAt = created;
      const y = new Date(created).getFullYear();
      if (Number.isInteger(y) && y > 1900) item.year = y;
    }

    const stats = {};
    const hotObj = src.hot_score_data && typeof src.hot_score_data === 'object' ? src.hot_score_data : null;
    let hot = hotObj ? countOf(hotObj.score) : undefined;
    if (hot == null) hot = countOf(src.heatText);
    if (hot == null) hot = countOf(src.hot);
    if (hot != null && hot > 0) stats.hot = hot;

    const plays = countOf(firstNonEmpty(src.play_count, src.play_cnt, src.series_play_cnt, src.playCount));
    if (plays != null) stats.plays = plays;
    const likes = countOf(firstNonEmpty(src.series_like_count, src.like_count, src.likeText));
    if (likes != null) stats.likes = likes;
    const favs = countOf(firstNonEmpty(src.series_favorite_count, src.favorite_count, src.collect_count, src.favoriteText));
    if (favs != null) stats.favorites = favs;
    let comments = countOf(firstNonEmpty(src.comment_count, src.commentsCount));
    if (comments == null && src.reviews && typeof src.reviews === 'object') comments = countOf(src.reviews.total_count);
    if (comments != null) stats.comments = comments;
    if (Object.keys(stats).length) item.stats = stats;

    const badge = firstNonEmpty(src.badge, rt);
    if (badge) item.badge = badge.slice(0, 8);

    return item;
  }

  function mapItems(list) {
    const out = [];
    const seen = {};
    if (!Array.isArray(list)) return out;
    for (const row of list) {
      const it = itemFromData(row);
      if (!it || seen[it.id]) continue;
      seen[it.id] = true;
      out.push(it);
    }
    return out;
  }

  // ── 详情数据 ────────────────────────────────────────────────────────────

  function cleanVid(v) {
    const s = trim(v);
    if (!s) return '';
    return /^[A-Za-z0-9_-]{6,100}$/.test(s) ? s : '';
  }

  function episodesFromPage(page, sd) {
    const vids = {};
    const rawVids = Array.isArray(sd.vid_list) ? sd.vid_list : [];
    for (let i = 0; i < rawVids.length; i++) {
      const v = cleanVid(rawVids[i]);
      if (v) vids[i + 1] = v;
    }
    const sums = {};
    const rows = Array.isArray(page.episodeSummaries) ? page.episodeSummaries : [];
    for (const s of rows) {
      if (!s || typeof s !== 'object') continue;
      const n = numOf(s.episode_no);
      if (n == null || n <= 0) continue;
      if (!sums[n]) sums[n] = s;
      const v = cleanVid(s.item_id);
      if (v && !vids[n]) vids[n] = v;
    }

    let count = numOf(sd.episode_cnt);
    if (count == null) count = numOf(sd.series_episode_info && sd.series_episode_info.episode_cnt);
    if (count == null) count = numOf(sd.series_episode_info && sd.series_episode_info.episode_total_cnt);
    let maxVid = 0;
    for (const k of Object.keys(vids)) {
      const n = Number(k);
      if (n > maxVid) maxVid = n;
    }
    if (count == null || count <= 0) count = maxVid || rows.length || 1;
    count = Math.min(Math.floor(count), EPISODE_MAX);

    let accessible = numOf(sd.accessible_episode_cnt);
    if (accessible == null) accessible = Object.keys(vids).length;
    accessible = Math.floor(accessible);
    if (!(accessible >= 0)) accessible = 0;
    if (accessible > count) accessible = count;
    if (accessible === 0 && maxVid > 0) accessible = Math.min(count, maxVid);

    const episodes = [];
    for (let n = 1; n <= count; n++) {
      const e = { id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' };
      const s = sums[n];
      if (s) {
        const dur = numOf(s.duration_seconds != null ? s.duration_seconds : s.duration);
        if (dur != null && dur > 0) e.durationSec = dur;
        const th = imageRef(firstNonEmpty(s.cover_url, s.thumb, s.thumbnail));
        if (th) e.thumbnail = th;
      }
      const hasVid = !!vids[n];
      if (!hasVid || n > accessible) {
        e.locked = true;
        if (n > accessible && accessible > 0) e.lockReason = '网页游客仅可观看前 ' + accessible + ' 集';
        else e.lockReason = '暂无可播地址';
      }
      episodes.push(e);
    }
    return { episodes: episodes, count: count, accessible: accessible, vids: vids, sums: sums };
  }

  async function fetchDetailState(id, ctx) {
    const res = await fetchPage('/detail?series_id=' + encodeURIComponent(id), ctx, 120, true);
    if (!res) throw new hg.PluginError('NOT_FOUND', '内容不存在');
    const page = findLoaderPage(res.rd, (p) => p && p.seriesDetail && typeof p.seriesDetail === 'object');
    if (!page) throw new hg.PluginError('UPSTREAM_CHANGED', '详情页结构已变化');
    const sd = page.seriesDetail;
    const ep = episodesFromPage(page, sd);
    return { page: page, sd: sd, episodes: ep.episodes, count: ep.count, accessible: ep.accessible, vids: ep.vids, sums: ep.sums };
  }

  // ── 首页 / 分类 / 榜单 ──────────────────────────────────────────────────

  function categoryPage(categoryId, slug, page, ctx) {
    const path = '/category/' + encodeURIComponent(categoryId)
      + (slug ? '/' + encodeURIComponent(slug) : '')
      + (page > 1 ? '?page=' + page : '');
    return fetchPage(path, ctx, 120, true).then((res) => {
      if (!res) return { items: [], next: null };
      const cp = findLoaderPage(
        res.rd,
        (p) => Array.isArray(p.recommendList) || !!(p.categoryData && Array.isArray(p.categoryData.recommendList)),
      );
      if (!cp) throw new hg.PluginError('UPSTREAM_CHANGED', '分类页结构已变化');
      const list = Array.isArray(cp.recommendList)
        ? cp.recommendList
        : (cp.categoryData && cp.categoryData.recommendList) || [];
      const items = mapItems(list);
      const pg = cp.pagination && typeof cp.pagination === 'object' ? cp.pagination : null;
      const totalPages = pg ? numOf(pg.totalPages) : undefined;
      const pageNum = pg ? numOf(pg.pageNum) : undefined;
      const cur = pageNum != null && pageNum > 0 ? pageNum : page;
      const out = { items: items, next: totalPages != null && cur < totalPages ? cursorOf(cur + 1) : null };
      const total = pg ? numOf(pg.total) : undefined;
      if (total != null) out.total = total;
      return out;
    });
  }

  function rankPage(route, page, ctx) {
    const path = '/rank/' + encodeURIComponent(route) + (page > 1 ? '?page=' + page : '');
    return fetchPage(path, ctx, 120, true).then((res) => {
      if (!res) return { items: [], next: null };
      const rp = findLoaderPage(res.rd, (p) => p && p.content && Array.isArray(p.content.rankList));
      if (!rp) throw new hg.PluginError('UPSTREAM_CHANGED', '榜单页结构已变化');
      const list = rp.content.rankList;
      const items = [];
      const seen = {};
      for (const row of list) {
        const it = itemFromData(row);
        if (!it || seen[it.id]) continue;
        seen[it.id] = true;
        const rank = numOf(row.rank);
        if (rank != null && rank > 0) it.badge = ('#' + Math.floor(rank)).slice(0, 8);
        items.push(it);
      }
      const pg = rp.content.pagination && typeof rp.content.pagination === 'object' ? rp.content.pagination : null;
      const totalPages = pg ? numOf(pg.totalPages) : undefined;
      const pageNum = pg ? numOf(pg.pageNum) : undefined;
      const cur = pageNum != null && pageNum > 0 ? pageNum : page;
      const out = { items: items, next: totalPages != null && cur < totalPages ? cursorOf(cur + 1) : null };
      const total = pg ? numOf(pg.total) : undefined;
      if (total != null) out.total = total;
      return out;
    });
  }

  function buildHomeSections(page) {
    const sections = [];
    const banners = Array.isArray(page.bannerList) && page.bannerList.length
      ? page.bannerList
      : (Array.isArray(page.mBannerList) ? page.mBannerList : []);
    const bannerItems = [];
    const seenBanner = {};
    for (const row of banners) {
      const it = itemFromData(row);
      if (!it || seenBanner[it.id]) continue;
      seenBanner[it.id] = true;
      bannerItems.push(it);
      if (bannerItems.length >= 8) break;
    }
    if (bannerItems.length) {
      sections.push({
        id: 'banner',
        title: '热门推荐',
        layout: 'banner',
        imageAspect: 'landscape',
        items: bannerItems,
        more: false,
      });
    }

    const tabs = Array.isArray(page.homeSections) ? page.homeSections : [];
    let idx = 0;
    for (const tab of tabs) {
      if (!tab || typeof tab !== 'object') continue;
      const items = mapItems(tab.video_list);
      if (!items.length) continue;
      const t = trim(tab.tab_type);
      const id = t ? 'home-' + t : 'home-tab-' + idx;
      sections.push({
        id: id,
        title: trim(tab.tab_name) || '精选',
        layout: 'row',
        imageAspect: 'portrait',
        items: items,
        more: !!HOME_SECTION_SOURCES[id],
      });
      idx++;
    }
    return sections;
  }

  async function getSections(params, ctx) {
    let lastErr = null;
    try {
      const res = await fetchPage('/', ctx, 300, false);
      const home = findLoaderPage(
        res.rd,
        (p) => Array.isArray(p.homeSections) || Array.isArray(p.bannerList) || Array.isArray(p.mBannerList),
      );
      if (home) {
        const sections = buildHomeSections(home);
        if (sections.length) return { items: sections, next: null };
      }
      lastErr = new hg.PluginError('UPSTREAM_CHANGED', '首页没有可识别的分区');
    } catch (e) {
      if (isControlError(e)) throw e;
      lastErr = e;
    }

    // 官网首页不可用/改版时的兜底：真人剧分类页
    try {
      const fb = await categoryPage('real-drama', '', 1, ctx);
      if (fb.items.length) {
        return {
          items: [{
            id: 'home-human',
            title: '真人剧',
            layout: 'row',
            imageAspect: 'portrait',
            items: fb.items,
            more: true,
          }],
          next: null,
        };
      }
    } catch (e) {
      if (isControlError(e)) throw e;
      if (!lastErr) lastErr = e;
    }
    if (lastErr) throw lastErr;
    fail('UPSTREAM_CHANGED', '首页结构已变化');
  }

  async function listSection(params, ctx) {
    const sid = trim(params && params.sectionId);
    const page = pageOf(params && params.cursor);
    const src = HOME_SECTION_SOURCES[sid];
    if (!src) fail('NOT_FOUND', '未知分区');
    if (src.kind === 'rank') return rankPage(src.route, page, ctx);
    return categoryPage(src.id, '', page, ctx);
  }

  // ── 分类能力 ────────────────────────────────────────────────────────────

  function getCategories() {
    const out = [];
    for (const c of CATEGORIES) out.push({ id: c.id, label: c.label });
    out.push({
      id: 'rank',
      label: '排行榜',
      children: RANKS.map((r) => ({ id: r.id, label: r.label })),
    });
    return out;
  }

  async function getFilters(params, ctx) {
    const id = trim(params && params.categoryId);
    let ok = false;
    for (const c of CATEGORIES) if (c.id === id) ok = true;
    if (!ok) return {};
    try {
      const res = await fetchPage('/category/' + encodeURIComponent(id), ctx, 3600, true);
      if (!res) return {};
      const cp = findLoaderPage(
        res.rd,
        (p) => Array.isArray(p.selectorList) || Array.isArray(p.recommendList),
      );
      if (!cp || !Array.isArray(cp.selectorList) || !cp.selectorList.length) return {};
      const row = cp.selectorList[0];
      if (!row || typeof row !== 'object') return {};
      const options = [{ id: 'all', label: '全部' }];
      const seen = { all: true };
      const items = Array.isArray(row.items) ? row.items : [];
      for (const it of items) {
        const slug = trim(it && it.selector_item_id);
        const label = trim(it && it.show_name);
        if (!slug || !label || seen[slug]) continue;
        seen[slug] = true;
        options.push({ id: slug, label: label.slice(0, 80) });
      }
      if (options.length <= 1) return {};
      return {
        filters: [{
          id: 'tag',
          label: trim(row.row_name) || '分类',
          options: options,
          multiple: false,
        }],
      };
    } catch (e) {
      if (isControlError(e)) throw e;
      return {};
    }
  }

  function selectedFilterSlug(params) {
    const f = params && params.filters;
    if (!f || typeof f !== 'object') return '';
    for (const key of Object.keys(f)) {
      const v = f[key];
      if (Array.isArray(v)) {
        for (const x of v) {
          const s = trim(x);
          if (s && s !== 'all') return s;
        }
      } else {
        const s = trim(v);
        if (s && s !== 'all') return s;
      }
    }
    return '';
  }

  async function catalogList(params, ctx) {
    let id = trim(params && params.categoryId);
    const page = pageOf(params && params.cursor);
    if (id.indexOf('rank:') === 0) return rankPage(id.slice(5), page, ctx);
    if (id === 'rank') return rankPage('hot-drama', page, ctx);
    let known = false;
    for (const c of CATEGORIES) if (c.id === id) known = true;
    if (!known) return { items: [], next: null };
    const slug = selectedFilterSlug(params);
    return categoryPage(id, slug, page, ctx);
  }

  // ── 搜索 ────────────────────────────────────────────────────────────────

  function searchCursorOf(cursor, q) {
    if (!cursor) return null;
    try {
      const c = JSON.parse(String(cursor));
      if (c && c.v === 1 && c.q === q) return c;
    } catch (e) {
      // 非法游标按第一页处理
    }
    return null;
  }

  async function searchBackend(q, offset, searchId, passback, ctx) {
    const query = { q: q, tab: '11', offset: String(offset || 0) };
    if (searchId) query.search_id = searchId;
    if (passback) query.passback = passback;
    const res = await hg.http.fetch({
      url: SEARCH_RELAY + '/search',
      query: query,
      headers: { Accept: 'application/json, text/plain, */*', 'User-Agent': UA },
      responseType: 'text',
      signal: ctx && ctx.signal,
      timeoutMs: budget(ctx, 15000),
      maxBytes: MAX_JSON_BYTES,
      retry: 1,
    });
    if (!res) throw new hg.PluginError('UPSTREAM_ERROR', '搜索服务没有响应');
    if (!res.ok) throw httpError(res.status, res.headers);
    const text = typeof res.data === 'string' ? res.data : '';
    if (!text) throw new hg.PluginError('UPSTREAM_ERROR', '搜索服务返回空响应');
    let body;
    try {
      body = parseJsonKeepIds(text);
    } catch (e) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '搜索服务返回结构异常');
    }
    if (!body || typeof body !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '搜索服务返回结构异常');
    if (body.ok !== true) throw new hg.PluginError('UPSTREAM_ERROR', trim(body.error) || '搜索服务暂不可用');
    if (!Array.isArray(body.items)) throw new hg.PluginError('UPSTREAM_CHANGED', '搜索服务返回结果结构异常');
    return body;
  }

  function searchPageData(q, data) {
    const items = mapItems(data.items).slice(0, 100);
    const nextOffset = trim(data.next_offset);
    const searchId = trim(data.search_id);
    const passback = trim(data.passback);
    let next = null;
    if (data.has_more === true && (nextOffset || searchId)) {
      next = JSON.stringify({ v: 1, q: q, o: nextOffset, s: searchId, p: passback });
    }
    const out = { items: items, next: next };
    const total = numOf(data.total);
    if (total != null) out.total = total;
    return out;
  }

  async function fetchSuggestRaw(q, count, ctx) {
    const res = await hg.http.fetch({
      url: SITE + '/incent_resource/suggestion',
      query: { app_id: '8662', query: q, count: String(count) },
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': UA,
        Referer: SITE + '/',
      },
      responseType: 'text',
      signal: ctx && ctx.signal,
      timeoutMs: budget(ctx, 8000),
      maxBytes: MAX_JSON_BYTES,
      retry: 1,
      cache: { ttlSec: 60, staleIfErrorSec: 120 },
    });
    if (!res) throw new hg.PluginError('UPSTREAM_ERROR', '联想词接口没有响应');
    if (!res.ok) throw httpError(res.status, res.headers);
    const text = typeof res.data === 'string' ? res.data : '';
    if (!text) throw new hg.PluginError('UPSTREAM_ERROR', '联想词接口返回空响应');
    let body;
    try {
      body = parseJsonKeepIds(text);
    } catch (e) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '联想词接口返回结构异常');
    }
    if (!body || typeof body !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '联想词接口返回结构异常');
    return body;
  }

  function showItemsFromSuggestions(body) {
    const list = Array.isArray(body && body.suggest_list) ? body.suggest_list : [];
    const out = [];
    const seen = {};
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const vd = entry.video_data;
      if (!vd || typeof vd !== 'object' || Array.isArray(vd)) continue;
      const kw = trim(entry.keyword);
      const idOverride = /^\d{1,30}$/.test(kw) ? kw : undefined;
      // 传整条 entry：itemFromData 会合并 video_data，并保留 name 作为标题兜底
      const item = itemFromData(entry, idOverride ? { id: idOverride } : undefined);
      if (!item || seen[item.id]) continue;
      seen[item.id] = true;
      out.push(item);
      if (out.length >= 100) break;
    }
    return out;
  }

  async function search(params, ctx) {
    const q = trim(params && params.query);
    if (!q) return { items: [], next: null };
    const cur = searchCursorOf(params && params.cursor, q);

    if (cur) {
      // 第二页起只走后台游标；后端失败不退回第一页（避免重复与乱序）
      const data = await searchBackend(q, trim(cur.o) || '0', trim(cur.s), trim(cur.p), ctx);
      return searchPageData(q, data);
    }

    let firstErr = null;
    try {
      const data = await searchBackend(q, '0', '', '', ctx);
      return searchPageData(q, data);
    } catch (e) {
      if (isControlError(e)) throw e;
      firstErr = e;
    }

    // 后台不可用：第一页退回官网联想词（只取带 video_data 的剧集项）
    try {
      const body = await fetchSuggestRaw(q, 20, ctx);
      return { items: showItemsFromSuggestions(body), next: null };
    } catch (e) {
      if (isControlError(e)) throw e;
      throw firstErr || e;
    }
  }

  async function suggest(params, ctx) {
    const q = trim(params && params.query);
    if (!q) return [];
    try {
      const body = await fetchSuggestRaw(q, 10, ctx);
      const list = Array.isArray(body && body.suggest_list) ? body.suggest_list : [];
      const out = [];
      const seen = {};
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        let name = trim(entry.name);
        if (!name && Array.isArray(entry.display_words)) name = trim(entry.display_words[0]);
        if (!name || seen[name]) continue;
        seen[name] = true;
        out.push(name.slice(0, 200));
        if (out.length >= 10) break;
      }
      return out;
    } catch (e) {
      if (isControlError(e)) throw e;
      return [];
    }
  }

  // ── 媒体能力 ────────────────────────────────────────────────────────────

  async function getDetail(params, ctx) {
    const id = trim(params && params.id);
    if (!/^\d{1,30}$/.test(id)) fail('INVALID_ARGUMENT', '缺少作品 ID');
    const st = await fetchDetailState(id, ctx);
    const page = st.page;
    const sd = st.sd;

    const merged = Object.assign({}, sd, page.seriesSocialInfo && typeof page.seriesSocialInfo === 'object' ? page.seriesSocialInfo : {});
    let detail = itemFromData(merged);
    if (!detail) detail = { id: id, title: '红果短剧 ' + id, type: 'short' };

    detail.entryEpisodeId = '1';
    detail.episodeCount = st.count;
    let totalDeclared = numOf(sd.series_episode_info && sd.series_episode_info.episode_total_cnt);
    if (totalDeclared == null) totalDeclared = numOf(sd.total_episodes);
    if (totalDeclared == null) totalDeclared = numOf(sd.series_episode_info && sd.series_episode_info.episode_cnt);
    if (totalDeclared == null) totalDeclared = st.count;
    detail.totalEpisodes = Math.max(st.count, Math.floor(totalDeclared));
    detail.playlists = [{ id: 'main', label: '正片', kind: 'main', episodes: st.episodes }];

    const people = [];
    const seenPeople = {};
    const celebs = Array.isArray(sd.celebrities) ? sd.celebrities : [];
    for (const c of celebs) {
      if (!c || typeof c !== 'object' || c.is_label === true) continue;
      const name = trim(c.nickname || c.name);
      if (!name || seenPeople[name]) continue;
      seenPeople[name] = true;
      const p = { name: name.slice(0, 100) };
      const role = trim(c.sub_title || c.role);
      if (role) p.role = role.slice(0, 100);
      const avatar = imageRef(c.avatar);
      if (avatar) p.avatar = avatar;
      people.push(p);
      if (people.length >= 50) break;
    }
    if (people.length) detail.people = people;

    return detail;
  }

  function playbackFromVid(vid, mediaId) {
    const v = cleanVid(vid);
    if (!v) fail('CONTENT_LOCKED', '这一集没有可用的播放地址');
    return {
      streams: [{
        url: 'https://hongguoduanju.com/video/public/' + encodeURIComponent(v) + '/360p.mp4',
        kind: 'media',
        format: 'progressive',
        label: '360P',
      }],
    };
  }

  async function resolvePlayback(params, ctx) {
    const mediaId = trim(params && params.mediaId);
    const episodeId = trim(params && params.episodeId);
    if (!/^\d{1,30}$/.test(mediaId)) fail('INVALID_ARGUMENT', '缺少作品 ID');
    if (!episodeId) fail('INVALID_ARGUMENT', '缺少分集 ID');

    // 允许宿主/链接解析器直接传入 vid（例如 player/{series_id}/{vid} 被其他入口映射过来）
    if (!/^\d{1,7}$/.test(episodeId)) {
      if (/^[A-Za-z0-9_-]{6,100}$/.test(episodeId)) return playbackFromVid(episodeId, mediaId);
      fail('INVALID_ARGUMENT', '分集 ID 无效');
    }

    const n = Number(episodeId);
    if (!Number.isFinite(n) || n < 1) fail('INVALID_ARGUMENT', '分集 ID 无效');
    const st = await fetchDetailState(mediaId, ctx);
    if (n > st.count) fail('NOT_FOUND', '没有这一集');
    if (n > st.accessible) {
      if (st.accessible > 0) fail('CONTENT_LOCKED', '网页游客仅可观看前 ' + st.accessible + ' 集');
      fail('CONTENT_LOCKED', '这一集暂无可播地址');
    }
    const vid = st.vids[n];
    if (!vid) fail('CONTENT_LOCKED', '这一集暂无可播地址');
    return playbackFromVid(vid, mediaId);
  }

  async function commentsList(params, ctx) {
    const target = params && params.target;
    if (!target || target.kind !== 'media') fail('UNSUPPORTED', '仅支持作品评论');
    const mediaId = trim(target.mediaId);
    if (!/^\d{1,30}$/.test(mediaId)) fail('INVALID_ARGUMENT', '缺少作品 ID');
    const eid = trim(target.episodeId) || '1';
    let vid = '';
    if (/^\d{1,7}$/.test(eid)) {
      const n = Number(eid);
      if (!Number.isFinite(n) || n < 1) fail('INVALID_ARGUMENT', '分集 ID 无效');
      const st = await fetchDetailState(mediaId, ctx);
      if (n > st.count) fail('NOT_FOUND', '没有这一集');
      vid = st.vids[n] || '';
    } else if (/^[A-Za-z0-9_-]{6,100}$/.test(eid)) {
      vid = eid;
    } else {
      fail('INVALID_ARGUMENT', '分集 ID 无效');
    }
    if (!vid) return { items: [], next: null };

    const res = await fetchPage('/player/' + encodeURIComponent(mediaId) + '/' + encodeURIComponent(vid), ctx, 120, true);
    if (!res) return { items: [], next: null };
    const page = findLoaderPage(res.rd, (p) => p && p.episodeSocialInfo && typeof p.episodeSocialInfo === 'object');
    if (!page) return { items: [], next: null };
    const reviews = page.episodeSocialInfo.reviews && typeof page.episodeSocialInfo.reviews === 'object'
      ? page.episodeSocialInfo.reviews
      : null;
    const rows = reviews && Array.isArray(reviews.reviews) ? reviews.reviews : [];
    const items = [];
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const id = trim(r.review_id != null ? r.review_id : r.id);
      const text = trim(r.content || r.text);
      if (!id || !text) continue;
      const author = { name: trim(r.user_name || r.nickname) || '匿名' };
      const avatar = imageRef(r.user_avatar || r.avatar);
      if (avatar) author.avatar = avatar;
      const c = { id: id, author: author, text: text.slice(0, 5000) };
      const created = toMs(r.create_time != null ? r.create_time : r.created_at);
      if (created != null) c.createdAt = created;
      const likes = numOf(r.digg_count != null ? r.digg_count : r.like_count);
      if (likes != null) c.likes = likes;
      items.push(c);
      if (items.length >= 100) break;
    }
    return { items: items, next: null };
  }

  function matchUrl(params) {
    let u;
    try {
      u = new URL(norm(params && params.url));
    } catch (e) {
      return null;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'hongguoduanju.com' && host.slice(-18) !== '.hongguoduanju.com') return null;
    if (u.pathname === '/detail' || u.pathname === '/detail/') {
      const id = trim(u.searchParams.get('series_id') || u.searchParams.get('seriesId') || u.searchParams.get('id'));
      return /^\d{1,30}$/.test(id) ? { mediaId: id } : null;
    }
    const p = u.pathname.match(/^\/player\/(\d{1,30})(?:\/[^/]*)?\/?$/);
    if (p) return { mediaId: p[1] };
    const s = u.pathname.match(/^\/series\/(\d{1,30})\/?$/);
    if (s) return { mediaId: s[1] };
    return null;
  }

  // ── 能力注册 ────────────────────────────────────────────────────────────

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '红果短剧', url: SITE }];
      },
    },

    home: {
      getSections: getSections,
      listSection: listSection,
    },

    feed: {
      async list(params, ctx) {
        return rankPage('hot-drama', pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      getCategories: getCategories,
      getFilters: getFilters,
      list: catalogList,
    },

    search: {
      search: search,
      suggest: suggest,
      trending() {
        return TRENDING.slice();
      },
    },

    media: {
      getDetail: getDetail,
      resolvePlayback: resolvePlayback,
      matchUrl: matchUrl,
    },

    comments: {
      list: commentsList,
    },
  };
}
