/**
 * 黄豆短剧 — HGhub 插件（HPP 1.0）· v2.0.0
 * ---------------------------------------------------------------------------
 * 站点：https://c4d5heq9z4.cc （Flutter Web 应用，永久镜像 https://kkdrep8cb2.cc）
 *
 * 协议：POST /api/<path>，请求体 = IV(16) + AES-256-CBC(gzip(JSON{token,deviceId,data}))
 *       key = HMAC-SHA256(平台 key, hexdec(requestId))
 *       签名头 sign = sha256("Dart|sessionId|requestId|time|/api" + path) + "-" + time
 *       token 必须是 "<登录返回的 token>_<user_id>"；只传原始 token 会被服务端当作未登录。
 *
 * v2 重点
 *   1) 修复账号鉴权：登录后按官方客户端的 token_userId 组合发送；HPP auth 支持账号密码与
 *      token_userId 两种登录方式，凭据存入 hg.storage，登出时清理。
 *   2) 会员账号可播放会员专区全部分集；官方未授予权限的分集如实标记 locked，
 *      并把试看流识别为 CONTENT_LOCKED，杜绝把 10 秒预览当正片返回。
 *   3) 同步官方限时免费：/v2/drama/limitedFree 全量分集可播（无需会员）。
 *   4) 多线路：c4d5heq9z4.cc 与 kkdrep8cb2.cc 同后端；登录态跨线路可用。
 *   5) 工程化：超时预算、控制错误原样上抛、读请求一次重试、HTTP/业务错误码映射、
 *      自包含页码游标、上下文无关的端点与媒体头。
 *
 * 说明：官方把 VIP 权益放在服务端校验。/drama/play 对非会员的会员集只返回 10 秒预览；
 * 插件不会伪造权限，需在插件账号处登录有会员权限的黄豆账号才能观看完整会员分集。
 */

export const meta = {
  id: 'hghub.huangdou',
  name: '黄豆短剧',
  version: '2.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  homepage: 'https://github.com/liming1s/languo-hghub',
  updateUrl: 'https://raw.githubusercontent.com/liming1s/languo-hghub/main/huangdou/huangdou.js',
  linkDomains: ['c4d5heq9z4.cc', 'www.c4d5heq9z4.cc', 'kkdrep8cb2.cc', 'www.kkdrep8cb2.cc'],
  defaultHeaders: {
    Origin: 'https://c4d5heq9z4.cc',
    Referer: 'https://c4d5heq9z4.cc/home',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
  },
  timeouts: { read: 25, playback: 35, login: 25 },
  description: '黄豆短剧：首页、榜单、分类专题、搜索，多线路；支持账号登录，会员账号可播放全部会员分集，限时免费剧集全量可播。',
};

export default hg => {
  const DEFAULT_BASE = 'https://c4d5heq9z4.cc';
  const PLATFORM_KEY = '7961beb44246e3012ce228d6b5ced05a';
  const LIST_SIZE = 20;
  const API_VERSION = '2.0.0';
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
  const DEVICE_KEY = 'huangdou:v2:device';
  const SESSION_KEY = 'huangdou:v2:session';
  const ENDPOINTS = [
    { id: 'main', label: '黄豆短剧（主站）', url: 'https://c4d5heq9z4.cc' },
    { id: 'permanent', label: '黄豆短剧（永久线路）', url: 'https://kkdrep8cb2.cc' },
  ];

  /* ───────── 小工具 ───────── */

  const str = v => (typeof v === 'string' && v.trim() ? v.trim() : (typeof v === 'number' ? String(v) : ''));
  const int = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const isControl = e => e && (e.code === 'CANCELLED' || e.code === 'TIMEOUT');
  const timeoutMs = (ctx, max) => {
    if (!ctx || ctx.deadline == null) return max;
    const rem = Math.floor(ctx.deadline - Date.now());
    if (rem <= 0) throw new hg.PluginError('TIMEOUT', '调用已超时');
    return Math.min(max, rem);
  };
  const cleanId = v => {
    let s = str(v);
    if (s.startsWith('rp_')) s = s.slice(3);
    return /^[A-Za-z0-9_-]{4,64}$/.test(s) ? s : '';
  };
  const cursorPage = params => {
    if (!params || !params.cursor) return 1;
    try {
      const p = JSON.parse(params.cursor);
      const page = Number(p && p.page);
      return Number.isInteger(page) && page > 0 ? page : 1;
    } catch { return 1; }
  };
  const nextPage = page => JSON.stringify({ page: page + 1 });

  const isFatal = e => isControl(e) || !!(e && (
    e.code === 'AUTH_EXPIRED' || e.code === 'AUTH_REQUIRED' || e.code === 'AUTH_INVALID' || e.code === 'UNSUPPORTED'
  ));

  const baseUrl = () => {
    const cur = hg.endpoint && hg.endpoint.current;
    const raw = cur && cur.url ? str(cur.url).replace(/\/+$/, '') : '';
    return /^https?:\/\//i.test(raw) ? raw : DEFAULT_BASE;
  };

  const mediaHeaders = () => {
    const base = baseUrl();
    return { Origin: base, Referer: base + '/home', 'User-Agent': UA };
  };

  const fixUrl = raw => {
    let u = str(raw);
    if (!u) return '';
    if (u.indexOf('//') === 0) u = 'https:' + u;
    else if (u.substring(0, 7).toLowerCase() === 'http://') u = 'https://' + u.substring(7);
    else if (u.charAt(0) === '/') u = baseUrl() + u;
    return u;
  };

  const numOf = v => {
    if (v == null || v === '') return undefined;
    const n = typeof v === 'number' ? v : Number(str(v));
    return Number.isFinite(n) ? n : undefined;
  };
  const flag = v => v === true || v === 1 || v === '1' || v === 'y' || v === 'Y' || v === 'yes' || v === 'true';

  /* ───────── gzip（stored 块，纯 JS 无依赖） ───────── */

  let CRC_TABLE = null;
  function crc32(buf) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function gzipStore(data) {
    const parts = [];
    parts.push(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]));
    const n = data.length;
    if (n === 0) {
      parts.push(new Uint8Array([1, 0x00, 0x00, 0xff, 0xff]));
    } else {
      let off = 0;
      while (off < n) {
        const len = Math.min(65535, n - off);
        const last = off + len >= n ? 1 : 0;
        const b = new Uint8Array(5 + len);
        b[0] = last;
        b[1] = len & 0xff;
        b[2] = (len >>> 8) & 0xff;
        b[3] = (~len) & 0xff;
        b[4] = ((~len) >>> 8) & 0xff;
        b.set(data.subarray(off, off + len), 5);
        parts.push(b);
        off += len;
      }
    }
    const crc = crc32(data);
    parts.push(new Uint8Array([
      crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, (crc >>> 24) & 0xff,
      n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff,
    ]));
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }


  /* ───────── 纯 JS inflate（gzip 解压，响应加密时会用到） ───────── */

  function inflateRaw(data) {
    let pos = 0, bitbuf = 0, bitlen = 0;
    function bits(n) {
      while (bitlen < n) {
        if (pos >= data.length) throw new Error('inflate: eof');
        bitbuf |= (data[pos++] & 0xff) << bitlen;
        bitlen += 8;
      }
      const v = bitbuf & ((1 << n) - 1);
      bitbuf >>>= n;
      bitlen -= n;
      return v;
    }
    function buildHuffman(lengths) {
      let maxBits = 0;
      for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
      const blCount = new Array(maxBits + 1).fill(0);
      for (let i = 0; i < lengths.length; i++) if (lengths[i]) blCount[lengths[i]]++;
      const nextCode = new Array(maxBits + 1).fill(0);
      let code = 0;
      for (let b = 1; b <= maxBits; b++) {
        code = (code + (b > 1 ? blCount[b - 1] : 0)) << 1;
        nextCode[b] = code;
      }
      const map = new Map();
      for (let n = 0; n < lengths.length; n++) {
        const len = lengths[n];
        if (!len) continue;
        const c = nextCode[len]++;
        map.set((len << 16) | c, n);
      }
      return { map, maxBits };
    }
    function decodeSym(h) {
      let code = 0;
      for (let len = 1; len <= h.maxBits; len++) {
        code = (code << 1) | bits(1);
        const s = h.map.get((len << 16) | code);
        if (s !== undefined) return s;
      }
      throw new Error('inflate: bad code');
    }

    const out = [];
    const lenBase = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
    const lenExtra = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
    const distBase = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
    const distExtra = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
    const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

    let lastBlock = 0;
    while (!lastBlock) {
      lastBlock = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitbuf = 0; bitlen = 0;
        const len = data[pos] | (data[pos + 1] << 8);
        pos += 4;
        for (let i = 0; i < len; i++) out.push(data[pos++]);
      } else {
        let litCode, distCode;
        if (type === 1) {
          const litLens = new Array(288);
          for (let i = 0; i < 288; i++) litLens[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
          const distLens = new Array(32).fill(5);
          litCode = buildHuffman(litLens);
          distCode = buildHuffman(distLens);
        } else if (type === 2) {
          const hlit = bits(5) + 257;
          const hdist = bits(5) + 1;
          const hclen = bits(4) + 4;
          const clLens = new Array(19).fill(0);
          for (let i = 0; i < hclen; i++) clLens[order[i]] = bits(3);
          const clCode = buildHuffman(clLens);
          const lens = [];
          while (lens.length < hlit + hdist) {
            const s = decodeSym(clCode);
            if (s < 16) lens.push(s);
            else if (s === 16) { const prev = lens[lens.length - 1]; let n = bits(2) + 3; while (n--) lens.push(prev); }
            else if (s === 17) { let n = bits(3) + 3; while (n--) lens.push(0); }
            else if (s === 18) { let n = bits(7) + 11; while (n--) lens.push(0); }
            else throw new Error('inflate: bad clen');
          }
          litCode = buildHuffman(lens.slice(0, hlit));
          distCode = buildHuffman(lens.slice(hlit, hlit + hdist));
        } else {
          throw new Error('inflate: bad block');
        }
        for (;;) {
          const sym = decodeSym(litCode);
          if (sym < 256) out.push(sym);
          else if (sym === 256) break;
          else {
            const li = sym - 257;
            if (li >= lenBase.length) throw new Error('inflate: bad len');
            const len = lenBase[li] + bits(lenExtra[li]);
            const ds = decodeSym(distCode);
            const dist = distBase[ds] + bits(distExtra[ds]);
            if (dist > out.length) throw new Error('inflate: bad dist');
            for (let i = 0; i < len; i++) out.push(out[out.length - dist]);
          }
        }
      }
    }
    return new Uint8Array(out);
  }

  function gunzip(data) {
    if (!(data[0] === 0x1f && data[1] === 0x8b && data[2] === 0x08)) return data;
    const flg = data[3];
    let i = 10;
    if (flg & 4) { const xlen = data[i] | (data[i + 1] << 8); i += 2 + xlen; }
    if (flg & 8) { while (i < data.length && data[i] !== 0) i++; i++; }
    if (flg & 16) { while (i < data.length && data[i] !== 0) i++; i++; }
    if (flg & 2) i += 2;
    return inflateRaw(data.subarray(i));
  }

  /* ───────── 设备 / 账号会话 ───────── */

  let idsCache = null;
  async function getIds() {
    if (idsCache) return idsCache;
    let saved = null;
    try { saved = await hg.storage.get(DEVICE_KEY); } catch {}
    if (!saved || !saved.deviceId || !saved.sessionId) {
      const hex = hg.codec.hexEncode(hg.crypto.randomBytes(16));
      saved = { deviceId: hex, sessionId: hex };
      try { await hg.storage.set(DEVICE_KEY, saved); } catch {}
    }
    idsCache = saved;
    return idsCache;
  }

  let sessionCache = null;
  let sessionLoaded = false;

  async function getSession() {
    if (sessionLoaded) return sessionCache;
    sessionLoaded = true;
    try {
      const saved = await hg.storage.get(SESSION_KEY);
      if (saved && typeof saved === 'object' && str(saved.token) && str(saved.userId)) {
        sessionCache = { token: str(saved.token), userId: str(saved.userId) };
      }
    } catch {}
    return sessionCache;
  }

  async function saveSession(token, userId) {
    const session = { token: str(token), userId: str(userId) };
    sessionCache = session;
    sessionLoaded = true;
    try { await hg.storage.set(SESSION_KEY, session); } catch {}
  }

  async function clearSession() {
    sessionCache = null;
    sessionLoaded = true;
    try { await hg.storage.delete(SESSION_KEY); } catch {}
  }

  function httpError(status, headers) {
    if (status === 400) return new hg.PluginError('INVALID_ARGUMENT', '黄豆接口拒绝了请求参数');
    if (status === 401) return new hg.PluginError('AUTH_REQUIRED', '需要登录黄豆账号');
    if (status === 403) return new hg.PluginError('AUTH_REQUIRED', '黄豆接口拒绝访问');
    if (status === 404) return new hg.PluginError('NOT_FOUND', '黄豆接口不存在');
    if (status === 429) {
      const retry = numOf(headers && headers['retry-after']);
      return new hg.PluginError(
        'RATE_LIMITED',
        '请求过于频繁',
        retry != null && retry > 0 ? { retryAfterSec: Math.ceil(retry) } : undefined,
      );
    }
    return new hg.PluginError('UPSTREAM_ERROR', '黄豆接口 HTTP ' + (status || '无响应'));
  }

  /* ───────── API 调用 ───────── */

  async function api(path, data, ctx, opts) {
    opts = opts || {};
    const ids = await getIds();
    const session = opts.auth === false ? null : await getSession();
    const override = opts.token != null ? str(opts.token) : '';
    let token = override;
    if (!token && session) token = session.token + '_' + session.userId;
    const usedStored = !!session && !override;
    const base = baseUrl();

    const rid = hg.crypto.randomUUID();
    const key = hg.crypto.hmac(
      'sha256',
      hg.codec.utf8Encode(PLATFORM_KEY),
      hg.codec.hexDecode(rid.replace(/-/g, '')),
    );
    const iv = hg.crypto.randomBytes(16);
    const plain = hg.codec.utf8Encode(JSON.stringify({
      token: token, deviceId: ids.deviceId, data: data || {},
    }));
    const gz = gzipStore(plain);
    const cipher = hg.crypto.aesEncrypt({ mode: 'cbc', key, iv, padding: 'pkcs7' }, gz);
    const body = new Uint8Array(16 + cipher.length);
    body.set(iv, 0);
    body.set(cipher, 16);

    const ts = String(Math.floor(Date.now() / 1000));
    const digest = hg.codec.hexEncode(hg.crypto.digest(
      'sha256', `Dart|${ids.sessionId}|${rid}|${ts}|/api${path}`,
    ));

    const req = {
      url: base + '/api' + path,
      method: 'POST',
      headers: {
        Accept: '*/*',
        Origin: base,
        Referer: base + '/home',
        'Content-Type': 'application/octet-stream',
        version: API_VERSION,
        deviceType: 'web',
        requestId: rid,
        sessionId: ids.sessionId,
        time: ts,
        sign: digest + '-' + ts,
        'User-Agent': UA,
      },
      body,
      responseType: 'bytes',
      timeoutMs: timeoutMs(ctx, 15000),
      signal: ctx && ctx.signal,
      maxBytes: 8 * 1024 * 1024,
      credentials: 'omit',
    };

    // 读接口一次网络重试；登录写接口由调用方传 attempts: 1。
    const attempts = Math.max(1, opts.attempts == null ? 2 : opts.attempts);
    let res = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        res = await hg.http.fetch(req);
      } catch (e) {
        if (attempt + 1 < attempts && !isControl(e)) continue;
        throw e;
      }
      if (res && !res.ok && res.status >= 500 && attempt + 1 < attempts) continue;
      break;
    }
    if (!res) throw new hg.PluginError('UPSTREAM_ERROR', '黄豆接口没有响应');
    if (!res.ok) throw httpError(res.status, res.headers);

    const raw = res.data;
    let parsed = null;
    if (raw instanceof Uint8Array) {
      try { parsed = JSON.parse(hg.codec.utf8Decode(raw)); } catch {}
      if (!parsed && raw.length > 32) {
        try {
          let dec = hg.crypto.aesDecrypt(
            { mode: 'cbc', key, iv: raw.subarray(0, 16), padding: 'pkcs7' },
            raw.subarray(16),
          );
          if (dec.length > 2 && dec[0] === 0x1f && dec[1] === 0x8b) dec = gunzip(dec);
          parsed = JSON.parse(hg.codec.utf8Decode(dec));
        } catch {}
      }
    } else if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw); } catch {}
    } else if (raw && typeof raw === 'object') {
      parsed = raw;
    }
    if (!parsed) throw new hg.PluginError('UPSTREAM_CHANGED', '黄豆返回数据无法解析');

    if (parsed.status !== 'y') {
      const msg = str(parsed.error) || str(parsed.msg) || ('黄豆接口错误 ' + (parsed.errorCode || parsed.status));
      if (opts.invalidAsAuth) throw new hg.PluginError('AUTH_INVALID', msg);
      const code = numOf(parsed.errorCode);
      if (code === 2002) {
        if (usedStored) await clearSession();
        if (usedStored || token) throw new hg.PluginError('AUTH_EXPIRED', msg);
        throw new hg.PluginError('AUTH_REQUIRED', msg);
      }
      if (code === 813004 || code === 813005 || code === 813006 || code === 813103) {
        throw new hg.PluginError('CONTENT_LOCKED', msg);
      }
      if (code === 4002) throw new hg.PluginError('INVALID_ARGUMENT', msg);
      throw new hg.PluginError('UPSTREAM_ERROR', msg);
    }
    return parsed;
  }

  const dataOf = j => (j && j.data && typeof j.data === 'object' ? j.data : {});

  /* ───────── 账号 / 登录 ───────── */

  function profileFromUser(d, fallbackId) {
    const u = d && typeof d === 'object' ? d : {};
    const user = {
      id: str(u.id || u.user_id) || str(fallbackId) || 'unknown',
      name: str(u.nickname) || str(u.username) || '黄豆用户',
    };
    const avatar = fixUrl(u.headico || u.avatar);
    if (avatar) user.avatar = { url: avatar };

    const vip = flag(u.is_vip);
    let desc = vip ? 'VIP 会员' : '普通账号';
    if (vip && str(u.group_name)) desc += ' · ' + str(u.group_name);
    user.description = desc;

    const stats = {};
    const add = (label, value) => {
      const n = numOf(value);
      if (n != null) stats[label] = n;
    };
    add('金币', u.balance);
    add('积分', u.score);
    add('关注', u.follow);
    add('粉丝', u.fans);
    if (Object.keys(stats).length) user.stats = stats;
    return user;
  }

  function splitCredential(token, userId) {
    let t = str(token);
    let u = str(userId);
    if (!t) throw new hg.PluginError('AUTH_INVALID', '请填写账号 Token');

    const cut = t.lastIndexOf('_');
    if (cut > 2) {
      const tail = t.slice(cut + 1);
      if (/^\d+$/.test(tail)) {
        const raw = t.slice(0, cut);
        if (/^(D|U)_/.test(raw) || raw.length >= 20) {
          if (!u) u = tail;
          else if (u !== tail) throw new hg.PluginError('AUTH_INVALID', 'Token 中的用户 ID 与填写的用户 ID 不一致');
          t = raw;
        }
      }
    }
    if (!u) throw new hg.PluginError('AUTH_INVALID', '请填写用户 ID，或直接粘贴 token_userId 完整凭证');
    if (!/^\d{1,30}$/.test(u)) throw new hg.PluginError('AUTH_INVALID', '用户 ID 格式不正确');
    return { token: t, userId: u };
  }

  async function authSubmit(params, ctx) {
    const methodId = str(params && params.methodId);
    const values = params && params.values && typeof params.values === 'object' ? params.values : {};

    if (methodId === 'password') {
      const username = str(values.username);
      const password = values.password == null ? '' : String(values.password);
      if (!username || !password) throw new hg.PluginError('AUTH_INVALID', '请填写登录账号和密码');
      const ids = await getIds();
      const j = await api('/login/username', {
        line_code: '', share_code: '', channel_code: '',
        username: username, password: password, clipboard_text: '',
        device_info: JSON.stringify({ platform: 'web', deviceId: ids.deviceId }),
      }, ctx, { auth: false, attempts: 1, invalidAsAuth: true });
      const d = dataOf(j);
      const token = str(d.token);
      const userId = str(d.user_id || d.id);
      if (!token || !userId) throw new hg.PluginError('UPSTREAM_CHANGED', '黄豆登录返回缺少账号凭证');
      await saveSession(token, userId);
      return { status: 'ok', user: profileFromUser(d, userId) };
    }

    if (methodId === 'token') {
      const cred = splitCredential(values.token, values.userId);
      const composite = cred.token + '_' + cred.userId;
      const j = await api('/user/info', {}, ctx, { auth: false, token: composite, invalidAsAuth: true });
      const d = dataOf(j);
      await saveSession(cred.token, cred.userId);
      return { status: 'ok', user: profileFromUser(d, cred.userId) };
    }

    throw new hg.PluginError('INVALID_ARGUMENT', '未知的登录方式');
  }

  async function getAuthProfile(ctx) {
    const session = await getSession();
    if (!session) return null;
    try {
      const j = await api('/user/info', {}, ctx);
      return profileFromUser(dataOf(j), session.userId);
    } catch (e) {
      if (e && (e.code === 'AUTH_REQUIRED' || e.code === 'AUTH_EXPIRED')) {
        await clearSession();
        throw new hg.PluginError('AUTH_EXPIRED', e.message || '登录已失效');
      }
      throw e;
    }
  }

  function authMethods() {
    return {
      methods: [
        {
          id: 'password',
          label: '账号密码登录',
          form: {
            title: '黄豆短剧账号登录',
            description: '请使用黄豆短剧中设置的登录账号（不是昵称）和密码；该账号不存在时会自动注册为普通账号。会员账号登录后即可观看全部会员分集。',
            fields: [
              { key: 'username', type: 'text', label: '登录账号', placeholder: '6-12 位字母或数字', required: true },
              { key: 'password', type: 'password', label: '密码', placeholder: '登录密码', required: true },
            ],
            submitLabel: '登录',
          },
        },
        {
          id: 'token',
          label: 'Token 登录（高级）',
          form: {
            title: '使用已有登录凭证',
            description: 'token 与 user_id 来自已登录的黄豆短剧客户端；完整凭证格式为 token_userId。若粘贴的 Token 已包含 _用户ID，则下方用户 ID 可留空。',
            fields: [
              { key: 'token', type: 'password', label: '账号 Token', placeholder: '例如 D_xxx 或 U_xxx', required: true },
              { key: 'userId', type: 'text', label: '用户 ID', placeholder: '例如 85400000（可留空）' },
            ],
            submitLabel: '登录',
          },
        },
      ],
    };
  }

  /* ───────── 数据映射 ───────── */

  function cardOf(v) {
    if (!v || typeof v !== 'object') return null;
    const id = cleanId(v.id) || cleanId(v.drama_id);
    if (!id) return null;

    const item = {
      id,
      title: (str(v.name) || str(v.title) || id).slice(0, 200),
      type: 'short',
      entryEpisodeId: '1',
    };

    const cover = fixUrl(str(v.img) || str(v.img_x) || str(v.img_y) || str(v.cover));
    if (cover) item.cover = { url: cover };
    const backdrop = fixUrl(str(v.img_x) || str(v.img) || '');
    if (backdrop) item.backdrop = { url: backdrop };

    const desc = str(v.description) || str(v.summary);
    if (desc) item.description = desc.slice(0, 5000);

    if (Array.isArray(v.tags)) {
      const tags = [];
      for (const t of v.tags) {
        const n = str(typeof t === 'string' ? t : (t && (t.name || t.title)));
        if (n && tags.indexOf(n) < 0) tags.push(n.slice(0, 30));
        if (tags.length >= 20) break;
      }
      if (tags.length) item.tags = tags;
    }

    const updateLabel = str(v.update_label);
    if (/^全/.test(updateLabel) || updateLabel.indexOf('完结') >= 0) item.status = 'finished';
    else if (updateLabel.indexOf('更新') >= 0 || updateLabel.indexOf('连载') >= 0) item.status = 'ongoing';

    const eps = int(v.episode_count);
    if (eps) {
      item.episodeCount = eps;
      if (!item.status || item.status === 'finished') item.totalEpisodes = eps;
    }

    if (flag(v.limited_free_full) || flag(v.limited_free)) item.badge = '限免';
    else {
      const corner = str(v.corner) || updateLabel;
      if (corner) item.badge = corner.slice(0, 8);
    }

    const stats = {};
    if (int(v.click)) stats.plays = int(v.click);
    if (int(v.hot_rate)) stats.hot = int(v.hot_rate);
    if (int(v.love)) stats.likes = int(v.love);
    if (int(v.favorite)) stats.favorites = int(v.favorite);
    if (int(v.comment)) stats.comments = int(v.comment);
    if (Object.keys(stats).length) item.stats = stats;

    const created = int(v.created_at) || int(v.show_at);
    if (created) item.publishedAt = created * 1000;

    return item;
  }

  function pageResult(j, mapper) {
    const d = dataOf(j);
    const list = Array.isArray(d.list) ? d.list : [];
    const items = list.map(mapper).filter(Boolean);
    const page = int(d.page) || 1;
    const size = int(d.page_size) || LIST_SIZE;
    const total = int(d.total);
    let hasMore;
    if (typeof d.has_more === 'boolean') hasMore = d.has_more;
    else if (total) hasMore = page * size < total;
    else hasMore = items.length >= size;
    const out = { items, next: hasMore ? nextPage(page) : null };
    if (total) out.total = total;
    return out;
  }

  /* ───────── home ───────── */

  async function limitedFreePage(page, ctx, limit) {
    let size = Number(limit);
    if (!Number.isInteger(size) || size < 1 || size > 60) size = LIST_SIZE;
    const j = await api('/v2/drama/limitedFree', { page: String(page), size: String(size) }, ctx);
    const d = dataOf(j);
    const items = (Array.isArray(d.list) ? d.list : []).map(cardOf).filter(Boolean);
    const total = int(d.total);
    let hasMore;
    if (total) hasMore = page * size < total;
    else hasMore = items.length >= size;
    const out = { items, next: hasMore ? nextPage(page) : null };
    if (total) out.total = total;
    return out;
  }

  async function getSections(params, ctx) {
    const sections = [];

    try {
      const j = await api('/v2/drama/banner', {}, ctx);
      const items = [];
      for (const x of (dataOf(j).list || [])) {
        if (!x || typeof x !== 'object') continue;
        const id = cleanId(x.drama_ref_id) || cleanId(x.drama_id);
        if (!id) continue;
        const it = {
          id,
          title: (str(x.name) || str(x.title) || id).slice(0, 200),
          type: 'short',
          entryEpisodeId: '1',
        };
        const img = fixUrl(str(x.image));
        if (img) { it.backdrop = { url: img }; it.cover = { url: img }; }
        const sub = str(x.subtitle);
        if (sub) it.description = sub.slice(0, 5000);
        items.push(it);
      }
      if (items.length) sections.push({ id: 'banner', title: '推荐', layout: 'banner', imageAspect: 'landscape', items });
    } catch (e) { if (isFatal(e)) throw e; }

    try {
      const j = await api('/v2/drama/list', { page: '1', page_size: '24', order: 'new' }, ctx);
      const items = pageResult(j, cardOf).items;
      if (items.length) sections.push({ id: 'latest', title: '最新上线', layout: 'row', imageAspect: 'portrait', items, more: true });
    } catch (e) { if (isFatal(e)) throw e; }

    try {
      const lf = await limitedFreePage(1, ctx, LIST_SIZE);
      if (lf.items.length) {
        sections.push({ id: 'limitedFree', title: '限时免费', layout: 'row', imageAspect: 'portrait', items: lf.items, more: true });
      }
    } catch (e) { if (isFatal(e)) throw e; }

    try {
      const j = await api('/v2/drama/rank', { tab: 'hot', page: '1' }, ctx);
      const items = pageResult(j, cardOf).items;
      if (items.length) sections.push({ id: 'rank:hot', title: '热播榜', layout: 'row', imageAspect: 'portrait', items, more: true });
    } catch (e) { if (isFatal(e)) throw e; }

    if (!sections.length) throw new hg.PluginError('UPSTREAM_ERROR', '黄豆首页暂无数据');
    return { items: sections, next: null };
  }

  const RANKS = [
    { id: 'hot', label: '热播榜' },
    { id: 'new', label: '新剧榜' },
    { id: 'urge', label: '追更榜' },
    { id: 'fav', label: '收藏榜' },
    { id: 'comment', label: '评论榜' },
  ];

  async function listSection(params, ctx) {
    const sid = str(params && params.sectionId);
    const page = cursorPage(params);
    if (sid === 'latest') {
      const j = await api('/v2/drama/list', { page: String(page), page_size: String(LIST_SIZE), order: 'new' }, ctx);
      return pageResult(j, cardOf);
    }
    if (sid === 'limitedFree') return limitedFreePage(page, ctx, LIST_SIZE);
    if (sid.startsWith('rank:')) {
      const tab = sid.slice(5);
      if (!RANKS.some(r => r.id === tab)) throw new hg.PluginError('NOT_FOUND', '未知榜单');
      const j = await api('/v2/drama/rank', { tab, page: String(page) }, ctx);
      return pageResult(j, cardOf);
    }
    throw new hg.PluginError('NOT_FOUND', '未知分区');
  }

  const home = { getSections, listSection };

  /* ───────── feed ───────── */

  async function feedList(params, ctx) {
    const page = cursorPage(params);
    const j = await api('/v2/drama/list', { page: String(page), page_size: String(LIST_SIZE), order: 'new' }, ctx);
    const out = pageResult(j, cardOf);
    for (const it of out.items) it.entryEpisodeId = '1';
    return out;
  }

  /* ───────── catalog ───────── */

  const SORTS = [
    { id: 'default', label: '推荐' },
    { id: 'new', label: '最新' },
    { id: 'play_7d', label: '最热' },
  ];

  let catCache = null;
  let catCacheAt = 0;

  async function getCategories(params, ctx) {
    if (catCache && Date.now() - catCacheAt < 600000) return catCache;

    const cats = [
      { id: 'all', label: '全部', sorts: SORTS },
      { id: 'limitedFree', label: '限时免费' },
    ];

    for (const r of RANKS) cats.push({ id: 'rank:' + r.id, label: r.label });

    try {
      const j = await api('/v2/drama/filterConf', {}, ctx);
      const cs = dataOf(j).categories || [];
      for (const c of cs) {
        if (!c || typeof c !== 'object') continue;
        const cid = str(c.id);
        const name = str(c.name);
        if (!cid || !name || cid === '0') continue;
        const filterTags = [];
        if (Array.isArray(c.tags)) {
          for (const t of c.tags) {
            if (!t || typeof t !== 'object') continue;
            const tid = str(t.id);
            const tname = str(t.name);
            if (tid && tname) filterTags.push({ id: tid, label: tname });
          }
        }
        const cat = { id: 'cat:' + cid, label: name, sorts: SORTS };
        if (filterTags.length) cat.filters = [{ id: 'tag', label: '标签', options: filterTags }];
        cats.push(cat);
      }
    } catch (e) { if (isFatal(e)) throw e; }

    try {
      const j = await api('/v2/drama/topicList', { page: 1 }, ctx);
      const list = dataOf(j).list || [];
      let n = 0;
      for (const t of list) {
        if (!t || typeof t !== 'object') continue;
        const tid = str(t.id);
        const title = str(t.title);
        if (!tid || !title) continue;
        cats.push({ id: 'topic:' + tid, label: title });
        if (++n >= 60) break;
      }
    } catch (e) { if (isFatal(e)) throw e; }

    catCache = cats;
    catCacheAt = Date.now();
    return cats;
  }

  async function catalogList(params, ctx) {
    const page = cursorPage(params);
    const wanted = Number(params && params.limit);
    const size = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, 60) : LIST_SIZE;
    const id = str(params && params.categoryId) || 'all';

    if (id === 'limitedFree') return limitedFreePage(page, ctx, size);

    if (id.startsWith('topic:')) {
      const tid = Number(id.slice(6));
      if (!Number.isInteger(tid) || tid <= 0) throw new hg.PluginError('INVALID_ARGUMENT', '无效的专题 ID');
      const j = await api('/v2/drama/topicDetail', { id: tid, page: page, page_size: size }, ctx);
      return pageResult(j, cardOf);
    }

    if (id.startsWith('rank:')) {
      const tab = id.slice(5);
      if (!RANKS.some(r => r.id === tab)) throw new hg.PluginError('NOT_FOUND', '未知榜单');
      const j = await api('/v2/drama/rank', { tab, page: String(page) }, ctx);
      return pageResult(j, cardOf);
    }

    const body = { page: String(page), page_size: String(size) };

    if (id.startsWith('cat:')) {
      body.cat_id = id.slice(4);
      body.cat_union = '1';
    } else if (id !== 'all') {
      throw new hg.PluginError('NOT_FOUND', '未知分类');
    }

    const sort = str(params && params.sort);
    if (sort && sort !== 'default') body.order = sort;

    const filters = (params && params.filters) || {};
    if (Array.isArray(filters.tag) && filters.tag[0]) body.tag_id = String(filters.tag[0]);
    if (Array.isArray(filters.order) && filters.order[0]) body.order = String(filters.order[0]);

    const j = await api('/v2/drama/list', body, ctx);
    return pageResult(j, cardOf);
  }

  const catalog = { getCategories, list: catalogList };

  /* ───────── search ───────── */

  async function search(params, ctx) {
    const q = str(params && params.query);
    if (!q) return { items: [], next: null };
    const page = cursorPage(params);
    const wanted = Number(params && params.limit);
    const size = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, 100) : LIST_SIZE;
    const j = await api('/v2/drama/list', {
      keywords: q.slice(0, 50), page: String(page), page_size: String(size),
    }, ctx);
    return pageResult(j, cardOf);
  }

  const searchCapability = { search };

  /* ───────── media ───────── */

  function episodeLockInfo(e, d) {
    const canVip = flag(d.can_vip_watch) || flag(d.canVipWatch);
    const fullFree = flag(d.limited_free_full) || flag(d.limitedFreeFull);
    if (e.locked === true) return { locked: true, reason: '上游已锁定' };
    if (flag(e.bought) || flag(e.is_buy)) return { locked: false };
    if (fullFree) return { locked: false };

    const type = str(e.type).toLowerCase();
    const methods = Array.isArray(e.methods) ? e.methods : [];
    const methodTypes = methods
      .map(m => (m && typeof m === 'object' ? str(m.type).toLowerCase() : ''))
      .filter(Boolean);
    const freeish = type === 'free' || type === 'limited_free' || type === 'limited' || type === 'limitedfree'
      || methodTypes.indexOf('free') >= 0 || methodTypes.indexOf('limited_free') >= 0 || methodTypes.indexOf('limited') >= 0;
    if (freeish) return { locked: false };

    const vipish = type === 'vip' || methodTypes.indexOf('vip') >= 0;
    if (vipish) return canVip ? { locked: false } : { locked: true, reason: '需要黄豆会员账号' };

    const payable = type === 'coin' || type === 'buy' || type === 'point'
      || methodTypes.indexOf('coin') >= 0 || methodTypes.indexOf('gold') >= 0
      || methodTypes.indexOf('point') >= 0 || methodTypes.indexOf('score') >= 0;
    if (payable) {
      const prices = methods.map(m => (m && int(m.price))).filter(Boolean);
      return {
        locked: true,
        reason: prices.length ? ('需要 ' + prices.join('/') + ' 金币或积分解锁') : '需要金币或积分解锁',
      };
    }

    if (e.is_buy === false || e.is_buy === 'false' || e.is_buy === 0) {
      return { locked: true, reason: '当前账号无观看权限' };
    }
    return { locked: false };
  }

  async function getDetail(params, ctx) {
    const id = cleanId(params && params.id);
    if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品 ID');

    const j = await api('/drama/detail', { id }, ctx);
    const d = dataOf(j);
    const detailId = cleanId(d.id) || cleanId(d.drama_id) || id;
    const item = cardOf({ ...d, id: detailId });
    if (!item) throw new hg.PluginError('UPSTREAM_CHANGED', '黄豆详情结构异常');

    const episodes = [];
    const seen = {};
    const arr = Array.isArray(d.episodes) ? d.episodes : [];
    for (let i = 0; i < arr.length; i++) {
      const e = arr[i];
      if (!e || typeof e !== 'object') continue;
      const seq = int(e.seq) || i + 1;
      const idStr = String(seq);
      if (seen[idStr]) continue;
      seen[idStr] = true;

      const ep = {
        id: idStr,
        index: episodes.length + 1,
        episodeNumber: seq,
        label: str(e.name) || ('第' + seq + '集'),
      };
      const dur = int(e.duration) || int(e.duration_sec);
      if (dur) ep.durationSec = dur;
      const cov = fixUrl(str(e.cover) || str(e.cover_url) || str(e.thumb));
      if (cov) ep.thumbnail = { url: cov };

      const lock = episodeLockInfo(e, d);
      if (lock.locked) {
        ep.locked = true;
        ep.lockReason = lock.reason;
      }
      episodes.push(ep);
    }
    if (!episodes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '黄豆分集为空');

    item.entryEpisodeId = episodes[0].id;
    item.episodeCount = episodes.length;
    const declared = int(d.episode_count);
    item.totalEpisodes = declared || episodes.length;
    item.playlists = [{ id: 'main', kind: 'main', label: '正片', episodes }];

    return item;
  }

  function expOf(url) {
    try {
      const u = new URL(url);
      const v = Number(u.searchParams.get('exp'));
      if (Number.isFinite(v) && v > 0) return v * 1000;
    } catch {}
    return 0;
  }

  function looksPreview(url) {
    let s = str(url).toLowerCase();
    if (!s) return false;
    let path = s;
    try { path = new URL(s).pathname.toLowerCase(); } catch {}
    return /\/preview(?:[._/-]|$)/.test(path) || /(?:^|\/)preview\.(?:mp4|m3u8)$/.test(path);
  }

  async function resolvePlayback(params, ctx) {
    const id = cleanId(params && params.mediaId);
    const seq = str(params && params.episodeId);
    if (!id || !seq) throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品或分集');

    const j = await api('/drama/play', { id, seq }, ctx);
    const d = dataOf(j);

    const previewM3u8 = fixUrl(str(d.preview_m3u8));
    const mainM3u8 = fixUrl(str(d.m3u8));
    let lines = [];
    if (Array.isArray(d.lines)) {
      for (const l of d.lines) {
        if (!l || typeof l !== 'object') continue;
        const url = fixUrl(l.url);
        if (url) lines.push({ name: str(l.name) || 'line', url: url });
      }
    }
    if (!lines.length && mainM3u8) lines = [{ name: 'default', url: mainM3u8 }];

    let preview = flag(d.is_preview) || flag(d.isPreview)
      || !!(previewM3u8 && mainM3u8 && previewM3u8 === mainM3u8);
    let media = [];
    if (!preview) {
      media = lines.filter(l => !looksPreview(l.url));
      if (!media.length && lines.length) preview = true;
    }
    if (preview) {
      const session = await getSession();
      if (!session) throw new hg.PluginError('AUTH_REQUIRED', '需要登录黄豆会员账号观看完整分集');
      throw new hg.PluginError('CONTENT_LOCKED', '当前账号不是会员或该集未解锁，官方仅返回试看');
    }
    if (!media.length) throw new hg.PluginError('CONTENT_LOCKED', '黄豆没有返回可用的播放地址');

    const want = str(params && params.serverId);
    let chosen = media;
    if (want) {
      const hit = media.filter(l => l.name === want);
      if (hit.length) chosen = hit;
    }

    const servers = [];
    const seenServers = {};
    for (const l of media) {
      const name = l.name || 'line';
      if (!seenServers[name]) {
        seenServers[name] = true;
        servers.push({ id: name, label: name });
      }
    }

    const streams = [];
    const seenUrls = {};
    const headers = mediaHeaders();
    for (const l of chosen) {
      const url = l.url;
      if (!url || seenUrls[url]) continue;
      seenUrls[url] = true;
      const name = l.name || 'line';
      streams.push({
        url: url,
        kind: 'media',
        format: 'hls',
        codec: 'h264',
        label: name,
        serverId: name,
        headers: headers,
      });
    }
    if (!streams.length) throw new hg.PluginError('CONTENT_LOCKED', '黄豆没有返回可用的播放地址');

    const out = { streams: streams };
    if (servers.length) out.servers = servers;
    const duration = int(d.duration);
    if (duration) out.durationSec = duration;
    const exp = expOf(streams[0].url);
    if (exp) out.expiresAt = exp;
    return out;
  }

  function matchUrl(params) {
    let u;
    try { u = new URL(str(params && params.url)); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'c4d5heq9z4.cc' && host !== 'kkdrep8cb2.cc') return null;

    let path = u.pathname || '/';
    let query = u.searchParams;
    if (u.hash) {
      const h = u.hash.replace(/^#/, '');
      const qi = h.indexOf('?');
      if (qi >= 0) {
        if (h.charAt(0) === '/') path = h.slice(0, qi);
        try { query = new URL('https://x/?' + h.slice(qi + 1)).searchParams; } catch {}
      } else if (h.charAt(0) === '/') {
        path = h;
      }
    }
    if (path.indexOf('/api/') >= 0) return null;

    if (query) {
      const id = cleanId(
        query.get('drama_id') || query.get('dramaId') || query.get('series_id')
        || query.get('seriesId') || query.get('id'),
      );
      if (id && /(^|\/)(video|drama|detail|series|play)(\/|$)/i.test(path)) return { mediaId: id };
    }
    const m = path.match(/\/(?:drama|video|series)\/([A-Za-z0-9_-]{4,64})(?:\/|$)/);
    if (m) {
      const id = cleanId(m[1]);
      if (id) return { mediaId: id };
    }
    return null;
  }

  const media = { getDetail, resolvePlayback, matchUrl };

  /* ───────── endpoints ───────── */

  const endpoints = {
    list: async () => ENDPOINTS.map(e => ({ id: e.id, label: e.label, url: e.url })),
  };

  const auth = {
    getMethods() { return authMethods(); },
    submit(params, ctx) { return authSubmit(params, ctx); },
    getProfile(params, ctx) { return getAuthProfile(ctx); },
    async logout() { await clearSession(); },
  };

  return {
    endpoints,
    auth,
    home,
    feed: { list: feedList },
    catalog,
    search: searchCapability,
    media,
  };
};
