// 黄果短剧中转：在服务器侧完成抓取与整形，插件只带 key 取数据
import https from 'node:https'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { config } from './config.mjs'
import { RelayError } from './upstream.mjs'

const SITE = config.huangguoSite || 'https://huangguoai.com'
const HOST = (() => {
  try {
    return new URL(SITE).hostname
  } catch {
    return 'huangguoai.com'
  }
})()
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

// 站点在国内被 SNI 阻断：所有到站点的请求都经过 WARP 的 socks5，并且用 DoH 解析出的真实 IP 建连
const warpAgent = config.huangguoProxy ? new SocksProxyAgent(config.huangguoProxy, { keepAlive: true }) : null
const STATIC_IPS = String(config.huangguoIps || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

let ipState = { at: 0, ips: STATIC_IPS.slice() }

function rawRequest(host, port, path, opts = {}) {
  return new Promise((resolve, reject) => {
    const method = opts.method || 'GET'
    const body = opts.body
    const headers = { Host: opts.hostHeader || host, ...(opts.headers || {}) }
    if (body) headers['Content-Length'] = Buffer.byteLength(body)

    const req = https.request(
      {
        host,
        port,
        path,
        method,
        agent: opts.agent || undefined,
        servername: opts.servername || undefined,
        headers,
        timeout: opts.timeoutMs || 15000,
      },
      (res) => {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (d) => {
          buf += d
          if (buf.length > 6 * 1024 * 1024) req.destroy(new Error('响应过大'))
        })
        res.on('end', () => resolve({ status: res.statusCode || 0, text: buf }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

// DoH 也走 WARP，否则国内拿不到干净结果
async function dohQuery(name) {
  const res = await rawRequest('1.1.1.1', 443, '/dns-query?name=' + encodeURIComponent(name) + '&type=A', {
    agent: warpAgent,
    servername: 'cloudflare-dns.com',
    hostHeader: '1.1.1.1',
    headers: { accept: 'application/dns-json' },
    timeoutMs: 8000,
  })
  const j = JSON.parse(res.text)
  return (j.Answer || []).filter((a) => a.type === 1).map((a) => a.data).filter(Boolean)
}

async function resolveIps(force) {
  if (!force && ipState.ips.length && Date.now() - ipState.at < 6 * 3600 * 1000) return ipState.ips
  let ips = []
  try {
    ips = await dohQuery(HOST)
  } catch {
    /* DoH 失败就用静态 IP */
  }
  if (!ips.length) ips = STATIC_IPS.slice()
  if (ips.length) ipState = { at: Date.now(), ips }
  return ips
}

const IMAGE_KEY_ASCII = 'f5d965df75336270'
const IMAGE_IV_ASCII = '97b60394abc2fbe1'
const IMAGE_HOSTS = ['pic.qnlycc.cn', 'pic.drleao.cn', 'pic.eanfog.cn', 'pic.zdmhyg.cn', 'pic.tuafjz.cn']

const SORTS = [
  { id: 'latest', label: '最近更新' },
  { id: 'hot', label: '当前最热' },
  { id: 'original', label: '小蓝原创' },
]

const RANKS = [
  { id: 'rank:hot', label: '热播榜' },
  { id: 'rank:recommend', label: '推荐榜' },
  { id: 'rank:potential', label: '潜力榜' },
]

const FALLBACK_CATEGORIES = [
  { id: '24', label: '短剧', route: 'ai-duanju' },
  { id: '25', label: '漫剧', route: 'ai-manju' },
  { id: '26', label: 'AI换脸', route: 'ai-huanlian' },
  { id: '27', label: 'AI魔改', route: 'ai-mogai' },
]

// ---- 缓存 ----------------------------------------------------------------

const cache = new Map()
const inflight = new Map()

function cacheGet(key, ttlSec) {
  const hit = cache.get(key)
  if (!hit) return undefined
  if (ttlSec > 0 && Date.now() - hit.at > ttlSec * 1000) {
    cache.delete(key)
    return undefined
  }
  return hit.value
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value })
  if (cache.size > 2000) {
    const rows = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)
    for (let i = 0; i < 200; i++) cache.delete(rows[i][0])
  }
}

// 上游健康统计：后台和 /health 都能看到黄果这条链路的实时状况
const stats = {
  lastOkAt: 0,
  lastErrAt: 0,
  lastErr: '',
  lastMs: 0,
  okCount: 0,
  errCount: 0,
  staleServed: 0,
}

async function cached(key, ttlSec, producer) {
  // ttl <= 0 表示不缓存（播放地址带 auth_key，不能复用）
  if (!(ttlSec > 0)) return producer()

  const hit = cacheGet(key, ttlSec)
  if (hit !== undefined) return hit

  // 过期的旧值留着兜底：上游抖一下不该让客户看到空白
  const stale = cache.get(key)
  if (inflight.has(key)) return inflight.get(key)

  const started = Date.now()
  const task = (async () => {
    try {
      const value = await producer()
      cacheSet(key, value)
      stats.lastOkAt = Date.now()
      stats.lastMs = stats.lastOkAt - started
      stats.okCount++
      return value
    } catch (err) {
      stats.lastErrAt = Date.now()
      stats.lastErr = String((err && err.message) || err)
      stats.errCount++
      if (stale && stale.value !== undefined) {
        stats.staleServed++
        console.warn('[huangguo] 上游失败，先返回旧缓存 ' + key + ' → ' + stats.lastErr)
        return stale.value
      }
      throw err
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, task)
  return task
}

export function health() {
  const now = Date.now()
  const fresh = stats.lastOkAt > 0 && now - stats.lastOkAt < 10 * 60 * 1000
  return {
    ok: fresh,
    lastOkAt: stats.lastOkAt,
    lastErrorAt: stats.lastErrAt,
    lastError: stats.lastErr,
    lastLatencyMs: stats.lastMs,
    okCount: stats.okCount,
    errCount: stats.errCount,
    staleServed: stats.staleServed,
    ips: ipState.ips,
    proxy: config.huangguoProxy || '',
    cacheEntries: cache.size,
  }
}

// ---- 基础请求 ------------------------------------------------------------

function headers() {
  return {
    Accept: 'application/json, text/plain, */*',
    'User-Agent': UA,
    Referer: SITE + '/',
    Origin: SITE,
  }
}

async function fetchJson(path, opts = {}) {
  const search = new URLSearchParams()
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v === undefined || v === null || v === '') continue
      search.set(k, String(v))
    }
  }
  const qs = search.toString()
  const fullPath = qs ? path + '?' + qs : path
  const method = opts.method || 'GET'
  const body = method === 'POST' ? JSON.stringify(opts.body || {}) : null
  const reqHeaders = { ...headers(), ...(body ? { 'Content-Type': 'application/json' } : {}) }

  const attempt = async (ips) => {
    let lastErr = null
    for (const ip of ips) {
      try {
        return await rawRequest(ip, 443, fullPath, {
          method,
          body,
          headers: reqHeaders,
          agent: warpAgent,
          servername: HOST,
          hostHeader: HOST,
          timeoutMs: opts.timeoutMs || 15000,
        })
      } catch (err) {
        lastErr = err
      }
    }
    throw lastErr || new Error('没有可用出口 IP')
  }

  let res
  try {
    const ips = await resolveIps(false)
    if (!ips.length) throw new Error('DNS 解析为空')
    res = await attempt(ips)
    if (!res.status) throw new Error('空响应')
  } catch (err) {
    // 失败一次就强制刷新 IP 再试一轮（CloudFront 的 IP 会变）
    try {
      const ips2 = await resolveIps(true)
      res = await attempt(ips2)
    } catch (err2) {
      throw new RelayError('UPSTREAM_ERROR', '黄果站点连不上：' + (err2.message || err.message), 502)
    }
  }

  if (res.status === 404) throw new RelayError('NOT_FOUND', '内容不存在', 404)
  if (res.status !== 200) {
    throw new RelayError('UPSTREAM_ERROR', (opts.label || '站点') + '暂时不可用（HTTP ' + res.status + '）', 502)
  }

  let parsed
  try {
    parsed = JSON.parse(res.text)
  } catch {
    throw new RelayError('UPSTREAM_CHANGED', (opts.label || '站点') + '返回的不是 JSON', 502)
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.status !== 'number') {
    throw new RelayError('UPSTREAM_CHANGED', (opts.label || '站点') + '返回结构已变化', 502)
  }
  if (parsed.status !== 1) {
    const msg = typeof parsed.msg === 'string' ? parsed.msg : ''
    if (msg.indexOf('不存在') >= 0) throw new RelayError('NOT_FOUND', msg || '内容不存在', 404)
    if (msg.indexOf('播放参数') >= 0) throw new RelayError('INVALID_ARGUMENT', msg, 400)
    throw new RelayError('UPSTREAM_ERROR', msg || (opts.label || '站点') + '返回失败', 502)
  }
  return parsed.data === undefined ? null : parsed.data
}

// ---- 数据整形 ------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)
const trim = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
const pageOf = (v) => {
  const n = parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}
const sizeOf = (v) => {
  const n = parseInt(v, 10)
  if (!Number.isFinite(n) || n <= 0) return 20
  return Math.min(n, 50)
}

function toMs(value) {
  const raw = trim(value)
  if (!raw) return undefined
  const ms = Date.parse(raw.replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : undefined
}

function stripAuthKey(url) {
  const raw = String(url || '')
  if (raw.indexOf('auth_key=') < 0) return raw
  const q = raw.indexOf('?')
  if (q < 0) return raw
  const kept = raw.slice(q + 1).split('&').filter((kv) => kv && kv.indexOf('auth_key=') !== 0)
  return kept.length ? raw.slice(0, q) + '?' + kept.join('&') : raw.slice(0, q)
}

function imageHost(host) {
  const h = String(host || '').toLowerCase()
  if (h.indexOf('pic.') === 0) return true
  return IMAGE_HOSTS.indexOf(h) >= 0
}

function coverRef(url) {
  if (typeof url !== 'string' || !url) return undefined
  let host = ''
  try {
    host = new URL(url).hostname
  } catch {
    return url
  }
  if (!imageHost(host)) return url
  return {
    url: stripAuthKey(url),
    transform: {
      type: 'aes-cbc',
      key: Buffer.from(IMAGE_KEY_ASCII, 'utf8').toString('base64'),
      iv: Buffer.from(IMAGE_IV_ASCII, 'utf8').toString('base64'),
      padding: 'none',
    },
  }
}

function tagsOf(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const t of raw) {
    const name = trim(typeof t === 'string' ? t : t && (t.name || t.title))
    if (name && out.length < 20) out.push(name.slice(0, 30))
  }
  return out.length ? out : undefined
}

function authorOf(raw) {
  if (!raw || typeof raw !== 'object' || !raw.name) return undefined
  const a = { id: raw.id != null ? String(raw.id) : String(raw.name), name: String(raw.name) }
  const avatar = coverRef(raw.avatar)
  if (avatar) a.avatar = avatar
  const followers = num(raw.followers)
  if (followers != null) a.followers = followers
  return a
}

function mediaItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rawId = raw.id != null ? raw.id : raw.video_id
  const id = rawId != null ? String(rawId) : ''
  const title = trim(raw.title)
  if (!id || !title) return null

  const item = { id, title, type: 'short', entryEpisodeId: '1' }

  const cover = coverRef(raw.cover)
  if (cover) item.cover = cover
  if (raw.description) item.description = String(raw.description)

  const tags = tagsOf(raw.tags)
  if (tags) item.tags = tags

  const score = num(raw.score)
  if (score != null && score > 0) item.score = score

  const created = toMs(raw.created_at)
  if (created != null) {
    item.publishedAt = created
    item.year = new Date(created).getFullYear()
  }

  if (raw.is_finished === true) item.status = 'finished'
  else if (raw.is_finished === false) item.status = 'ongoing'

  const epCount = num(raw.episode_count)
  if (epCount != null && epCount > 0) item.episodeCount = epCount
  const totalEp = num(raw.total_episodes)
  if (totalEp != null && totalEp > 0) item.totalEpisodes = totalEp
  const duration = num(raw.duration)
  if (duration != null && duration > 0) item.durationSec = duration

  const stats = {}
  const plays = num(raw.hot)
  if (plays != null) {
    stats.plays = plays
    stats.hot = plays
  }
  const likes = num(raw.like_count)
  if (likes != null) stats.likes = likes
  const favorites = num(raw.collect_count)
  if (favorites != null) stats.favorites = favorites
  const comments = num(raw.comment_count)
  if (comments != null) stats.comments = comments

  const metrics = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null
  if (metrics) {
    const mPlay = num(metrics.play)
    if (mPlay != null) {
      stats.plays = mPlay
      if (stats.hot == null) stats.hot = mPlay
    }
    const mLike = num(metrics.like)
    if (mLike != null) stats.likes = mLike
    const mCollect = num(metrics.collect)
    if (mCollect != null) stats.favorites = mCollect
    const mComment = num(metrics.comment)
    if (mComment != null) stats.comments = mComment
  }
  if (Object.keys(stats).length) item.stats = stats

  const author = authorOf(raw.author)
  if (author) item.author = author

  if (raw.is_original === 1 || raw.is_original === true) item.badge = '原创'
  else if (raw.is_hot === 1 || raw.is_hot === true) item.badge = '热播'
  else if (num(raw.rank) != null && num(raw.rank) > 0) item.badge = '#' + num(raw.rank)

  return item
}

function mapItems(data) {
  let rows = []
  if (Array.isArray(data)) rows = data
  else if (data && Array.isArray(data.items)) rows = data.items
  else if (data && Array.isArray(data.list)) rows = data.list
  const out = []
  const seen = new Set()
  for (const row of rows) {
    const item = mediaItem(row)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
    if (out.length >= 100) break
  }
  return out
}

function nextOf(pagination, page) {
  if (!pagination || typeof pagination !== 'object') return null
  const pages = num(pagination.pages)
  if (pages != null && pages > 0) return page < pages ? String(page + 1) : null
  const total = num(pagination.total)
  const size = num(pagination.size) || 20
  if (total != null) return page * size < total ? String(page + 1) : null
  return null
}

function pageResult(data, page) {
  return { items: mapItems(data), next: nextOf(data && data.pagination, page) }
}

function episodesOf(detail) {
  const rows = detail && Array.isArray(detail.episodes) ? detail.episodes : []
  const list = []
  for (const ep of rows) {
    if (!ep || typeof ep !== 'object') continue
    const no = num(ep.ep_num)
    if (no == null || no <= 0) continue
    const e = { id: String(no), index: 0, episodeNumber: no, label: String(no) }
    if (ep.title) e.title = String(ep.title)
    const dur = num(ep.duration)
    if (dur != null && dur > 0) e.durationSec = dur
    if (ep.status === 0) {
      e.locked = true
      e.lockReason = '暂不可播'
    }
    list.push(e)
  }
  list.sort((a, b) => a.episodeNumber - b.episodeNumber)
  list.forEach((e, i) => { e.index = i + 1 })
  if (list.length) return list

  const count = num(detail && detail.episode_count) || 1
  const fallback = []
  for (let n = 1; n <= count && n <= 5000; n++) fallback.push({ id: String(n), index: n, episodeNumber: n, label: String(n) })
  return fallback
}

function authExpiryOf(url) {
  const m = String(url || '').match(/[?&]auth_key=(\d{9,})-/)
  if (!m) return null
  const ts = Number(m[1])
  if (!Number.isFinite(ts) || ts <= 0) return null
  // 同上：时间戳是签发时刻，按 5 分钟报过期时间
  return ts * 1000 + 5 * 60 * 1000
}

function sortQuery(query, sort) {
  if (sort === 'hot') query.sort = 'hot_window'
  else if (sort === 'original') {
    query.sort = 'hot_window'
    query.is_original = 1
  } else if (!query.sort) {
    // 上游现在要求必须带 sort，否则返回「获取视频列表失败」
    query.sort = 'new'
  }
  return query
}

// ---- 分类 ----------------------------------------------------------------

let cateCache = null

async function categories() {
  if (cateCache) return cateCache
  let rows = []
  try {
    const data = await fetchJson('/api/site/categories/video', { label: '分类' })
    if (Array.isArray(data)) rows = data
    else if (data && Array.isArray(data.items)) rows = data.items
  } catch {
    /* 失败时用兜底 */
  }
  const out = []
  for (const row of rows) {
    if (!row || row.id == null) continue
    out.push({
      id: String(row.id),
      label: String(row.name || row.title || row.id),
      route: row.route ? String(row.route) : '',
    })
  }
  cateCache = out.length ? out : FALLBACK_CATEGORIES.slice()
  return cateCache
}

// 源站有若干空壳分类（AI魔改、AI换脸这类 total=0），点进去只有「暂无内容」。
// 每个分类探一条，有内容才保留；探测失败时不误删。
async function liveCategories() {
  return cached('hg:livecats', 1800, async () => {
    const cats = await categories()
    const checks = await Promise.all(
      cats.map(async (c) => {
        try {
          const data = await fetchJson('/api/videos', {
            query: { cate_id: c.id, page: 1, size: 1 },
            label: '分类探测',
            timeoutMs: 12000,
          })
          const rows = data && Array.isArray(data.items) ? data.items.length : 0
          const total = data && data.pagination ? Number(data.pagination.total) || 0 : 0
          return rows > 0 || total > 0
        } catch {
          return true
        }
      })
    )
    const kept = cats.filter((c, i) => checks[i])
    return kept.length ? kept : cats
  })
}

// ---- 对外能力 ------------------------------------------------------------

export async function getCategories() {
  return cached('hg:cats', 1800, async () => {
    const cats = await liveCategories()
    const out = [{ id: 'all', label: '全部', sorts: SORTS }]
    for (const c of cats) out.push({ id: c.id, label: c.label, sorts: SORTS })
    out.push({ id: 'ranks', label: '排行榜', children: RANKS })
    return out
  })
}

export function getFilters(categoryId) {
  const id = String(categoryId || 'all')
  if (id === 'all' || /^\d+$/.test(id)) return { sorts: SORTS }
  return {}
}

export async function getList(categoryId, page, sort, limit) {
  const id = String(categoryId || 'all')
  const p = pageOf(page)
  const size = sizeOf(limit)

  if (id === 'ranks' || id.startsWith('rank:')) {
    const type = id === 'ranks' ? 'hot' : id.slice(5)
    return cached('hg:rank:' + type, config.ttl.list, async () => {
      const data = await fetchJson('/api/ranks/' + encodeURIComponent(type), { label: '榜单' })
      return { items: mapItems(data), next: null }
    })
  }

  const query = sortQuery({ page: p, size }, sort)
  if (/^\d+$/.test(id)) query.cate_id = id

  const key = 'hg:list:' + JSON.stringify(query)
  return cached(key, config.ttl.list, async () => {
    const data = await fetchJson('/api/videos', { query, label: '分类' })
    return pageResult(data, p)
  })
}

export async function getFeed(page, limit) {
  const p = pageOf(page)
  const size = sizeOf(limit)
  return cached('hg:feed:' + p + ':' + size, config.ttl.list, async () => {
    const data = await fetchJson('/api/videos', { query: { page: p, size }, label: '推荐' })
    return pageResult(data, p)
  })
}

export async function getSection(sectionId, page, limit) {
  const id = String(sectionId || '')
  const p = pageOf(page)
  const size = sizeOf(limit)

  if (id === 'latest') {
    return cached('hg:latest:' + p + ':' + size, config.ttl.list, async () => {
      const data = await fetchJson('/api/videos', { query: { page: p, size }, label: '最近更新' })
      return pageResult(data, p)
    })
  }
  if (id.startsWith('cate:')) {
    const cateId = id.slice(5)
    return cached('hg:cate:' + cateId + ':' + p + ':' + size, config.ttl.list, async () => {
      const data = await fetchJson('/api/videos', { query: { cate_id: cateId, page: p, size }, label: '分类' })
      return pageResult(data, p)
    })
  }
  if (id.startsWith('rank:')) {
    const type = id.slice(5)
    return cached('hg:ranksec:' + type, config.ttl.list, async () => {
      const data = await fetchJson('/api/ranks/' + encodeURIComponent(type), { label: '榜单' })
      return { items: mapItems(data), next: null }
    })
  }
  return { items: [], next: null }
}

export async function getHome() {
  return cached('hg:home', config.ttl.home, async () => {
    const cats = await liveCategories()

    const tasks = [
      fetchJson('/api/ranks/hot', { label: '热播榜' }).catch(() => null),
      fetchJson('/api/videos', { query: { page: 1, size: 20 }, label: '最近更新' }).catch(() => null),
    ]
    // 分类区最多取 4 个，避免一次打太多上游
    const picked = cats.slice(0, 4)
    for (const c of picked) {
      tasks.push(fetchJson('/api/videos', { query: { cate_id: c.id, page: 1, size: 12 }, label: c.label }).catch(() => null))
    }
    const done = await Promise.all(tasks)

    const sections = []
    const hotItems = mapItems(done[0])
    if (hotItems.length) {
      sections.push({
        id: 'rank:hot',
        title: '热播榜',
        layout: 'banner',
        imageAspect: 'portrait',
        items: hotItems.slice(0, 8).map((it) => {
          const copy = { ...it }
          if (!copy.backdrop && copy.cover) copy.backdrop = copy.cover
          return copy
        }),
      })
    }

    const latestItems = mapItems(done[1])
    if (latestItems.length) {
      sections.push({
        id: 'latest',
        title: '最近更新',
        layout: 'grid',
        imageAspect: 'portrait',
        items: latestItems,
        more: true,
      })
    }

    picked.forEach((c, i) => {
      const items = mapItems(done[2 + i])
      if (!items.length) return
      sections.push({
        id: 'cate:' + c.id,
        title: c.label,
        layout: 'row',
        imageAspect: 'portrait',
        items,
        more: true,
      })
    })

    if (!sections.length) throw new RelayError('UPSTREAM_ERROR', '首页暂时没有内容', 502)
    return { items: sections, next: null }
  })
}

export async function getSearch(query, page, limit) {
  const q = trim(query)
  if (!q) return { items: [], next: null }
  const p = pageOf(page)
  const size = sizeOf(limit)
  return cached('hg:search:' + q + ':' + p + ':' + size, config.ttl.list, async () => {
    const data = await fetchJson('/api/search', { query: { q, page: p, size }, label: '搜索' })
    return pageResult(data, p)
  })
}

export async function getTrending() {
  return cached('hg:trending', 1800, async () => {
    try {
      const data = await fetchJson('/api/search/hot', { label: '热搜' })
      const rows = data && Array.isArray(data.items) ? data.items : []
      const words = []
      for (const r of rows) {
        const w = typeof r === 'string' ? r : r && r.word
        if (w) words.push(String(w))
      }
      return words
    } catch {
      return []
    }
  })
}

export async function getDetail(id) {
  const mediaId = String(id || '').trim()
  if (!mediaId) throw new RelayError('INVALID_ARGUMENT', '缺少作品 ID', 400)

  return cached('hg:detail:' + mediaId, config.ttl.detail, async () => {
    const data = await fetchJson('/api/videos/' + encodeURIComponent(mediaId), { label: '详情' })
    if (!data || typeof data !== 'object') throw new RelayError('UPSTREAM_CHANGED', '详情结构已变化', 502)

    const item = mediaItem({ ...data, id: data.id != null ? data.id : mediaId })
    if (!item) throw new RelayError('UPSTREAM_CHANGED', '详情结构已变化', 502)

    const counts = data.counts
    if (counts && typeof counts === 'object') {
      item.stats = item.stats || {}
      const hot = num(counts.hot)
      if (hot != null) {
        item.stats.hot = hot
        item.stats.plays = hot
      }
      const like = num(counts.like)
      if (like != null) item.stats.likes = like
      const collect = num(counts.collect)
      if (collect != null) item.stats.favorites = collect
      const comment = num(counts.comment)
      if (comment != null) item.stats.comments = comment
    }

    const interaction = data.interaction
    if (interaction && typeof interaction === 'object') {
      item.interaction = { liked: interaction.liked === true, favorited: interaction.collected === true }
    }

    const episodes = episodesOf(data)
    const detail = { ...item, playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }] }
    if (episodes.length) {
      if (!detail.episodeCount || detail.episodeCount < episodes.length) detail.episodeCount = episodes.length
      if (!detail.totalEpisodes) detail.totalEpisodes = episodes.length
    }

    const people = []
    const actors = Array.isArray(data.actors) ? data.actors : []
    for (const a of actors) {
      const name = typeof a === 'string' ? a : a && (a.name || a.actor_name)
      if (name) people.push({ name: String(name), role: '演员' })
      if (people.length >= 20) break
    }
    if (people.length) detail.people = people

    return detail
  })
}

export async function getPlay(id, episodeId, codecs) {
  const mediaId = String(id || '').trim()
  if (!mediaId) throw new RelayError('INVALID_ARGUMENT', '缺少作品 ID', 400)
  const ep = parseInt(episodeId, 10)
  if (!Number.isFinite(ep) || ep <= 0) throw new RelayError('INVALID_ARGUMENT', '分集无效', 400)

  // 上游要求空 JSON body：带 id/ep 会被判“播放参数无效”
  const data = await fetchJson(
    '/api/videos/' + encodeURIComponent(mediaId) + '/episodes/' + ep + '/playback',
    { method: 'POST', body: {}, label: '播放', timeoutMs: 15000 }
  )

  const raw = data && data.streams
  if (!raw || typeof raw !== 'object') throw new RelayError('UPSTREAM_CHANGED', '播放结构已变化', 502)

  const declared = Array.isArray(codecs) ? codecs : []
  const preferHevc = declared.length === 0 || declared.indexOf('hevc') >= 0
  const order = preferHevc ? ['hevc', 'main', 'preview'] : ['main', 'hevc', 'preview']

  const streams = []
  const seen = new Set()
  for (const key of order) {
    const url = raw[key]
    if (typeof url !== 'string' || !url || seen.has(url)) continue
    seen.add(url)
    const stream = {
      url,
      kind: 'media',
      format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
      label: key === 'hevc' ? 'HEVC 高清' : key === 'preview' ? '预览' : '正片',
      headers: headers(),
    }
    if (key === 'hevc') {
      stream.codec = 'hevc'
      stream.quality = 'high'
    } else {
      stream.quality = key === 'preview' ? 'low' : 'normal'
    }
    streams.push(stream)
  }

  if (!streams.length) throw new RelayError('CONTENT_LOCKED', '没拿到播放地址，可能尚未更新', 404)

  const out = { streams }
  let expireMs = null
  const apiTs = num(data.timestamp)
  if (apiTs != null) expireMs = apiTs * 1000
  for (const s of streams) {
    const t = authExpiryOf(s.url)
    if (t != null && (expireMs == null || t < expireMs)) expireMs = t
  }
  if (expireMs != null) expireMs -= 120 * 1000
  if (expireMs != null && expireMs > Date.now()) out.expiresAt = expireMs
  return out
}

export async function getArticles(page, limit) {
  const p = pageOf(page)
  const size = sizeOf(limit)
  return cached('hg:articles:' + p + ':' + size, config.ttl.list, async () => {
    const data = await fetchJson('/api/posts', { query: { page: p, size }, label: '图文' })
    const rows = data && Array.isArray(data.items) ? data.items : []
    const items = []
    for (const row of rows) {
      if (!row || row.id == null) continue
      const item = { id: String(row.id), title: String(row.title || '图文') }
      const cover = coverRef(row.cover)
      if (cover) item.cover = cover
      if (row.desc) item.summary = String(row.desc).slice(0, 500)
      const tags = tagsOf(row.tags)
      if (tags) item.tags = tags
      const published = toMs(row.publish_time || row.created_at)
      if (published != null) item.publishedAt = published
      const hot = num(row.hot)
      if (hot != null) item.stats = { hot }
      items.push(item)
      if (items.length >= 100) break
    }
    return { items, next: nextOf(data && data.pagination, p) }
  })
}

export async function getArticle(id) {
  const postId = String(id || '').trim()
  if (!postId) throw new RelayError('INVALID_ARGUMENT', '缺少图文 ID', 400)
  return cached('hg:article:' + postId, config.ttl.detail, async () => {
    const data = await fetchJson('/api/posts/' + encodeURIComponent(postId), { label: '图文详情' })
    if (!data || typeof data !== 'object') throw new RelayError('NOT_FOUND', '图文不存在', 404)
    const detail = { id: postId, title: String(data.title || '图文') }
    const cover = coverRef(data.cover)
    if (cover) detail.cover = cover
    const body = typeof data.content === 'string' ? data.content : ''
    if (body) {
      if (/<\/?(p|div|br|img|h[1-6]|ul|ol|li|blockquote)\b/i.test(body)) detail.contentHtml = body
      else detail.contentText = body
    } else if (data.desc) {
      detail.contentText = String(data.desc)
    }
    const tags = tagsOf(data.tags)
    if (tags) detail.tags = tags
    const published = toMs(data.publish_time || data.created_at)
    if (published != null) detail.publishedAt = published
    return detail
  })
}

export function cacheStats() {
  return { entries: cache.size, inflight: inflight.size }
}
