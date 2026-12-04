// 红果短剧中转：后端是本地运行的 hongguo-web（纯 JS 签名 + CENC 解密），
// relay 只负责调用它、整形数据、并把播放流代理给客户端。
import { config } from './config.mjs'
import { RelayError } from './upstream.mjs'
import { prewarm, setDuration, ensureStarted } from './hongguo-hls.mjs'

const BASE = String(config.hongguoBackend || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const API_KEY = String(config.hongguoApiKey || '')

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
  if (cache.size > 1200) {
    const rows = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)
    for (let i = 0; i < 120; i++) cache.delete(rows[i][0])
  }
}

async function cached(key, ttlSec, producer) {
  if (!(ttlSec > 0)) return producer()
  const hit = cacheGet(key, ttlSec)
  if (hit !== undefined) return hit
  const stale = cache.get(key)
  if (inflight.has(key)) return inflight.get(key)
  const task = (async () => {
    try {
      const value = await producer()
      cacheSet(key, value)
      return value
    } catch (err) {
      if (stale) return stale.value
      throw err
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, task)
  return task
}

async function backend(path, params = {}, timeoutMs = 20000) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  const url = BASE + path + (qs.toString() ? '?' + qs.toString() : '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'x-api-key': API_KEY, Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res.ok) {
      if (res.status === 404) throw new RelayError('NOT_FOUND', '内容不存在', 404)
      throw new RelayError('UPSTREAM_ERROR', '红果后端返回 ' + res.status, 502)
    }
    return await res.json()
  } catch (err) {
    if (err instanceof RelayError) throw err
    throw new RelayError('UPSTREAM_ERROR', '红果后端连不上：' + err.message, 502)
  } finally {
    clearTimeout(timer)
  }
}

// ---- 整形 ----
function toItem(row) {
  if (!row) return null
  const id = String(row.series_id || row.id || '')
  const title = String(row.title || '').trim()
  if (!id || !title) return null
  const item = { id, title, type: 'series' }
  if (row.cover) item.cover = String(row.cover)
  const tags = []
  if (Array.isArray(row.tags)) for (const t of row.tags) if (t) tags.push(String(t))
  if (row.copyright) tags.push(String(row.copyright))
  if (tags.length) item.tags = tags.slice(0, 5)
  const epCount = Number(row.episode_cnt)
  if (Number.isFinite(epCount) && epCount > 0) {
    item.episodeCount = epCount
    item.totalEpisodes = epCount
  }
  const score = Number(row.score)
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score
  const plays = Number(row.play_cnt)
  if (Number.isFinite(plays) && plays > 0) item.stats = { plays }
  if (row.abstract) item.description = String(row.abstract).slice(0, 400)
  else if (row.abstract_text) item.description = String(row.abstract_text).slice(0, 400)
  item.entryEpisodeId = '1'
  return item
}

function itemsOf(payload) {
  const rows = (payload && (payload.items || payload.results)) || []
  return rows.map(toItem).filter(Boolean)
}

// ---- 对外能力 ----
export async function getHome() {
  return cached('hg2:home', 300, async () => {
    const [hot, latest] = await Promise.all([
      backend('/rank', { board: 'hot', limit: 12 }).catch(() => null),
      backend('/latest', { limit: 20 }).catch(() => null),
    ])
    const sections = []
    const hotItems = itemsOf(hot)
    if (hotItems.length) {
      sections.push({
        id: 'rank:hot',
        title: (hot && hot.name) || '热播榜',
        layout: 'banner',
        imageAspect: 'portrait',
        items: hotItems.slice(0, 8),
      })
    }
    const latestItems = itemsOf(latest)
    if (latestItems.length) {
      sections.push({ id: 'latest', title: '今日上新', layout: 'grid', imageAspect: 'portrait', items: latestItems, more: true })
    }
    for (const [board, title] of [['recommend', '推荐榜'], ['new', '新剧榜']]) {
      const data = await backend('/rank', { board, limit: 12 }).catch(() => null)
      const items = itemsOf(data)
      if (items.length) {
        sections.push({ id: 'rank:' + board, title, layout: 'row', imageAspect: 'portrait', items, more: true })
      }
    }
    if (!sections.length) throw new RelayError('UPSTREAM_ERROR', '红果暂时没有内容', 502)
    return { items: sections, next: null }
  })
}

export async function getSection(sectionId, page) {
  const id = String(sectionId || '')
  const p = Math.max(1, Number(page) || 1)
  if (id === 'latest') {
    const data = await backend('/latest', { limit: 20 })
    return { items: itemsOf(data), next: null }
  }
  const m = id.match(/^rank:(.+)$/)
  if (m) {
    const data = await backend('/rank', { board: m[1], limit: 20 })
    return { items: itemsOf(data), next: null }
  }
  return { items: [], next: null }
}

export async function getCategories() {
  return [
    { id: 'short_play', label: '短剧' },
    { id: 'comic_series', label: '漫剧' },
    { id: 'ai_series', label: 'AI短剧' },
    { id: 'rank:hot', label: '热播榜' },
    { id: 'rank:recommend', label: '推荐榜' },
    { id: 'rank:new', label: '新剧榜' },
  ]
}

export async function getList(categoryId, page) {
  const id = String(categoryId || 'short_play')
  const p = Math.max(1, Number(page) || 1)
  if (id.startsWith('rank:')) {
    const data = await backend('/rank', { board: id.slice(5), limit: 20 })
    return { items: itemsOf(data), next: null }
  }
  const data = await cached('hg2:browse:' + id + ':' + p, 180, () =>
    backend('/browse', { genre: id, offset: (p - 1) * 20, limit: 20 })
  )
  const items = itemsOf(data)
  return { items, next: items.length >= 20 ? String(p + 1) : null }
}

export async function getSearch(query, page) {
  const q = String(query || '').trim()
  if (!q) return { items: [], next: null }
  const p = Math.max(1, Number(page) || 1)
  const data = await cached('hg2:search:' + q + ':' + p, 120, () =>
    backend('/search', { q, offset: (p - 1) * 20, limit: 20 }, 30000)
  )
  const items = itemsOf(data)
  return { items, next: data && data.has_more ? String(p + 1) : null }
}

export async function getDetail(id) {
  const sid = String(id || '').trim()
  if (!/^\d+$/.test(sid)) throw new RelayError('INVALID_ARGUMENT', '作品 ID 不合法', 400)

  return cached('hg2:detail:' + sid, 120, async () => {
    const data = await backend('/episodes', { series_id: sid }, 30000)
    const meta = (data && data.meta) || {}
    const rows = (data && data.episodes) || []
    const episodes = rows
      .map((e) => {
        const n = Number(e.index)
        if (!Number.isFinite(n) || n <= 0) return null
        const ep = { id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' }
        if (e.title) ep.title = String(e.title)
        const dur = Number(e.duration)
        if (Number.isFinite(dur) && dur > 0) {
          ep.durationSec = dur
          // 记下每集时长，播放时生成分片表就不用再探测了
          setDuration(sid, n, dur)
        }
        return ep
      })
      .filter(Boolean)
      .sort((a, b) => a.episodeNumber - b.episodeNumber)

    const detail = {
      id: sid,
      title: String(meta.title || sid),
      type: 'series',
      playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }],
      episodeCount: episodes.length,
      totalEpisodes: episodes.length,
    }
    if (meta.cover) detail.cover = String(meta.cover)
    const desc = String(meta.abstract || meta.abstract_text || '').trim()
    if (desc) detail.description = desc.slice(0, 600)
    if (meta.copyright) detail.tags = [String(meta.copyright)]
    // 详情页就把第一集整集转起来，等用户点播放多半已经好了
    if (episodes.length) prewarm(sid, 1)
    return detail
  })
}

// 播放：给两条线路
//  1) 原画质：红果原始 HEVC（零转码，秒开，但需要播放器支持 HEVC）
//  2) 兼容：服务器实时转的 H.264 HLS（480p，任何播放器都能放，代价是有转码延迟）
export async function getPlay(id, episodeId, publicBase, licenseKey) {
  const sid = String(id || '').trim()
  if (!/^\d+$/.test(sid)) throw new RelayError('INVALID_ARGUMENT', '作品 ID 不合法', 400)
  const ep = Math.max(1, parseInt(episodeId, 10) || 1)

  // 客户端直接连不了红果，两条都由 relay 出：
  //  1) 整集 MP4（转好再给，播放最顺，可拖进度）
  //  2) 分片 HLS（边转边播，首屏快但可能顿）
  const base = String(publicBase || '').replace(/\/+$/, '')
  const k = encodeURIComponent(licenseKey)

  const mp4 = base + '/v1/hg2/mp4/' + sid + '/' + ep + '/play.mp4?k=' + k
  const hls = base + '/v1/hg2/hls/' + sid + '/' + ep + '/index.m3u8?k=' + k

  return {
    streams: [
      {
        url: mp4,
        kind: 'media',
        format: 'progressive',
        label: '整集 480P',
        mimeType: 'video/mp4',
      },
      {
        url: hls,
        kind: 'media',
        format: 'hls',
        label: '边转边播',
        mimeType: 'application/vnd.apple.mpegurl',
      },
    ],
  }
}

export function streamUrl(id, ep) {
  const qs = new URLSearchParams()
  qs.set('series_id', String(id))
  qs.set('ep', String(ep))
  return BASE + '/stream?' + qs.toString()
}

export function backendHeaders() {
  return { 'x-api-key': API_KEY }
}

export function cacheStats() {
  return { entries: cache.size, inflight: inflight.size }
}
