// 苹果CMS 采集站中转（155资源站、爱奇艺资源站等结构相同，共用一套逻辑）
// ac=list / ac=detail 两套接口，vod_play_url 用 $$$ 分组、# 分集
import { RelayError } from './upstream.mjs'

const SITES = {
  zy155: {
    name: '155资源站',
    apis: [
      'https://155api.com/api.php/provide/vod/',
      'https://www.155api.com/api.php/provide/vod/',
    ],
  },
  iqy: {
    name: '爱奇艺资源站',
    apis: [
      'https://iqiyizyapi.com/api.php/provide/vod/',
      'https://iqiyizy.com/api.php/provide/vod/',
    ],
  },
}

const DEFAULT_SITE = 'zy155'
const TODAY_HOURS = '24'
const MIRROR_NUMBERS = ['2603', '2604', '2605', '2607', '2609', '2610', '2611', '2612']

function siteOf(key) {
  return SITES[key] || SITES[DEFAULT_SITE]
}

const norm = (s) => (typeof s === 'string' ? s : '')
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)

// ---- 缓存 ----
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
  if (cache.size > 1500) {
    const rows = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)
    for (let i = 0; i < 150; i++) cache.delete(rows[i][0])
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

// ---- 接口调用 ----
async function call(query, siteKey = DEFAULT_SITE) {
  const site = siteOf(siteKey)
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  const suffix = qs.toString() ? '?' + qs.toString() : ''

  let lastErr = null
  for (const base of site.apis) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const res = await fetch(base + suffix, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      })
      if (!res.ok) {
        lastErr = new RelayError('UPSTREAM_ERROR', site.name + '采集接口返回 ' + res.status, 502)
        continue
      }
      const data = await res.json()
      if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
        lastErr = new RelayError('UPSTREAM_CHANGED', site.name + '采集接口返回结构已变化', 502)
        continue
      }
      if (Number(data.code) !== 1) {
        lastErr = new RelayError('UPSTREAM_ERROR', norm(data.msg) || site.name + '拒绝了请求', 502)
        continue
      }
      return data
    } catch (err) {
      lastErr = new RelayError('UPSTREAM_ERROR', site.name + '连不上：' + err.message, 502)
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr || new RelayError('UPSTREAM_ERROR', site.name + '采集接口不可用', 502)
}

const callCached = (query, ttlSec, siteKey = DEFAULT_SITE) =>
  cached('apicms:' + siteKey + ':' + JSON.stringify(query), ttlSec, () => call(query, siteKey))

// ---- 数据整形 ----
function imageOf(raw) {
  const url = norm(raw).trim()
  if (!url) return ''
  if (url.startsWith('//')) return 'https:' + url
  if (/^https?:\/\//i.test(url)) return url
  return ''
}

function plainText(html) {
  return norm(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function toItem(row) {
  const item = {
    id: String(row.vod_id),
    title: norm(row.vod_name).slice(0, 200),
    type: 'short',
  }
  const cover = imageOf(row.vod_pic)
  if (cover) item.cover = cover
  const tags = [row.type_name, row.vod_area, row.vod_lang].map(norm).filter(Boolean)
  if (tags.length) item.tags = tags.slice(0, 4)
  const score = num(row.vod_score)
  if (score != null && score > 0 && score <= 10) item.score = score
  const year = num(row.vod_year)
  if (year != null && year > 1900 && year < 2100) item.year = year
  const serial = num(row.vod_serial)
  if (serial != null && serial > 1) {
    item.type = 'series'
    item.episodeCount = serial
  }
  const badge = norm(row.vod_remarks)
  if (badge && !item.episodeCount) item.badge = badge.slice(0, 8)
  const desc = plainText(row.vod_blurb) || plainText(row.vod_content)
  if (desc) item.description = desc.slice(0, 300)
  return item
}

function flagLabel(flag) {
  const f = norm(flag).toLowerCase()
  if (f.includes('155')) return '155线路'
  if (f.includes('m3u8')) return 'M3U8'
  return norm(flag) || '线路'
}

function parsePlaylists(row) {
  const froms = norm(row.vod_play_from).split('$$$').filter(Boolean)
  const groups = norm(row.vod_play_url).split('$$$')
  const playlists = []
  groups.forEach((group, gi) => {
    const episodes = group
      .split('#')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry, ei) => {
        const at = entry.indexOf('$')
        const label = at > 0 ? entry.slice(0, at) : String(ei + 1)
        const url = at > 0 ? entry.slice(at + 1) : entry
        if (!/^https?:\/\//i.test(url)) return null
        return { id: 'p' + gi + 'e' + ei, index: ei + 1, label: label.trim() || String(ei + 1), url }
      })
      .filter(Boolean)
    if (!episodes.length) return
    playlists.push({ id: 'p' + gi, label: flagLabel(froms[gi]), episodes })
  })
  return playlists
}

function pageOf(data, page) {
  const p = num(data.page) || page
  const pageCount = num(data.pagecount) || 1
  const out = { items: (data.list || []).map(toItem).filter(Boolean) }
  if (p < pageCount) out.next = String(p + 1)
  return out
}

const cursorPage = (c) => {
  const n = Number(c)
  return Number.isInteger(n) && n > 0 ? n : 1
}

async function detailRow(id, siteKey = DEFAULT_SITE) {
  const data = await callCached({ ac: 'detail', ids: id }, 60, siteKey)
  const list = data.list || []
  const found = list.find((r) => String(r.vod_id) === String(id)) || list[0]
  if (!found) throw new RelayError('NOT_FOUND', '作品不存在', 404)
  return found
}

// ---- 对外能力 ----
export async function getHome(siteKey = DEFAULT_SITE) {
  return cached('apicms:' + siteKey + ':home', 300, async () => {
    const base = await callCached({ ac: 'list', pg: 1 }, 300, siteKey)
    const classes = Array.isArray(base.class) ? base.class : []
    const labelOf = (id) => {
      const hit = classes.find((c) => String(c.type_id) === String(id))
      return norm(hit && hit.type_name)
    }

    // 取父栏目（type_pid=0）的前 4 个做分区，各站点通用
    const wanted = classes
      .filter((c) => Number(c.type_pid) === 0 && norm(c.type_name))
      .slice(0, 4)
      .map((c) => String(c.type_id))

    const [today, ...rows] = await Promise.all([
      callCached({ ac: 'detail', h: TODAY_HOURS, pg: 1 }, 300, siteKey).catch(() => null),
      ...wanted.map((id) => callCached({ ac: 'list', t: id, pg: 1 }, 300, siteKey).catch(() => null)),
    ])

    const sections = []
    if (today && (today.list || []).length) {
      sections.push({ id: 'today', title: '今日更新', layout: 'row', items: today.list.map(toItem).filter(Boolean), more: true })
    } else {
      sections.push({ id: 'latest', title: '最新更新', layout: 'row', items: (base.list || []).map(toItem).filter(Boolean), more: true })
    }
    rows.forEach((data, i) => {
      if (!data || !(data.list || []).length) return
      sections.push({
        id: 't' + wanted[i],
        title: labelOf(wanted[i]),
        layout: 'row',
        items: data.list.map(toItem).filter(Boolean),
        more: true,
      })
    })
    return { items: sections, next: null }
  })
}

export async function getSection(sectionId, page, siteKey = DEFAULT_SITE) {
  const id = String(sectionId || '')
  const pg = cursorPage(page)
  if (id === 'latest') return pageOf(await callCached({ ac: 'detail', pg }, 120, siteKey), pg)
  if (id === 'today') return pageOf(await callCached({ ac: 'detail', h: TODAY_HOURS, pg }, 120, siteKey), pg)
  const m = id.match(/^t(\d+)$/)
  if (!m) return { items: [], next: null }
  return pageOf(await callCached({ ac: 'detail', t: m[1], pg }, 120, siteKey), pg)
}

export async function getCategories(siteKey = DEFAULT_SITE) {
  return cached('apicms:' + siteKey + ':cats', 1800, async () => {
    const data = await callCached({ ac: 'list', pg: 1 }, 1800, siteKey)
    const classes = Array.isArray(data.class) ? data.class : []
    const out = [{ id: 'all', label: '最新更新' }]
    for (const c of classes) {
      if (Number(c.type_pid) !== 0) continue
      const label = norm(c.type_name)
      if (!label) continue
      out.push({ id: String(c.type_id), label })
    }
    if (out.length < 2) throw new RelayError('UPSTREAM_CHANGED', '采集接口未返回栏目表', 502)
    return out
  })
}

export async function getList(categoryId, page, siteKey = DEFAULT_SITE) {
  const id = String(categoryId || '').trim() || 'all'
  const pg = cursorPage(page)
  if (id === 'all') return pageOf(await callCached({ ac: 'detail', pg }, 120, siteKey), pg)
  if (!/^\d+$/.test(id)) throw new RelayError('INVALID_ARGUMENT', '分类 ID 不合法', 400)
  return pageOf(await callCached({ ac: 'detail', t: id, pg }, 120, siteKey), pg)
}

export async function getSearch(query, page, siteKey = DEFAULT_SITE) {
  const q = norm(query).trim()
  if (!q) return { items: [], next: null }
  const pg = cursorPage(page)
  return pageOf(await callCached({ ac: 'list', wd: q, pg }, 120, siteKey), pg)
}

export async function getDetail(id, siteKey = DEFAULT_SITE) {
  const mediaId = String(id || '').trim()
  if (!/^\d+$/.test(mediaId)) throw new RelayError('INVALID_ARGUMENT', '作品 ID 不合法', 400)

  const row = await detailRow(mediaId, siteKey)
  const detail = toItem(row)
  const playlists = parsePlaylists(row)
  if (!playlists.length) throw new RelayError('CONTENT_LOCKED', '该作品暂无可用播放地址', 404)
  detail.playlists = playlists
  const total = playlists[0].episodes.length
  if (total > 1) {
    detail.type = 'series'
    detail.episodeCount = total
    detail.totalEpisodes = total
  }
  const people = []
  if (norm(row.vod_director)) people.push({ name: norm(row.vod_director), role: '导演' })
  if (norm(row.vod_actor)) {
    for (const name of norm(row.vod_actor).split(/[,，、/]/).map((s) => s.trim()).filter(Boolean).slice(0, 8)) {
      people.push({ name, role: '演员' })
    }
  }
  if (people.length) detail.people = people
  return detail
}

export async function getPlay(id, episodeId, playlistId, siteKey = DEFAULT_SITE) {
  const mediaId = String(id || '').trim()
  if (!/^\d+$/.test(mediaId)) throw new RelayError('INVALID_ARGUMENT', '作品 ID 不合法', 400)

  // 播放地址会被站长整体替换，不吃缓存
  const row = await detailRow(mediaId, siteKey)
  const playlists = parsePlaylists(row)
  if (!playlists.length) throw new RelayError('CONTENT_LOCKED', '该作品暂无可用播放地址', 404)

  const playlist = playlists.find((p) => p.id === playlistId) || playlists[0]
  const wanted = norm(episodeId)
  let pos = playlist.episodes.findIndex((e) => e.id === wanted)
  if (pos < 0) {
    const tail = wanted.match(/(\d+)$/)
    const n = tail ? Number(tail[1]) : NaN
    if (Number.isInteger(n) && n >= 1 && n <= playlist.episodes.length) pos = n - 1
  }
  if (pos < 0) pos = 0
  const episode = playlist.episodes[pos]

  const streams = [
    {
      url: episode.url,
      kind: 'media',
      format: /\.m3u8($|\?)/i.test(episode.url) ? 'hls' : 'progressive',
      label: episode.label,
    },
  ]

  // 顺带把镜像也给出，主线路不通时播放器可切
  const m = episode.url.match(/^(https?:\/\/)(\d+)\.v155p\.com(\/.*)$/i)
  if (m) {
    for (const n of MIRROR_NUMBERS.slice(0, 3)) {
      const alt = m[1] + n + '.v155p.com' + m[3]
      if (alt === episode.url) continue
      streams.push({
        url: alt,
        kind: 'media',
        format: /\.m3u8($|\?)/i.test(alt) ? 'hls' : 'progressive',
        label: '镜像 ' + n,
      })
    }
  }
  return { streams }
}

export function cacheStats() {
  return { entries: cache.size, inflight: inflight.size }
}
