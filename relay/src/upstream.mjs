import * as cheerio from 'cheerio'
import { config } from './config.mjs'

export class RelayError extends Error {
  constructor(code, message, status = 502, extra = {}) {
    super(message)
    this.code = code
    this.status = status
    this.extra = extra
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const VIDEO_HREF_RE = /\/video\/(\d+)\//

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
]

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
]

const SORTS = [
  { id: 'latest', label: '最近更新' },
  { id: 'hot', label: '最热' },
]

const RANKS = [
  { id: 'rank:day', label: '日榜' },
  { id: 'rank:week', label: '周榜' },
  { id: 'rank:month', label: '月榜' },
]

const RANK_PATH = { day: '/ranking/', week: '/ranking/week/', month: '/ranking/month/' }
const TRENDING = ['都市', '校园', 'AI短剧', '悬疑', '古风', '肌肉男', '熊男', '原创']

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
    // 粗粒度淘汰：删掉最老的 200 条
    const rows = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)
    for (let i = 0; i < 200; i++) cache.delete(rows[i][0])
  }
}

async function cached(key, ttlSec, producer) {
  // ttl <= 0 表示不缓存：播放地址里带 auth_key，缓存旧地址会让客户端拿到过期链接
  if (!(ttlSec > 0)) return producer()

  const hit = cacheGet(key, ttlSec)
  if (hit !== undefined) return hit
  if (inflight.has(key)) return inflight.get(key)
  const task = (async () => {
    try {
      const value = await producer()
      cacheSet(key, value)
      return value
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, task)
  return task
}

// ---- 基础请求 ------------------------------------------------------------

async function fetchRaw(url, init = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        Referer: config.site + '/',
        ...(init.headers || {}),
      },
      redirect: 'follow',
    })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text }
  } catch (err) {
    throw new RelayError('UPSTREAM_ERROR', '上游连不上：' + err.message, 502)
  } finally {
    clearTimeout(timer)
  }
}

async function fetchText(pathOrUrl) {
  const url = /^https?:\/\//i.test(pathOrUrl)
    ? pathOrUrl
    : config.site + (pathOrUrl.charAt(0) === '/' ? pathOrUrl : '/' + pathOrUrl)
  const res = await fetchRaw(url, { headers: { Accept: 'text/html,application/xhtml+xml' } })
  if (res.status === 404) throw new RelayError('NOT_FOUND', '内容不存在', 404)
  if (!res.ok) throw new RelayError('UPSTREAM_ERROR', `站点返回 ${res.status}`, 502)
  return res.text
}

async function fetchDoc(pathOrUrl) {
  const html = await fetchText(pathOrUrl)
  return cheerio.load(html)
}

async function apiFetch(path) {
  const res = await fetchRaw(config.api + path, {
    headers: { Accept: 'application/json, text/plain, */*', Origin: config.site },
  })
  if (res.status === 404) throw new RelayError('NOT_FOUND', '内容不存在', 404)
  if (!res.ok) throw new RelayError('UPSTREAM_ERROR', `接口返回 ${res.status}`, 502)
  let body
  try {
    body = JSON.parse(res.text)
  } catch {
    throw new RelayError('UPSTREAM_CHANGED', '接口返回不是 JSON', 502)
  }
  if (!body || typeof body !== 'object') throw new RelayError('UPSTREAM_CHANGED', '接口返回结构已变化', 502)
  if (body.status !== 1) {
    const msg = typeof body.msg === 'string' ? body.msg : ''
    if (msg.indexOf('不存在') >= 0) throw new RelayError('NOT_FOUND', msg || '内容不存在', 404)
    throw new RelayError('UPSTREAM_ERROR', msg || '接口返回失败', 502)
  }
  return body.data
}

// ---- 数据整形 ------------------------------------------------------------

const trim = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
const numOf = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)
const firstNum = (s) => {
  const m = String(s || '').match(/(\d+(?:\.\d+)?)/)
  return m ? Number(m[1]) : NaN
}

function coverOf(raw) {
  let url = String(raw || '').split('#')[0].trim()
  if (!url || !/^https?:\/\//i.test(url)) return undefined
  if (/cover-placeholder/i.test(url)) return undefined
  if (/^http:\/\//i.test(url)) url = url.replace(/^http:\/\//i, 'https://')
  const host = (() => {
    try { return new URL(url).hostname.toLowerCase() } catch { return '' }
  })()
  const q = url.indexOf('?')
  if (q > 0) {
    const head = url.slice(0, q)
    const kept = url.slice(q + 1).split('&').filter((kv) => kv && kv.indexOf('auth_key=') !== 0)
    url = kept.length ? head + '?' + kept.join('&') : head
  }
  if (host.indexOf('pic.') !== 0) return url
  return {
    url,
    transform: {
      type: 'aes-cbc',
      key: Buffer.from(config.imageKey, 'utf8').toString('base64'),
      iv: Buffer.from(config.imageIv, 'utf8').toString('base64'),
      padding: 'none',
    },
  }
}

function textOf($, sel) {
  const node = typeof sel === 'string' ? $(sel).first() : sel
  return node && node.length ? trim(node.text()) : ''
}

function cardsOf($, root, limit) {
  const out = []
  const seen = new Set()
  root.find('article.ll-card').each((i, el) => {
    const card = $(el)
    const a = card.find('a.ll-card__body').first().length ? card.find('a.ll-card__body').first() : card.find('a').first()
    if (!a.length) return
    const m = String(a.attr('href') || '').match(VIDEO_HREF_RE)
    if (!m || seen.has(m[1])) return
    const img = card.find('img').first()
    let title = textOf($, card.find('h3').first())
    if (!title && img.length) title = trim(img.attr('alt'))
    if (!title) return
    seen.add(m[1])
    if (limit && out.length >= limit) return

    const item = { id: m[1], title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' }
    const cover = coverOf(img.length ? img.attr('data-src') || img.attr('src') : '')
    if (cover) item.cover = cover

    const score = firstNum(textOf($, card.find('.ll-card__score').first()))
    if (Number.isFinite(score) && score > 0) item.score = score
    const epNum = firstNum(textOf($, card.find('.ll-card__ep').first()))
    if (Number.isFinite(epNum) && epNum > 0) {
      item.episodeCount = epNum
      item.totalEpisodes = epNum
    }
    const badge = textOf($, card.find('.ll-badge').first())
    if (badge && badge.length <= 6) item.badge = badge

    const tags = []
    card.find('.ll-card__tags a').each((j, t) => {
      const name = trim($(t).text())
      if (name && name.length <= 20 && tags.indexOf(name) < 0) tags.push(name)
    })
    if (tags.length) item.tags = tags.slice(0, 20)
    out.push(item)
  })
  return out
}

function rankItemsOf($, board) {
  const out = []
  const seen = new Set()
  board.find('li.llb-rank-item').each((i, el) => {
    const li = $(el)
    const a = li.find('a.llb-rank-item__main').first()
    if (!a.length) return
    const m = String(a.attr('href') || '').match(VIDEO_HREF_RE)
    if (!m || seen.has(m[1])) return
    const title = trim(a.text())
    if (!title) return
    seen.add(m[1])

    const item = { id: m[1], title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' }
    const img = li.find('img').first()
    const cover = coverOf(img.length ? img.attr('data-src') || img.attr('src') : '')
    if (cover) item.cover = cover
    const score = firstNum(textOf($, li.find('.llb-rank-score').first()))
    if (Number.isFinite(score) && score > 0) item.score = score
    const epNum = firstNum(textOf($, li.find('.llb-rank-poster small').first()))
    if (Number.isFinite(epNum) && epNum > 0) {
      item.episodeCount = epNum
      item.totalEpisodes = epNum
    }
    const tags = []
    li.find('.llb-rank-tags a').each((j, t) => {
      const name = trim($(t).text())
      if (name && name.length <= 20 && tags.indexOf(name) < 0) tags.push(name)
    })
    if (tags.length) item.tags = tags.slice(0, 20)
    item.badge = '#' + (out.length + 1)
    out.push(item)
  })
  return out
}

function hasNextPage($, page) {
  let next = false
  const want = new RegExp('/' + (page + 1) + '/$')
  $('nav.ll-pager a').each((i, el) => {
    const href = String($(el).attr('href') || '')
    if (href && want.test(href)) next = true
  })
  return next
}

function pageOf(v) {
  const n = parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

function sizeOf(v) {
  const n = parseInt(v, 10)
  if (!Number.isFinite(n) || n <= 0) return 20
  return Math.min(n, 50)
}

function listResult($, page, limit) {
  const items = cardsOf($, $.root(), limit)
  const next = hasNextPage($, page) || (items.length >= 20 && page < 500) ? String(page + 1) : null
  return { items, next }
}

function categoryPath(id) {
  const raw = String(id || 'drama')
  if (raw === 'gv') return { base: '/gv/', hotBase: '/gv/hot/' }
  if (raw === 'drama') return { base: '/duanju/', hotBase: '/duanju/hot/' }
  const at = raw.indexOf(':')
  const group = at > 0 ? raw.slice(0, at) : ''
  const slug = at > 0 ? raw.slice(at + 1) : ''
  if (group === 'drama' && slug) return { base: `/duanju/tags/${encodeURIComponent(slug)}/`, hotBase: null }
  if (group === 'gv' && slug) return { base: `/gv/tags/${encodeURIComponent(slug)}/`, hotBase: null }
  return { base: '/duanju/', hotBase: '/duanju/hot/' }
}

function tagsOf(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const t of raw) {
    const name = trim(typeof t === 'string' ? t : t && (t.name || t.title))
    if (name && name.length <= 20 && out.indexOf(name) < 0) out.push(name)
    if (out.length >= 20) break
  }
  return out.length ? out : undefined
}

function toMs(value) {
  const raw = trim(value)
  if (!raw) return undefined
  const ms = Date.parse(raw.replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : undefined
}

function authExpiryOf(url) {
  const m = String(url || '').match(/[?&]auth_key=(\d{9,})-/)
  if (!m) return null
  const ts = Number(m[1])
  if (!Number.isFinite(ts) || ts <= 0) return null
  // auth_key 里的时间戳是签发时刻，CDN 给的有效期约 5~10 分钟；
  // 这里按 5 分钟报给宿主，宁可让它早点换新，也别拖到过期才发现
  return ts * 1000 + 5 * 60 * 1000
}

// ---- 对外能力 ------------------------------------------------------------

export async function getHome() {
  return cached('home', config.ttl.home, async () => {
    const $ = await fetchDoc('/')
    const sections = []
    $('section.ll-section').each((i, el) => {
      const block = $(el)
      const floor = String(block.attr('data-floor') || '')
      const title = textOf($, block.find('h2').first()) || '精选'
      const items = cardsOf($, block, 24)
      if (!items.length) return
      sections.push({
        id: 'floor:' + (floor || sections.length),
        title,
        layout: floor === 'featured_gv' ? 'row' : 'grid',
        imageAspect: 'portrait',
        items,
        more: true,
      })
    })
    if (!sections.length) throw new RelayError('UPSTREAM_CHANGED', '首页结构已变化', 502)
    return { items: sections, next: null }
  })
}

export async function getSection(sectionId, page, limit) {
  const safePage = pageOf(page)
  const safeLimit = sizeOf(limit)
  const base = sectionId === 'floor:featured_gv' ? '/gv/' : '/duanju/'
  const url = safePage > 1 ? base.replace(/\/$/, '') + '/' + safePage + '/' : base
  return cached(`section:${base}:${safePage}:${safeLimit}`, config.ttl.list, async () => {
    const $ = await fetchDoc(url)
    return listResult($, safePage, safeLimit)
  })
}

export async function getFeed(page, limit) {
  const safePage = pageOf(page)
  const safeLimit = sizeOf(limit)
  const url = safePage > 1 ? '/duanju/' + safePage + '/' : '/duanju/'
  return cached(`feed:${safePage}:${safeLimit}`, config.ttl.list, async () => {
    const $ = await fetchDoc(url)
    return listResult($, safePage, safeLimit)
  })
}

export function getCategories() {
  const out = [{ id: 'drama', label: '男同短剧', sorts: SORTS }]
  for (const t of DRAMA_TAGS) out.push({ id: 'drama:' + t.slug, label: t.label })
  out.push({ id: 'gv', label: '男同GV', sorts: SORTS })
  for (const t of GV_TAGS) out.push({ id: 'gv:' + t.slug, label: t.label })
  out.push({ id: 'rank', label: '排行榜', children: RANKS })
  return out
}

export function getFilters(categoryId) {
  return categoryId === 'drama' || categoryId === 'gv' ? { sorts: SORTS } : {}
}

export async function getList(categoryId, page, sort, limit) {
  const id = String(categoryId || 'drama')
  const safePage = pageOf(page)
  const safeLimit = sizeOf(limit)

  if (id === 'rank' || id.startsWith('rank:')) {
    const key = id === 'rank' ? 'day' : id.slice(5)
    const path = RANK_PATH[key] || RANK_PATH.day
    return cached(`rank:${path}`, config.ttl.list, async () => {
      const $ = await fetchDoc(path)
      const items = []
      $('section.llb-board').each((i, el) => {
        for (const item of rankItemsOf($, $(el))) items.push(item)
      })
      if (!items.length) throw new RelayError('UPSTREAM_CHANGED', '榜单结构已变化', 502)
      return { items: items.slice(0, 100), next: null }
    })
  }

  const cate = categoryPath(id)
  const base = sort === 'hot' && cate.hotBase ? cate.hotBase : cate.base
  const url = safePage > 1 ? base.replace(/\/$/, '') + '/' + safePage + '/' : base
  return cached(`list:${base}:${safePage}:${safeLimit}`, config.ttl.list, async () => {
    let $
    try {
      $ = await fetchDoc(url)
    } catch (err) {
      // 上游删了某个分类时会 404，这里返回空列表而不是报错，
      // 否则宿主遍历分类时遇到一个死分类就把整页判失败
      if (err instanceof RelayError && err.code === 'NOT_FOUND') {
        console.warn('[upstream] 分类不存在，返回空列表: ' + id)
        return { items: [], next: null }
      }
      throw err
    }
    return listResult($, safePage, safeLimit)
  })
}

export async function getSearch(query, page, limit) {
  const q = trim(query)
  if (!q) return { items: [], next: null }
  const safePage = pageOf(page)
  const safeLimit = sizeOf(limit)
  const base = '/search/video/' + encodeURIComponent(q) + '/'
  const url = safePage > 1 ? base.replace(/\/$/, '') + '/' + safePage + '/' : base
  return cached(`search:${q}:${safePage}:${safeLimit}`, config.ttl.list, async () => {
    const $ = await fetchDoc(url)
    return listResult($, safePage, safeLimit)
  })
}

export function getTrending() {
  return TRENDING.slice()
}

function detailItemOf(data, fallbackId) {
  const id = data.id != null ? String(data.id) : String(fallbackId)
  const title = trim(data.title)
  if (!id || !title) return null
  const item = { id, title: title.slice(0, 120), type: 'short', entryEpisodeId: '1' }

  const cover = coverOf(data.cover || data.cover_full)
  if (cover) item.cover = cover
  if (data.description) item.description = trim(data.description)

  const tags = tagsOf(data.tags)
  if (tags) item.tags = tags

  const score = numOf(data.score)
  if (score != null && score > 0) item.score = score

  const created = toMs(data.created_at)
  if (created != null) {
    item.publishedAt = created
    item.year = new Date(created).getFullYear()
  }
  const episodeCount = numOf(data.episode_count)
  if (episodeCount != null && episodeCount > 0) {
    item.episodeCount = episodeCount
    item.totalEpisodes = episodeCount
  }
  if (data.is_finished === true) item.status = 'finished'
  else if (data.is_finished === false) item.status = 'ongoing'

  const stats = {}
  const counts = data.counts && typeof data.counts === 'object' ? data.counts : null
  if (counts) {
    const hot = numOf(counts.hot)
    if (hot != null) {
      stats.plays = hot
      stats.hot = hot
    }
    const like = numOf(counts.like)
    if (like != null) stats.likes = like
    const collect = numOf(counts.collect)
    if (collect != null) stats.favorites = collect
    const comment = numOf(counts.comment)
    if (comment != null) stats.comments = comment
  }
  if (Object.keys(stats).length) item.stats = stats

  if (data.is_original === 1 || data.is_original === true) item.badge = '原创'
  else if (data.is_hot === 1 || data.is_hot === true) item.badge = '热播'
  else if (data.is_new === true) item.badge = '新'

  item.author = { id: 'languo', name: '蓝果短剧' }
  return item
}

function episodesOf(data) {
  const rows = Array.isArray(data && data.episodes) ? data.episodes : []
  const list = []
  for (const ep of rows) {
    if (!ep || typeof ep !== 'object') continue
    const no = numOf(ep.ep_num)
    if (no == null || no <= 0) continue
    const e = { id: String(no), index: list.length + 1, episodeNumber: no, label: '第' + no + '集' }
    const t = trim(ep.title)
    if (t && t.length <= 60) e.title = t
    const dur = numOf(ep.duration)
    if (dur != null && dur > 0) e.durationSec = dur
    if (ep.status === 0) {
      e.locked = true
      e.lockReason = '暂不可播'
    }
    list.push(e)
  }
  list.sort((a, b) => a.episodeNumber - b.episodeNumber)

  // 上游有时只返回已上架的集，声明总数更大；补齐占位，别让前端显示成"只有这几集"
  const declared = Math.max(
    numOf(data && data.episode_count) || 0,
    numOf(data && data.total_episodes) || 0
  )
  if (list.length && declared > list.length && declared <= 5000) {
    const have = new Set(list.map((e) => e.episodeNumber))
    for (let n = 1; n <= declared; n++) {
      if (have.has(n)) continue
      list.push({ id: String(n), index: 0, episodeNumber: n, label: '第' + n + '集', locked: true, lockReason: '暂未更新' })
    }
    list.sort((a, b) => a.episodeNumber - b.episodeNumber)
  }

  list.forEach((e, i) => { e.index = i + 1 })
  if (list.length) return list

  const count = numOf(data && data.episode_count) || 1
  const fallback = []
  for (let n = 1; n <= count && n <= 5000; n++) {
    fallback.push({ id: String(n), index: n, episodeNumber: n, label: '第' + n + '集' })
  }
  return fallback
}

export async function getDetail(id) {
  const mediaId = String(id || '').trim()
  if (!/^\d+$/.test(mediaId)) throw new RelayError('INVALID_ARGUMENT', '缺少作品 ID', 400)

  return cached('detail:' + mediaId, config.ttl.detail, async () => {
    const data = await apiFetch('/api/videos/' + encodeURIComponent(mediaId))
    const item = detailItemOf(data, mediaId)
    if (!item) throw new RelayError('UPSTREAM_CHANGED', '详情数据已变化', 502)

    const episodes = episodesOf(data)
    const declaredCount = Math.max(
      numOf(data.episode_count) || 0,
      numOf(data.total_episodes) || 0,
      episodes.length
    )
    const detail = {
      ...item,
      playlists: [{ id: 'main', label: '正片', kind: 'main', episodes }],
      episodeCount: declaredCount,
      totalEpisodes: declaredCount,
    }
    const links = Array.isArray(data.tag_links) ? data.tag_links : []
    const cats = links.map((c) => trim(c && c.name)).filter(Boolean)
    if (cats.length) detail.categories = cats
    return detail
  })
}

export async function getPlay(id, episodeId, codecs) {
  const mediaId = String(id || '').trim()
  const ep = parseInt(episodeId, 10)
  if (!/^\d+$/.test(mediaId)) throw new RelayError('INVALID_ARGUMENT', '缺少作品 ID', 400)
  if (!Number.isFinite(ep) || ep <= 0) throw new RelayError('INVALID_ARGUMENT', '分集无效', 400)

  // 宿主明确说了不支持 HEVC 才退回 h264；没声明时默认给高清那条
  const declared = Array.isArray(codecs) ? codecs : []
  const preferHevc = declared.length === 0 || declared.indexOf('hevc') >= 0
  const order = preferHevc ? [['hevc', 'HEVC 高清'], ['main', '正片']] : [['main', '正片'], ['hevc', 'HEVC 高清']]

  return cached(`play:${mediaId}:${ep}:${preferHevc ? 'h' : 'm'}`, config.ttl.play, async () => {
    const data = await apiFetch(`/api/videos/${encodeURIComponent(mediaId)}/play?ep=${ep}`)
    const streams = []
    const seen = new Set()
    for (const [key, label] of order) {
      const url = key === 'hevc' ? data && data.video_url_hevc : data && data.video_url
      if (!url || seen.has(url)) continue
      seen.add(url)
      const stream = {
        url,
        kind: 'media',
        format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
        label,
        headers: { Referer: config.site + '/', 'User-Agent': UA },
      }
      if (key === 'hevc') {
        stream.codec = 'hevc'
        stream.quality = 'high'
      } else {
        stream.quality = 'normal'
      }
      streams.push(stream)
    }
    if (!streams.length) throw new RelayError('CONTENT_LOCKED', '这一集还没放出播放地址，可能尚未更新', 404)

    const out = { streams }
    let expire = null
    for (const s of streams) {
      const t = authExpiryOf(s.url)
      if (t != null && (expire == null || t < expire)) expire = t
    }
    if (expire != null && expire > Date.now()) out.expiresAt = expire
    return out
  })
}

export function cacheStats() {
  return { entries: cache.size, inflight: inflight.size }
}
