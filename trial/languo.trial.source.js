export const meta = {
  id: 'languo.trial.source',
  name: '蓝果短剧（1天体验）',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description: '蓝果短剧 1 天体验版：远端签名授权，授权文件到期后所有内容接口直接拒绝并提示联系客服（微信 FPv0521）。仅用于试用发放，正式发卡请用中转版。',
  author: 'local',
  mature: true,
  // 只用于「粘贴链接选插件」；图床与播放 CDN 不参与匹配
  linkDomains: ['languodrama.com', 'www.languodrama.com', 'languo.ai', 'www.languo.ai'],
  defaultHeaders: {
    Referer: 'https://languodrama.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 30 },
};

const SITE = 'https://languodrama.com';
// 站点 <meta name="ll-api-base"> 指向的 JSON 接口；列表页仍是服务端渲染，详情与播放走这里
const API = 'https://api1.languotv.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 站点图床（pic.*）把图片整体做 AES-128-CBC 加密再下发，前端 crypto-image-protocol.js 解密；
// key/iv 是 16 字节 ASCII，宿主接口要 Base64。与同门站点共用同一套图床协议。
const IMAGE_KEY_ASCII = 'f5d965df75336270';
const IMAGE_IV_ASCII = '97b60394abc2fbe1';
const IMAGE_HOSTS = ['pic.qnlycc.cn', 'pic.drleao.cn', 'pic.eanfog.cn', 'pic.zdmhyg.cn', 'pic.tuafjz.cn'];

const DRAMA_TAGS = [
  { slug: 'ai-drama', label: 'AI短剧' },
  { slug: 'live-action', label: '真人短剧' },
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

const TRENDING = ['都市', '校园', 'AI短剧', '悬疑', '古风', '肌肉男', '熊男', '原创'];

const INITIAL_RE = /<script id="videoInitialData"[^>]*>([\s\S]*?)<\/script>/i;
const VIDEO_HREF_RE = /\/video\/(\d+)\//;

// 到期/异常时给客户看的联系方式
const SUPPORT = '客服微信 FPv0521';

// ── 授权 ───────────────────────────────────────────────────────────────────
// mode: 'local'  = 只认下面这个固定到期日（最简单，发给谁都是同一个日子）
//       'remote' = 拉 url 上的授权文件，用 secret 验签，按 key 给每台/每人单独到期日
const LICENSE = {
  mode: 'remote',
  plan: '1天体验',
  // local 模式：到期后所有内容接口直接报错。格式随意，能被 Date.parse 解析即可
  expiresAt: '2099-01-01T00:00:00+08:00', // remote 模式下只作兜底，实际看授权文件里的 expiresAt
  // remote 模式：静态托管的授权 JSON，形如
  // { "key": "CUSTOMER-0001", "plan": "1年", "expiresAt": 1800000000000, "sig": "…" }
  url: 'https://raw.githubusercontent.com/liming1s/languo-hghub/main/trial/license.json', // ← 改成你的授权文件地址
  key: 'LG-TRIAL-0001',
  secret: 'lg-trial-fpv0521-2f9c41d7',
  cacheSec: 600,
};

// 纯 JS SHA-256 / HMAC-SHA256：宿主 JS 引擎不一定有 crypto 或 TextEncoder
const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const c2 = str.charCodeAt(++i);
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

const rotr32 = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

function sha256(bytes) {
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const msg = bytes.slice();
  const lenHi = Math.floor((msg.length * 8) / 0x100000000);
  const lenLo = (msg.length * 8) >>> 0;
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  msg.push((lenHi >>> 24) & 0xff, (lenHi >>> 16) & 0xff, (lenHi >>> 8) & 0xff, lenHi & 0xff);
  msg.push((lenLo >>> 24) & 0xff, (lenLo >>> 16) & 0xff, (lenLo >>> 8) & 0xff, lenLo & 0xff);

  const w = new Array(64);
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = (msg[off + i * 4] << 24) | (msg[off + i * 4 + 1] << 16) | (msg[off + i * 4 + 2] << 8) | msg[off + i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) | 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }

  const out = [];
  for (let i = 0; i < 8; i++) out.push((h[i] >>> 24) & 0xff, (h[i] >>> 16) & 0xff, (h[i] >>> 8) & 0xff, h[i] & 0xff);
  return out;
}

function hmacSha256(keyStr, msgStr) {
  let key = utf8Bytes(keyStr);
  if (key.length > 64) key = sha256(key);
  while (key.length < 64) key.push(0);
  const inner = [];
  const outer = [];
  for (let i = 0; i < 64; i++) {
    inner.push(key[i] ^ 0x36);
    outer.push(key[i] ^ 0x5c);
  }
  return sha256(outer.concat(sha256(inner.concat(utf8Bytes(msgStr)))));
}

function hexOf(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return s;
}

function licenseSign(key, payload) {
  return hexOf(hmacSha256(key, payload));
}

export default function (hg) {
  // ---- 授权守卫 ------------------------------------------------------------

  let licenseCache = null;

  function stampTime(ms) {
    const d = new Date(ms);
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function denied(code, message) {
    throw new hg.PluginError(code, message);
  }

  function checkLocalLicense() {
    const expireAt = Date.parse(LICENSE.expiresAt);
    if (!Number.isFinite(expireAt)) denied('LICENSE_INVALID', '授权配置里的到期时间无效：' + LICENSE.expiresAt);
    if (Date.now() >= expireAt) {
      denied('LICENSE_EXPIRED', '授权已到期（' + stampTime(expireAt) + '），续期请联系 ' + SUPPORT);
    }
  }

  async function checkRemoteLicense(ctx) {
    const now = Date.now();
    if (licenseCache && now - licenseCache.verifiedAt < LICENSE.cacheSec * 1000 && now + licenseCache.skew < licenseCache.expireAt) return;

    let doc = null;
    try {
      const res = await hg.http.fetch({
        url: LICENSE.url,
        headers: { Accept: 'application/json', 'User-Agent': UA },
        responseType: 'json',
        signal: ctx && ctx.signal,
        timeoutMs: 12000,
        retry: 1,
        cache: { ttlSec: 60, staleIfErrorSec: 600 },
      });
      if (!res || !res.ok) denied('LICENSE_UNAVAILABLE', '授权服务暂时不可用（HTTP ' + (res ? res.status : 0) + '），稍后重试；急用请联系 ' + SUPPORT);
      doc = res.data;
    } catch (err) {
      if (err && err.code) throw err;
      denied('LICENSE_UNAVAILABLE', '连不上授权服务，请检查网络后重试；急用请联系 ' + SUPPORT);
    }
    if (!doc || typeof doc !== 'object') denied('LICENSE_INVALID', '授权文件格式不对');

    const expireAt = Number(doc.expiresAt);
    const serverNow = Number(doc.serverNow);
    // 签名覆盖四段：改到期日、改 key、改服务器时间都会让签名失效
    const payload = String(doc.key) + '|' + String(doc.expiresAt) + '|' + String(doc.plan || '') + '|' + String(doc.serverNow == null ? '' : doc.serverNow);
    const expect = licenseSign(LICENSE.secret, payload);
    if (String(doc.key) !== LICENSE.key || String(doc.sig || '').toLowerCase() !== expect) {
      denied('LICENSE_INVALID', '授权文件与本插件不匹配（key 或签名错误），请联系 ' + SUPPORT + ' 重新获取');
    }
    if (!Number.isFinite(expireAt)) denied('LICENSE_INVALID', '授权文件里的到期时间无效');

    // 用授权服务的时间校正本机时钟：把系统时间调回过去也没用
    const skew = Number.isFinite(serverNow) && serverNow > 0 ? serverNow - now : 0;
    if (now + skew >= expireAt) {
      denied('LICENSE_EXPIRED', '授权已到期（' + stampTime(expireAt) + '），续期请联系 ' + SUPPORT);
    }
    licenseCache = { verifiedAt: now, expireAt: expireAt, skew: skew };
  }

  async function guard(ctx) {
    if (LICENSE.mode === 'remote') return checkRemoteLicense(ctx);
    return checkLocalLicense();
  }

  // ---- 基础工具 ------------------------------------------------------------

  const norm = (s) => (typeof s === 'string' ? s : '');
  const trim = (s) => norm(s).replace(/\s+/g, ' ').trim();
  const numOf = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const firstNum = (s) => {
    const m = norm(s).match(/(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : NaN;
  };
  const pageOf = (cursor) => {
    const n = parseInt(cursor, 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  };
  const sizeOf = (limit) => {
    const n = parseInt(limit, 10);
    if (!Number.isFinite(n) || n <= 0) return 20;
    return Math.min(n, 50);
  };

  function origin() {
    const cur = hg.endpoint && hg.endpoint.current;
    if (cur && typeof cur.url === 'string' && cur.url) return cur.url.replace(/\/$/, '');
    return SITE;
  }

  function fail(code, message) {
    throw new hg.PluginError(code, message);
  }

  function absUrl(path) {
    const p = norm(path);
    if (!p) return '';
    if (/^https?:\/\//i.test(p)) return p;
    return origin() + (p.charAt(0) === '/' ? p : '/' + p);
  }

  function textOf(node) {
    return node ? trim(node.text()) : '';
  }

  function toMs(value) {
    const raw = norm(value).trim();
    if (!raw) return undefined;
    if (/^\d{9,13}$/.test(raw)) {
      const n = Number(raw);
      return n > 1e12 ? n : n * 1000;
    }
    const ms = Date.parse(raw.replace(' ', 'T'));
    return Number.isFinite(ms) ? ms : undefined;
  }

  // 播放与封面 auth_key 第一段是签名签发秒数；CDN 按窗口放行，留 60 秒余量
  function authExpiryOf(url) {
    const m = norm(url).match(/[?&]auth_key=(\d{9,})-/);
    if (!m) return null;
    const ts = Number(m[1]);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return ts * 1000 + 10 * 60 * 1000 - 60 * 1000;
  }

  // 图床不校验 auth_key，剥掉后封面地址不会随时间过期
  function stripAuthKey(url) {
    const raw = norm(url);
    if (raw.indexOf('auth_key=') < 0) return raw;
    const q = raw.indexOf('?');
    if (q < 0) return raw;
    const head = raw.slice(0, q);
    const kept = raw.slice(q + 1).split('&').filter((kv) => kv && kv.indexOf('auth_key=') !== 0);
    return kept.length ? head + '?' + kept.join('&') : head;
  }

  // ---- 封面：站点图床要解密 ------------------------------------------------

  let imageCrypto = null;

  function imageCryptoParams() {
    if (!imageCrypto) {
      imageCrypto = {
        key: hg.codec.base64Encode(IMAGE_KEY_ASCII),
        iv: hg.codec.base64Encode(IMAGE_IV_ASCII),
      };
    }
    return imageCrypto;
  }

  function isImageHost(host) {
    const h = String(host || '').toLowerCase();
    if (h.indexOf('pic.') === 0) return true;
    for (let i = 0; i < IMAGE_HOSTS.length; i++) if (IMAGE_HOSTS[i] === h) return true;
    return false;
  }

  function coverRef(raw) {
    let url = norm(raw).split('#')[0].trim();
    if (!url || !/^https?:\/\//i.test(url)) return undefined;
    if (/cover-placeholder/i.test(url)) return undefined;
    if (/^http:\/\//i.test(url)) url = url.replace(/^http:\/\//i, 'https://');
    url = stripAuthKey(url);

    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (err) {
      return url;
    }
    if (!isImageHost(host)) return url;
    try {
      const c = imageCryptoParams();
      return { url: url, transform: { type: 'aes-cbc', key: c.key, iv: c.iv, padding: 'none' } };
    } catch (err) {
      // 宿主没有 codec 时退回裸地址，至少不会整条崩掉
      return url;
    }
  }

  // ---- 网络 ----------------------------------------------------------------

  async function fetchText(url, ctx, ttlSec) {
    const req = {
      url: absUrl(url),
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': UA,
        Referer: origin() + '/',
      },
      signal: ctx && ctx.signal,
      timeoutMs: 15000,
      retry: 1,
    };
    if (ttlSec) req.cache = { ttlSec: ttlSec, staleIfErrorSec: 3600 };
    const res = await hg.http.fetch(req);
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      if (status === 404) fail('NOT_FOUND', '内容不存在');
      fail('UPSTREAM_ERROR', '站点暂时不可用（HTTP ' + status + '）');
    }
    return res.data;
  }

  async function fetchDoc(url, ctx, ttlSec) {
    return hg.html.parse(await fetchText(url, ctx, ttlSec));
  }

  async function api(path, ctx, ttlSec) {
    const req = {
      url: API + path,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': UA,
        Referer: origin() + '/',
        Origin: origin(),
      },
      responseType: 'json',
      signal: ctx && ctx.signal,
      timeoutMs: 15000,
      retry: 1,
    };
    if (ttlSec) req.cache = { ttlSec: ttlSec, staleIfErrorSec: 3600 };
    const res = await hg.http.fetch(req);
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      if (status === 404) fail('NOT_FOUND', '内容不存在');
      fail('UPSTREAM_ERROR', '接口暂时不可用（HTTP ' + status + '）');
    }
    const body = res.data;
    if (!body || typeof body !== 'object') fail('UPSTREAM_CHANGED', '接口返回结构已变化');
    if (body.status !== 1) {
      const msg = typeof body.msg === 'string' ? body.msg : '';
      if (msg.indexOf('不存在') >= 0) fail('NOT_FOUND', msg || '内容不存在');
      fail('UPSTREAM_ERROR', msg || '接口返回失败');
    }
    return body.data;
  }

  // ---- 解析：卡片 ----------------------------------------------------------

  function mediaItemFromCard(card) {
    const a = card.first('a.ll-card__body') || card.first('a');
    if (!a) return null;
    const m = norm(a.attr('href')).match(VIDEO_HREF_RE);
    if (!m) return null;

    const img = card.first('img');
    let title = textOf(card.first('h3'));
    if (!title && img) title = trim(img.attr('alt'));
    if (!title) return null;

    const item = { id: m[1], title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' };

    const cover = coverRef(img ? img.attr('data-src') || img.attr('src') : '');
    if (cover) item.cover = cover;

    const score = firstNum(textOf(card.first('.ll-card__score')));
    if (Number.isFinite(score) && score > 0) item.score = score;

    const epText = textOf(card.first('.ll-card__ep'));
    const epNum = firstNum(epText);
    if (Number.isFinite(epNum) && epNum > 0) {
      item.episodeCount = epNum;
      item.totalEpisodes = epNum;
    }

    const badge = textOf(card.first('.ll-badge'));
    if (badge && badge.length <= 6) item.badge = badge;

    const tags = [];
    for (const t of card.select('.ll-card__tags a')) {
      const name = textOf(t);
      if (name && name.length <= 20 && tags.indexOf(name) < 0) tags.push(name);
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

  // ---- 解析：榜单 ----------------------------------------------------------

  function rankItemsOf(board) {
    const out = [];
    const seen = {};
    for (const li of board.select('li.llb-rank-item')) {
      const a = li.first('a.llb-rank-item__main');
      if (!a) continue;
      const m = norm(a.attr('href')).match(VIDEO_HREF_RE);
      if (!m || seen[m[1]]) continue;
      const title = textOf(a);
      if (!title) continue;
      seen[m[1]] = true;

      const item = { id: m[1], title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' };

      const img = li.first('img');
      const cover = coverRef(img ? img.attr('data-src') || img.attr('src') : '');
      if (cover) item.cover = cover;

      const score = firstNum(textOf(li.first('.llb-rank-score')));
      if (Number.isFinite(score) && score > 0) item.score = score;

      const epNum = firstNum(textOf(li.first('.llb-rank-poster small')));
      if (Number.isFinite(epNum) && epNum > 0) {
        item.episodeCount = epNum;
        item.totalEpisodes = epNum;
      }

      const tags = [];
      for (const t of li.select('.llb-rank-tags a')) {
        const name = textOf(t);
        if (name && name.length <= 20 && tags.indexOf(name) < 0) tags.push(name);
        if (tags.length >= 20) break;
      }
      if (tags.length) item.tags = tags;

      item.badge = '#' + (out.length + 1);
      out.push(item);
    }
    return out;
  }

  // ---- 解析：分页 ----------------------------------------------------------

  function hasNextPage(doc, page) {
    const want = new RegExp('/' + (page + 1) + '/$');
    for (const a of doc.select('nav.ll-pager a')) {
      const href = norm(a.attr('href'));
      if (href && want.test(href)) return true;
    }
    return false;
  }

  function listResult(doc, page, limit) {
    const items = cardsOf(doc, limit);
    const next = hasNextPage(doc, page) || (items.length >= 20 && page < 500) ? String(page + 1) : null;
    return { items: items, next: next };
  }

  // ---- 解析：接口数据 ------------------------------------------------------

  function tagsOf(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (const t of raw) {
      const name = trim(typeof t === 'string' ? t : t && (t.name || t.title));
      if (name && name.length <= 20 && out.indexOf(name) < 0) out.push(name);
      if (out.length >= 20) break;
    }
    return out.length ? out : undefined;
  }

  function detailItemOf(data, fallbackId) {
    const id = data.id != null ? String(data.id) : fallbackId;
    const title = trim(data.title);
    if (!id || !title) return null;

    const item = { id: id, title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' };

    const cover = coverRef(data.cover || data.cover_full);
    if (cover) item.cover = cover;

    if (data.description) item.description = trim(data.description);

    const tags = tagsOf(data.tags);
    if (tags) item.tags = tags;

    const score = numOf(data.score);
    if (score != null && score > 0) item.score = score;

    const created = toMs(data.created_at);
    if (created != null) {
      item.publishedAt = created;
      item.year = new Date(created).getFullYear();
    }

    const episodeCount = numOf(data.episode_count);
    if (episodeCount != null && episodeCount > 0) {
      item.episodeCount = episodeCount;
      item.totalEpisodes = episodeCount;
    }
    if (data.is_finished === true) item.status = 'finished';
    else if (data.is_finished === false) item.status = 'ongoing';

    const stats = {};
    const counts = data.counts && typeof data.counts === 'object' ? data.counts : null;
    if (counts) {
      const hot = numOf(counts.hot);
      if (hot != null) {
        stats.plays = hot;
        stats.hot = hot;
      }
      const like = numOf(counts.like);
      if (like != null) stats.likes = like;
      const collect = numOf(counts.collect);
      if (collect != null) stats.favorites = collect;
      const comment = numOf(counts.comment);
      if (comment != null) stats.comments = comment;
    }
    if (Object.keys(stats).length) item.stats = stats;

    if (data.is_original === 1 || data.is_original === true) item.badge = '原创';
    else if (data.is_hot === 1 || data.is_hot === true) item.badge = '热播';
    else if (data.is_new === true) item.badge = '新';

    item.author = { id: 'languo', name: '蓝果短剧' };

    return item;
  }

  function parseInitial(html) {
    const m = INITIAL_RE.exec(norm(html));
    if (!m) return null;
    const raw = m[1].replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (err) {
      return null;
    }
  }

  function episodesOf(data) {
    const rows = Array.isArray(data && data.episodes) ? data.episodes : [];
    const list = [];
    for (const ep of rows) {
      if (!ep || typeof ep !== 'object') continue;
      const no = numOf(ep.ep_num);
      if (no == null || no <= 0) continue;
      const e = { id: String(no), index: list.length + 1, episodeNumber: no, label: '第' + no + '集' };
      const t = trim(ep.title);
      if (t && t.length <= 60) e.title = t;
      const dur = numOf(ep.duration);
      if (dur != null && dur > 0) e.durationSec = dur;
      if (ep.status === 0) {
        e.locked = true;
        e.lockReason = '暂不可播';
      }
      list.push(e);
    }
    list.sort((a, b) => a.episodeNumber - b.episodeNumber);
    for (let i = 0; i < list.length; i++) list[i].index = i + 1;
    if (list.length) return list;

    const count = numOf(data && data.episode_count) || 1;
    const fallback = [];
    for (let n = 1; n <= count && n <= 5000; n++) {
      fallback.push({ id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' });
    }
    return fallback;
  }

  function categoryOf(id) {
    const raw = norm(id) || 'drama';
    if (raw === 'drama') return { base: '/duanju/', hotBase: '/duanju/hot/' };
    if (raw === 'gv') return { base: '/gv/', hotBase: '/gv/hot/' };
    const at = raw.indexOf(':');
    const group = at > 0 ? raw.slice(0, at) : '';
    const slug = at > 0 ? raw.slice(at + 1) : '';
    if (group === 'drama' && slug) return { base: '/duanju/tags/' + encodeURIComponent(slug) + '/', hotBase: null };
    if (group === 'gv' && slug) return { base: '/gv/tags/' + encodeURIComponent(slug) + '/', hotBase: null };
    return { base: '/duanju/', hotBase: '/duanju/hot/' };
  }

  // ---- 插件对象 ------------------------------------------------------------

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '主站', url: SITE }];
      },
    },

    home: {
      async getSections(params, ctx) {
        await guard(ctx);
        const doc = await fetchDoc('/', ctx, 600);
        const sections = [];
        for (const block of doc.select('section.ll-section')) {
          const floor = norm(block.attr('data-floor'));
          const title = textOf(block.first('h2')) || '精选';
          const items = cardsOf(block, 24);
          if (!items.length) continue;
          sections.push({
            id: 'floor:' + (floor || sections.length),
            title: title,
            layout: floor === 'featured_gv' ? 'row' : 'grid',
            imageAspect: 'portrait',
            items: items,
            more: true,
          });
        }
        if (!sections.length) fail('UPSTREAM_CHANGED', '首页结构已变化');
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        await guard(ctx);
        const id = norm(params && params.sectionId);
        const page = pageOf(params && params.cursor);
        const limit = sizeOf(params && params.limit);
        const base = id === 'floor:featured_gv' ? '/gv/' : '/duanju/';
        const url = page > 1 ? base.replace(/\/$/, '') + '/' + page + '/' : base;
        const doc = await fetchDoc(url, ctx, 300);
        return listResult(doc, page, limit);
      },
    },

    feed: {
      async list(params, ctx) {
        await guard(ctx);
        const page = pageOf(params && params.cursor);
        const limit = sizeOf(params && params.limit);
        const url = page > 1 ? '/duanju/' + page + '/' : '/duanju/';
        const doc = await fetchDoc(url, ctx, 120);
        return listResult(doc, page, limit);
      },
    },

    catalog: {
      async getCategories() {
        const out = [{ id: 'drama', label: '男同短剧', sorts: SORTS }];
        for (const t of DRAMA_TAGS) out.push({ id: 'drama:' + t.slug, label: t.label });
        out.push({ id: 'gv', label: '男同GV', sorts: SORTS });
        for (const t of GV_TAGS) out.push({ id: 'gv:' + t.slug, label: t.label });
        out.push({ id: 'rank', label: '排行榜', children: RANKS });
        return out;
      },

      getFilters(params) {
        const id = norm(params && params.categoryId);
        if (id === 'drama' || id === 'gv') return { sorts: SORTS };
        return {};
      },

      async list(params, ctx) {
        await guard(ctx);
        const id = norm(params && params.categoryId) || 'drama';
        const page = pageOf(params && params.cursor);
        const limit = sizeOf(params && params.limit);

        if (id === 'rank' || id.indexOf('rank:') === 0) {
          const key = id === 'rank' ? 'day' : id.slice(5);
          const path = RANK_PATH[key] || RANK_PATH.day;
          const doc = await fetchDoc(path, ctx, 300);
          const items = [];
          for (const board of doc.select('section.llb-board')) {
            for (const item of rankItemsOf(board)) items.push(item);
          }
          if (!items.length) fail('UPSTREAM_CHANGED', '榜单结构已变化');
          return { items: items.slice(0, 100), next: null };
        }

        const cate = categoryOf(id);
        const sort = norm(params && params.sort);
        let base = cate.base;
        if (sort === 'hot' && cate.hotBase) base = cate.hotBase;
        const url = page > 1 ? base.replace(/\/$/, '') + '/' + page + '/' : base;
        const doc = await fetchDoc(url, ctx, 120);
        return listResult(doc, page, limit);
      },
    },

    search: {
      async search(params, ctx) {
        await guard(ctx);
        const q = trim(params && params.query);
        if (!q) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        const limit = sizeOf(params && params.limit);
        const base = '/search/video/' + encodeURIComponent(q) + '/';
        const url = page > 1 ? base.replace(/\/$/, '') + '/' + page + '/' : base;
        const doc = await fetchDoc(url, ctx, 60);
        return listResult(doc, page, limit);
      },

      async trending() {
        return TRENDING.slice();
      },
    },

    media: {
      async getDetail(params, ctx) {
        await guard(ctx);
        const id = trim(params && params.id);
        if (!id || !/^\d+$/.test(id)) fail('INVALID_ARGUMENT', '缺少作品 ID');

        let data = null;
        try {
          data = await api('/api/videos/' + encodeURIComponent(id), ctx, 60);
        } catch (err) {
          if (err && err.code === 'CANCELLED') throw err;
          data = null;
        }

        if (!data) {
          // 接口挂掉时退回详情页内联 JSON（只带当前集附近的播放源，但标题/简介/标签齐全）
          const html = await fetchText('/video/' + id + '/', ctx, 60);
          data = parseInitial(html);
        }
        if (!data) fail('UPSTREAM_CHANGED', '详情数据已变化');

        const item = detailItemOf(data, id);
        if (!item) fail('UPSTREAM_CHANGED', '详情数据已变化');

        const episodes = episodesOf(data);
        const detail = Object.assign({}, item, {
          playlists: [{ id: 'main', label: '正片', kind: 'main', episodes: episodes }],
          episodeCount: episodes.length,
          totalEpisodes: episodes.length,
        });

        const links = Array.isArray(data.tag_links) ? data.tag_links : [];
        const crumbs = [];
        for (const c of links) {
          const name = trim(c && c.name);
          if (name) crumbs.push(name);
        }
        if (crumbs.length) detail.categories = crumbs;

        return detail;
      },

      async resolvePlayback(params, ctx) {
        await guard(ctx);
        const mediaId = trim(params && params.mediaId);
        if (!mediaId || !/^\d+$/.test(mediaId)) fail('INVALID_ARGUMENT', '缺少作品 ID');

        const epNum = parseInt(params && params.episodeId, 10);
        if (!Number.isFinite(epNum) || epNum <= 0) fail('INVALID_ARGUMENT', '分集无效');

        const data = await api('/api/videos/' + encodeURIComponent(mediaId) + '/play?ep=' + epNum, ctx);

        const codecs = Array.isArray(params && params.codecs) ? params.codecs : [];
        const wantHevc = codecs.indexOf('hevc') >= 0;
        const rows = wantHevc
          ? [{ key: 'hevc', url: data && data.video_url_hevc }, { key: 'main', url: data && data.video_url }]
          : [{ key: 'main', url: data && data.video_url }, { key: 'hevc', url: data && data.video_url_hevc }];

        const streams = [];
        const seen = {};
        for (const row of rows) {
          const url = norm(row.url);
          if (!url || seen[url]) continue;
          seen[url] = true;
          const stream = {
            url: url,
            kind: 'media',
            format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
            label: row.key === 'hevc' ? 'HEVC' : '正片',
            headers: {
              Referer: origin() + '/',
              'User-Agent': UA,
            },
          };
          if (row.key === 'hevc') stream.codec = 'hevc';
          streams.push(stream);
        }

        if (!streams.length) fail('CONTENT_LOCKED', '这一集还没放出播放地址，可能尚未更新');

        const out = { streams: streams };
        let expire = null;
        for (const s of streams) {
          const t = authExpiryOf(s.url);
          if (t != null && (expire == null || t < expire)) expire = t;
        }
        if (expire != null && expire > Date.now()) out.expiresAt = expire;
        return out;
      },

      matchUrl(params) {
        let u;
        try {
          u = new URL(norm(params && params.url));
        } catch (err) {
          return null;
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (host !== 'languodrama.com' && host !== 'languo.ai') return null;
        const m = u.pathname.match(VIDEO_HREF_RE);
        if (!m) return null;
        const out = { mediaId: m[1] };
        const ep = u.pathname.match(/\/ep-(\d+)\/?$/) || u.searchParams.get('ep') || u.searchParams.get('episode') || '';
        const epText = typeof ep === 'string' ? ep : ep[1] || '';
        if (/^\d+$/.test(epText)) out.episodeId = epText;
        return out;
      },
    },
  };
}
