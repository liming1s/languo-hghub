// 591AV 中转：站点是 HTML 页，服务端解析后整形，取流地址带时间戳签名每次现取
import * as cheerio from 'cheerio'
import { RelayError } from './upstream.mjs'

const SITE = 'https://591av.ws'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const PAGE_SIZE = 24

const CATS = [
  { slug: 'china-av', label: '中国AV' },
  { slug: 'japan-producer', label: '日本片商' },
  { slug: 'amateur', label: '素人自拍' },
  { slug: 'china', label: '中国' },
  { slug: 'taiwan', label: '台湾' },
  { slug: 'japan', label: '日本' },
  { slug: 'se-asia', label: '东南亚' },
  { slug: 'korea', label: '韩国' },
  { slug: 'hongkong', label: '香港' },
  { slug: 'cosplay', label: 'Cosplay' },
  { slug: 'streamer', label: '主播' },
  { slug: 'first-person-pov', label: '主观视角' },
  { slug: 'bdsm', label: '凌辱' },
  { slug: 'drama', label: '剧情' },
  { slug: 'threesome', label: '多P' },
  { slug: '91-tanhua', label: '探花' },
  { slug: 'released', label: '流出' },
  { slug: 'uncensored', label: '无码' },
  { slug: 'lesbian', label: '百合' },
  { slug: 'exhibitionists', label: '野外露出' },
  { slug: 'office-lady', label: 'OL' },
  { slug: 'acg', label: '动漫' },
  { slug: 'costume', label: '古装' },
  { slug: 'maid', label: '女仆' },
  { slug: 'student', label: '学生' },
  { slug: 'cheongsam', label: '旗袍' },
  { slug: 'kemonomimi', label: '兽耳' },
  { slug: 'yoga-pants', label: '瑜伽裤' },
  { slug: 'dolfin-shorts', label: '真理裤' },
  { slug: 'flight-attendant', label: '空姐' },
  { slug: 'pantyhose', label: '丝袜' },
  { slug: 'nurse', label: '护士' },
  { slug: 'knee-socks', label: '过膝袜' },
]

const FALLBACK_SECTIONS = [
  { title: '最新上架', path: '/new/' },
  { title: '近期热门', path: '/pp1/hot/' },
  { title: '中国AV', path: '/categories/china-av/' },
  { title: '日本', path: '/categories/japan/' },
]

const HREF_DETAIL_RE = /\/v\/([a-z0-9]+)\/?/i
const PLAY_TS_RE = /^(\d{9,13})$/

const norm = (s) => (typeof s === 'string' ? s : '')
const trim = (s) => norm(s).replace(/\s+/g, ' ').trim()
const pageNo = (c) => {
  const n = Number(c)
  return Number.isInteger(n) && n > 0 ? n : 1
}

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

async function fetchHtml(path, timeoutMs = 25000) {
  const url = path.startsWith('http') ? path : SITE + path
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml',
        Referer: SITE + '/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: controller.signal,
    })
    if (res.status === 404) throw new RelayError('NOT_FOUND', '影片不存在或已下架', 404)
    if (!res.ok) throw new RelayError('UPSTREAM_ERROR', '站点返回 ' + res.status, 502)
    return await res.text()
  } catch (err) {
    if (err instanceof RelayError) throw err
    throw new RelayError('UPSTREAM_ERROR', '站点连不上：' + err.message, 502)
  } finally {
    clearTimeout(timer)
  }
}

function loadDoc(html) {
  const $ = cheerio.load(html)
  if ($('a').length === 0) throw new RelayError('UPSTREAM_CHANGED', '页面结构异常', 502)
  return $
}

function coverOf(raw) {
  const url = trim(raw)
  if (!/^https?:\/\//i.test(url)) return ''
  return url.replace(/^http:\/\//i, 'https://')
}

function cardsOf($, root) {
  const out = []
  const seen = new Set()
  const scope = root && root.length ? root : $.root()
  scope.find('div.card-video').each((i, el) => {
    const $el = $(el)
    const $a = $el.find('a').first()
    if (!$a.length) return
    const m = trim($a.attr('href')).match(HREF_DETAIL_RE)
    if (!m || seen.has(m[1])) return
    const $img = $el.find('img').first()
    const title = trim($img.attr('alt')) || trim($a.attr('title')) || trim($el.find('h3').first().text())
    if (!title) return
    seen.add(m[1])
    const card = { id: m[1], title, type: 'movie' }
    const cover = coverOf($img.attr('data-src') || $img.attr('src'))
    if (cover && !/placeholder/i.test(cover)) card.cover = cover
    out.push(card)
  })
  return out
}

function expiryOf(url) {
  for (const part of norm(url).split('/')) {
    if (PLAY_TS_RE.test(part)) {
      const n = Number(part)
      if (Number.isFinite(n) && n > 1600000000) return n * 1000
    }
  }
  return 0
}

// ---- 对外能力 ----
export async function getHome() {
  return cached('av591:home', 900, async () => {
    const sections = []
    try {
      const $ = loadDoc(await fetchHtml('/pp1/'))
      const seen = new Set()
      $('section').each((i, el) => {
        const $sec = $(el)
        const title = trim($sec.find('h2').first().text()).replace(/[✨\s]+$/, '').trim()
        if (!title || seen.has(title)) return
        const items = cardsOf($, $sec)
        if (!items.length) return
        seen.add(title)
        sections.push({ id: 's' + sections.length, title, layout: 'grid', items })
      })
    } catch (err) {
      if (err instanceof RelayError && err.code === 'NOT_FOUND') throw err
    }

    if (!sections.length) {
      for (const sec of FALLBACK_SECTIONS) {
        try {
          const $ = loadDoc(await fetchHtml(sec.path))
          const items = cardsOf($)
          if (!items.length) continue
          sections.push({ id: 's' + sections.length, title: sec.title, layout: 'grid', items })
        } catch {
          /* 跳过 */
        }
      }
    }
    if (!sections.length) throw new RelayError('UPSTREAM_CHANGED', '首页结构已变化', 502)
    return { items: sections, next: null }
  })
}

export function getCategories() {
  return CATS.map((c, i) => ({ id: String(i + 1), label: c.label }))
}

export async function getList(categoryId, page) {
  const idx = Number(categoryId) - 1
  if (!Number.isInteger(idx) || idx < 0 || idx >= CATS.length) {
    throw new RelayError('INVALID_ARGUMENT', '分类 ID 不合法', 400)
  }
  const cat = CATS[idx]
  const p = pageNo(page)
  const from = (p - 1) * PAGE_SIZE
  const path = '/categories/' + cat.slug + '/' + (from ? '?from=' + from : '')

  return cached('av591:list:' + cat.slug + ':' + p, 300, async () => {
    const $ = loadDoc(await fetchHtml(path))
    const items = cardsOf($)
    const out = { items }
    if (items.length >= PAGE_SIZE) out.next = String(p + 1)
    return out
  })
}

export async function getSearch(query, page) {
  const q = trim(query)
  if (!q) return { items: [], next: null }
  const p = pageNo(page)
  const from = (p - 1) * PAGE_SIZE
  const path = '/search/?q=' + encodeURIComponent(q) + (from ? '&from=' + from : '')

  return cached('av591:search:' + q + ':' + p, 120, async () => {
    const $ = loadDoc(await fetchHtml(path))
    const items = cardsOf($)
    const out = { items }
    if (items.length >= PAGE_SIZE) out.next = String(p + 1)
    return out
  })
}

export async function getDetail(id) {
  const vid = trim(id)
  if (!/^[a-z0-9]+$/i.test(vid)) throw new RelayError('INVALID_ARGUMENT', '影片 ID 不合法', 400)

  return cached('av591:detail:' + vid, 120, async () => {
    const $ = loadDoc(await fetchHtml('/v/' + vid + '/'))

    let title = trim($('meta[property="og:title"]').attr('content'))
    if (!title) title = trim($('title').text()).split(/\s+\|\s+/)[0]
    if (!title) throw new RelayError('UPSTREAM_CHANGED', '详情结构已变化', 502)

    const detail = { id: vid, title, type: 'movie', playlists: [] }

    const cover = coverOf($('meta[property="og:image"]').attr('content'))
    if (cover) detail.cover = cover

    const desc = trim($('meta[name="description"]').attr('content'))
    if (desc && !/精心挑选亚洲素人AV/.test(desc)) detail.description = desc.slice(0, 5000)

    const dur = Number($('meta[property="video:duration"]').attr('content'))
    if (Number.isFinite(dur) && dur > 0) detail.durationSec = dur

    const tags = []
    $('a').each((i, el) => {
      const href = trim($(el).attr('href'))
      if (!/\/categories\/[a-z0-9-]+\/$/.test(href)) return
      const text = trim($(el).text())
      if (text && text.length <= 12 && tags.indexOf(text) < 0) tags.push(text)
    })
    if (tags.length) detail.tags = tags.slice(0, 12)

    detail.playlists.push({
      id: 'main',
      label: '正片',
      kind: 'main',
      episodes: [{ id: vid, index: 1, label: '正片' }],
    })
    detail.episodeCount = 1
    detail.totalEpisodes = 1
    return detail
  })
}

// 解析出真实的取流地址（跟随 302，带 Referer），供 relay 代理用
export async function resolveStream(id) {
  const vid = trim(id)
  if (!/^[a-z0-9]+$/i.test(vid)) throw new RelayError('INVALID_ARGUMENT', '影片 ID 不合法', 400)

  return cached('av591:stream:' + vid, 60, async () => {
    let html = ''
    let m = null
    for (let attempt = 0; attempt < 3; attempt++) {
      html = await fetchHtml('/v/' + vid + '/')
      m = html.match(/var\s+stream\s*=\s*['"]([^'"]+)['"]/)
      if (m) break
      await new Promise((r) => setTimeout(r, 500))
    }
    if (!m) throw new RelayError('CONTENT_LOCKED', '这个影片没有取到播放地址（站点可能限流，稍后重试）', 404)

    const streamUrl = m[1].replace(/\\\//g, '/')
    if (!/^https?:\/\//i.test(streamUrl)) {
      throw new RelayError('CONTENT_LOCKED', '播放地址格式异常', 404)
    }

    // 跟完 302 拿真实 CDN 地址（不带 Referer 会拿到占位清单）
    let finalUrl = streamUrl
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15000)
      const res = await fetch(streamUrl, {
        headers: { 'User-Agent': UA, Referer: SITE + '/' },
        redirect: 'follow',
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (res.ok) finalUrl = res.url || streamUrl
    } catch {
      /* 探不通就用原地址，relay 代理时还能再跟一次 */
    }

    return {
      url: finalUrl,
      headers: { Referer: SITE + '/', 'User-Agent': UA },
      expiresAt: expiryOf(finalUrl) || expiryOf(streamUrl),
    }
  })
}

export async function getPlay(id, publicBase, licenseKey) {
  const vid = trim(id)
  if (!/^[a-z0-9]+$/i.test(vid)) throw new RelayError('INVALID_ARGUMENT', '影片 ID 不合法', 400)

  // 先探一次，确认能取到地址；站点偶发抖动时自动再试一次
  let info = null
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      info = await resolveStream(vid)
      break
    } catch (err) {
      lastErr = err
      if (err instanceof RelayError && (err.code === 'NOT_FOUND' || err.code === 'INVALID_ARGUMENT')) throw err
      await new Promise((r) => setTimeout(r, 700))
    }
  }
  if (!info) {
    throw lastErr instanceof RelayError
      ? lastErr
      : new RelayError('UPSTREAM_ERROR', '站点暂时不可用，请稍后重试', 502)
  }

  const base = String(publicBase || '').replace(/\/+$/, '')
  const url = base + '/v1/av591/stream/' + vid + '?k=' + encodeURIComponent(licenseKey)

  const out = {
    streams: [
      {
        url,
        kind: 'media',
        format: 'hls',
        label: '正片',
      },
    ],
  }
  if (info.expiresAt) out.expiresAt = info.expiresAt
  return out
}

export function cacheStats() {
  return { entries: cache.size, inflight: inflight.size }
}
