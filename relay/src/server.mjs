import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { config, assertAdminConfig } from './config.mjs'
import * as store from './store.mjs'
import {
  RelayError,
  getHome,
  getSection,
  getFeed,
  getCategories,
  getFilters,
  getList,
  getSearch,
  getTrending,
  getDetail,
  getPlay,
  cacheStats,
} from './upstream.mjs'
import * as hgApi from './huangguo.mjs'
import * as zy155Api from './zy155.mjs'
import * as hg2Api from './hongguo.mjs'
import * as hg2Hls from './hongguo-hls.mjs'
import * as av591Api from './av591.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const publicDir = path.join(here, '..', 'public')
const startedAt = Date.now()

// ---- 小工具 --------------------------------------------------------------

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(text)
}

function text(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type })
  res.end(body)
}

async function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new RelayError('BODY_TOO_LARGE', '请求体太大', 413))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new RelayError('BAD_JSON', '请求体不是 JSON', 400))
      }
    })
    req.on('error', reject)
  })
}

function clientIp(req) {
  // Cloudflare 边缘会写这个头，客户端伪造无效
  const cf = req.headers['cf-connecting-ip']
  if (typeof cf === 'string' && cf) return cf.split(',')[0].trim()
  // 只有显式声明信任反代时才看 XFF，否则用 socket 地址，避免伪造绕过设备限制
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for']
    if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim()
  }
  return req.socket.remoteAddress || ''
}

function parseCookies(req) {
  const raw = req.headers.cookie || ''
  const out = {}
  for (const part of raw.split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim())
  }
  return out
}

// 现场生成订阅：/pub/<key>.json 返回清单，/pub/<key>.js 返回内嵌该 key 的插件。
// 前缀 hg- 表示黄果源、zy- 表示 155 资源站；没有前缀时按授权记录里的产品分类判断。
const SUB_NAME = /^(hg-|zy-|hr-|iqy-|av-)?([A-Za-z0-9_-]{4,64})\.(json|js)$/

const SOURCES = {
  languo: { prefix: '', template: 'languo.tpl.js', id: 'languo.source', name: '蓝果短剧', pluginName: '蓝果短剧' },
  huangguo: { prefix: 'hg-', template: 'huangguo.tpl.js', id: 'huangguo.relay.source', name: '黄果短剧', pluginName: '黄果短剧（中转）' },
  zy155: { prefix: 'zy-', template: 'zy155.tpl.js', id: 'zy155.relay.source', name: '155资源站', pluginName: '155资源站（中转）' },
  hongguo: { prefix: 'hr-', template: 'hongguo.tpl.js', id: 'hongguo.relay.source', name: '红果短剧', pluginName: '红果短剧（中转）' },
  iqy: { prefix: 'iqy-', template: 'iqy.tpl.js', id: 'iqiyizy.relay.source', name: '爱奇艺资源站', pluginName: '爱奇艺资源站（中转）' },
  av591: { prefix: 'av-', template: 'av591.tpl.js', id: 'av591.relay.source', name: '591AV', pluginName: '591AV（中转）' },
}

function pickSource(prefix, license) {
  if (prefix === 'hg-') return 'huangguo'
  if (prefix === 'zy-') return 'zy155'
  if (prefix === 'hr-') return 'hongguo'
  if (prefix === 'iqy-') return 'iqy'
  if (prefix === 'av-') return 'av591'
  const product = String(license.product || '')
  if (/黄果/.test(product)) return 'huangguo'
  if (/155/.test(product)) return 'zy155'
  if (/红果/.test(product)) return 'hongguo'
  if (/爱奇艺/.test(product)) return 'iqy'
  if (/591/.test(product)) return 'av591'
  return 'languo'
}

function generateSubscription(name) {
  const m = SUB_NAME.exec(name)
  if (!m) return null
  const prefix = m[1] || ''
  const key = m[2]
  const license = store.getLicense(key)
  if (!license) return null

  const srcKey = pickSource(prefix, license)
  const src = SOURCES[srcKey]
  const tplPath = path.join(config.dataDir, 'templates', src.template)
  let tpl
  try {
    tpl = fs.readFileSync(tplPath, 'utf8')
  } catch {
    return null
  }

  if (m[3] === 'js') {
    // 中转地址以配置为准，模板里即使还留着占位符也能纠正过来
    const relayBase = String(config.publicBase || '').replace(/\/+$/, '')
    const body = tpl
      .split('__KEY__').join(key)
      .replace(/const RELAY = '[^']*';/, "const RELAY = '" + relayBase + "/v1';")
    return { type: 'text/javascript; charset=utf-8', body }
  }

  const versionMatch = /version:\s*'([^']+)'/.exec(tpl)
  const manifest = {
    name: src.name + '（' + (license.plan || '授权') + '）',
    description: 'HGhub 订阅列表：' + src.name + '，数据经自建中转',
    plugins: [{
      id: src.id,
      name: src.pluginName,
      version: versionMatch ? versionMatch[1] : '1.0.0',
      description: '数据全部经自建中转，到期/停用立刻失效',
      url: (prefix || src.prefix) + key + '.js',
    }],
  }
  return { type: 'application/json; charset=utf-8', body: JSON.stringify(manifest, null, 2) }
}

function ipAllowed(req) {
  const list = config.adminAllowIps
  if (!list.length) return true
  const ip = clientIp(req)
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true
  return list.indexOf(ip) >= 0
}

// 登录成功后把当前 IP 记进白名单，并写回 .env（下次重启仍生效）
function allowIpIfNeeded(ip) {
  const list = config.adminAllowIps
  if (!list.length) return null
  if (!ip || ip === '127.0.0.1' || list.indexOf(ip) >= 0) return null
  if (list.length >= 20) list.shift()
  list.push(ip)
  try {
    const envPath = path.join(process.cwd(), '.env')
    const text = fs.readFileSync(envPath, 'utf8')
    const next = text.replace(/^ADMIN_ALLOW_IPS=.*$/m, 'ADMIN_ALLOW_IPS=' + list.join(','))
    fs.writeFileSync(envPath, next, 'utf8')
    console.log('[admin] 已自动放行新 IP: ' + ip)
  } catch (err) {
    console.warn('[admin] 写入 .env 失败（内存已放行）: ' + err.message)
  }
  return ip
}

// 登录限流：同 IP 15 分钟内错 10 次就挡 15 分钟
const loginFails = new Map()

function loginGuard(ip) {
  const now = Date.now()
  const rec = loginFails.get(ip)
  if (rec && now < rec.until && rec.count >= 10) {
    const mins = Math.ceil((rec.until - now) / 60000)
    return { ok: false, message: '密码错误次数过多，请 ' + mins + ' 分钟后再试' }
  }
  return {
    ok: true,
    fail() {
      const cur = loginFails.get(ip) || { count: 0, until: now + 15 * 60000 }
      cur.count++
      cur.until = now + 15 * 60000
      loginFails.set(ip, cur)
    },
    pass() {
      loginFails.delete(ip)
    },
  }
}

function requireAdmin(req, res) {
  const token = parseCookies(req).lg_admin
  if (!store.checkSession(token)) {
    json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '请先登录后台' })
    return false
  }
  return true
}

function maskKey(key) {
  const k = String(key || '')
  if (k.length <= 8) return k
  return k.slice(0, 4) + '…' + k.slice(-4)
}

// ---- /v1 中转 ------------------------------------------------------------

const V1_ROUTES = {
  async home() {
    return getHome()
  },
  async section(q) {
    return getSection(q.get('section') || 'floor:latest_drama', q.get('page') || '1', q.get('limit'))
  },
  async feed(q) {
    return getFeed(q.get('page') || '1', q.get('limit'))
  },
  async categories() {
    return getCategories()
  },
  async filters(q) {
    return getFilters(q.get('category') || 'drama')
  },
  async list(q) {
    return getList(q.get('category') || 'drama', q.get('page') || '1', q.get('sort') || '', q.get('limit'))
  },
  async search(q) {
    return getSearch(q.get('q') || '', q.get('page') || '1', q.get('limit'))
  },
  async trending() {
    return getTrending()
  },
  async detail(q) {
    return getDetail(q.get('id'))
  },
  async play(q, license) {
    const codecs = String(q.get('codecs') || '').split(',').filter(Boolean)
    const result = await getPlay(q.get('id'), q.get('ep'), codecs)

    // 追加一条走 relay 的线路：某些网络下 CDN 域名不可达时，切这条就能播
    const base = String(config.publicBase || '').replace(/\/+$/, '')
    const key = license && license.key ? license.key : ''
    if (base && key && Array.isArray(result.streams)) {
      const extra = []
      for (const s of result.streams) {
        if (!s.url || !/^https?:\/\//i.test(s.url)) continue
        const referer = (s.headers && s.headers.Referer) || config.site + '/'
        extra.push({
          url:
            base +
            '/v1/proxy?k=' +
            encodeURIComponent(key) +
            '&u=' +
            encodeProxyTarget(s.url) +
            '&r=' +
            encodeURIComponent(referer),
          kind: 'media',
          format: s.format || 'hls',
          label: '中转 · ' + (s.label || '默认'),
          quality: s.quality,
        })
      }
      // 中转线路排在最前面，原线路保留在后面
      result.streams = extra.concat(result.streams)
    }
    return result
  },
  async license(q, license) {
    return {
      key: maskKey(license.key),
      name: license.name,
      plan: license.plan,
      expiresAt: license.expiresAt,
      daysLeft: Math.max(0, Math.ceil((license.expiresAt - Date.now()) / 86400000)),
      quotaPerMin: license.quotaPerMin,
    }
  },

  // ---- 黄果短剧中转 ----
  async 'hg/home'() {
    return hgApi.getHome()
  },
  async 'hg/section'(q) {
    return hgApi.getSection(q.get('section'), q.get('page'), q.get('limit'))
  },
  async 'hg/feed'(q) {
    return hgApi.getFeed(q.get('page'), q.get('limit'))
  },
  async 'hg/categories'() {
    return hgApi.getCategories()
  },
  async 'hg/filters'(q) {
    return hgApi.getFilters(q.get('category'))
  },
  async 'hg/list'(q) {
    return hgApi.getList(q.get('category'), q.get('page'), q.get('sort'), q.get('limit'))
  },
  async 'hg/search'(q) {
    return hgApi.getSearch(q.get('q'), q.get('page'), q.get('limit'))
  },
  async 'hg/trending'() {
    return hgApi.getTrending()
  },
  async 'hg/detail'(q) {
    return hgApi.getDetail(q.get('id'))
  },
  async 'hg/play'(q) {
    const codecs = String(q.get('codecs') || '').split(',').filter(Boolean)
    return hgApi.getPlay(q.get('id'), q.get('ep'), codecs)
  },
  async 'hg/articles'(q) {
    return hgApi.getArticles(q.get('page'), q.get('limit'))
  },
  async 'hg/article'(q) {
    return hgApi.getArticle(q.get('id'))
  },

  // ---- 155资源站中转 ----
  async '155/home'() {
    return zy155Api.getHome()
  },
  async '155/section'(q) {
    return zy155Api.getSection(q.get('section'), q.get('page'))
  },
  async '155/categories'() {
    return zy155Api.getCategories()
  },
  async '155/list'(q) {
    return zy155Api.getList(q.get('category'), q.get('page'))
  },
  async '155/search'(q) {
    return zy155Api.getSearch(q.get('q'), q.get('page'))
  },
  async '155/detail'(q) {
    return zy155Api.getDetail(q.get('id'))
  },
  async '155/play'(q) {
    return zy155Api.getPlay(q.get('id'), q.get('ep'), q.get('playlist'), 'zy155')
  },
  // ---- 爱奇艺资源站（同为苹果CMS 采集接口，共用一套实现）----
  async 'iqy/home'() {
    return zy155Api.getHome('iqy')
  },
  async 'iqy/section'(q) {
    return zy155Api.getSection(q.get('section'), q.get('page'), 'iqy')
  },
  async 'iqy/categories'() {
    return zy155Api.getCategories('iqy')
  },
  async 'iqy/list'(q) {
    return zy155Api.getList(q.get('category'), q.get('page'), 'iqy')
  },
  async 'iqy/search'(q) {
    return zy155Api.getSearch(q.get('q'), q.get('page'), 'iqy')
  },
  async 'iqy/detail'(q) {
    return zy155Api.getDetail(q.get('id'), 'iqy')
  },
  async 'iqy/play'(q) {
    return zy155Api.getPlay(q.get('id'), q.get('ep'), q.get('playlist'), 'iqy')
  },

  // ---- 591AV 中转 ----
  async 'av591/home'() {
    return av591Api.getHome()
  },
  async 'av591/categories'() {
    return av591Api.getCategories()
  },
  async 'av591/list'(q) {
    return av591Api.getList(q.get('category'), q.get('page'))
  },
  async 'av591/search'(q) {
    return av591Api.getSearch(q.get('q'), q.get('page'))
  },
  async 'av591/detail'(q) {
    return av591Api.getDetail(q.get('id'))
  },
  async 'av591/play'(q, license) {
    return av591Api.getPlay(q.get('id'), config.publicBase, license.key)
  },

  // ---- 红果短剧中转 ----
  async 'hg2/home'() {
    return hg2Api.getHome()
  },
  async 'hg2/section'(q) {
    return hg2Api.getSection(q.get('section'), q.get('page'))
  },
  async 'hg2/categories'() {
    return hg2Api.getCategories()
  },
  async 'hg2/list'(q) {
    return hg2Api.getList(q.get('category'), q.get('page'))
  },
  async 'hg2/search'(q) {
    return hg2Api.getSearch(q.get('q'), q.get('page'))
  },
  async 'hg2/detail'(q) {
    return hg2Api.getDetail(q.get('id'))
  },
  async 'hg2/play'(q, license) {
    return hg2Api.getPlay(q.get('id'), q.get('ep'), config.publicBase, license.key)
  },
}

// 红果播放流代理：客户端带 ?k=<key> 取解密后的 MP4，relay 校验授权后透传（支持 Range）
async function proxyHongguoStream(req, res, url) {
  const rawKey = url.searchParams.get('k') || req.headers['x-license-key'] || ''
  const sid = url.searchParams.get('series_id') || ''
  const ep = url.searchParams.get('ep') || '1'

  if (!/^\d+$/.test(sid)) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: '缺少 series_id' })
  }

  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, {
      ok: false,
      code: verdict.code,
      message: verdict.message,
    })
  }

  const target = new URL(hg2Api.streamUrl(sid, ep))
  const headers = { ...hg2Api.backendHeaders() }
  if (req.headers.range) headers.range = String(req.headers.range)

  const upstream = http.request(
    {
      host: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: 'GET',
      headers,
    },
    (up) => {
      const out = {
        'Content-Type': up.headers['content-type'] || 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      }
      if (up.headers['content-length']) out['Content-Length'] = up.headers['content-length']
      if (up.headers['content-range']) out['Content-Range'] = up.headers['content-range']
      res.writeHead(up.statusCode || 200, out)
      up.pipe(res)
      store.recordRequest(verdict.license, { path: 'hg2/stream', status: up.statusCode || 200, ms: 0, ip: clientIp(req) })
    }
  )
  upstream.on('error', () => {
    try {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'UPSTREAM_ERROR', message: '红果后端取流失败' }))
    } catch {
      /* 已经发过头了 */
    }
  })
  res.on('close', () => upstream.destroy())
  upstream.end()
}

// 红果 HLS：/v1/hg2/hls/<sid>/<ep>/index.m3u8 与 /seg0001.ts
// 首片几秒就能开播，其余分片边转边给；key 放在 query 里（播放器不带自定义头）
async function handleHongguoHls(req, res, url) {
  const m = url.pathname.match(/^\/v1\/hg2\/hls\/(\d+)\/(\d+)\/(index\.m3u8|seg\d+\.ts)$/)
  if (!m) return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个分片' })

  const sid = m[1]
  const ep = m[2]
  const name = m[3]

  const rawKey = url.searchParams.get('k') || req.headers['x-license-key'] || ''
  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, { ok: false, code: verdict.code, message: verdict.message })
  }

  try {
    if (name === 'index.m3u8') {
      const text = await hg2Hls.getPlaylist(sid, ep)
      // 播放器解析相对分片地址时会丢掉 query，所以这里改写成带 key 的绝对地址
      const base = String(config.publicBase || '').replace(/\/+$/, '') + '/v1/hg2/hls/' + sid + '/' + ep + '/'
      const suffix = '?k=' + encodeURIComponent(rawKey || '')
      const rewritten = text
        .split('\n')
        .map((line) => {
          const t = line.trim()
          if (!t || t.startsWith('#')) return line
          return base + t + suffix
        })
        .join('\n')
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' })
      return res.end(rewritten)
    }

    const seg = await hg2Hls.getSegment(sid, ep, name)
    if (!seg) {
      return json(res, 504, { ok: false, code: 'SEGMENT_TIMEOUT', message: '分片还没转好，请稍后重试' })
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg.size, 'Cache-Control': 'no-store' })
    return fs.createReadStream(seg.path).pipe(res)
  } catch (err) {
    if (err instanceof RelayError) return json(res, err.status, { ok: false, code: err.code, message: err.message })
    console.error('[hg2/hls]', err)
    return json(res, 500, { ok: false, code: 'INTERNAL', message: '转码服务异常' })
  }
}

// 红果整集 MP4：转好就直出（支持 Range），没好就等它转完
async function serveHongguoMp4(req, res, url) {
  const m = url.pathname.match(/^\/v1\/hg2\/mp4\/(\d+)\/(\d+)\/play\.mp4$/)
  if (!m) return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个文件' })
  const sid = m[1]
  const ep = m[2]

  const rawKey = url.searchParams.get('k') || req.headers['x-license-key'] || ''
  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, { ok: false, code: verdict.code, message: verdict.message })
  }

  try {
    const file = await hg2Hls.ensureMp4(sid, ep)
    const stat = fs.statSync(file)
    const range = req.headers.range

    if (range) {
      const parts = String(range).replace(/bytes=/, '').split('-')
      const start = parseInt(parts[0], 10) || 0
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1
      const safeEnd = Math.min(end, stat.size - 1)
      if (start >= stat.size || safeEnd < start) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size })
        return res.end()
      }
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes ' + start + '-' + safeEnd + '/' + stat.size,
        'Accept-Ranges': 'bytes',
        'Content-Length': safeEnd - start + 1,
        'Cache-Control': 'no-store',
      })
      return fs.createReadStream(file, { start, end: safeEnd }).pipe(res)
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    })
    store.recordRequest(verdict.license, { path: 'hg2/mp4', status: 200, ms: 0, ip: clientIp(req) })
    return fs.createReadStream(file).pipe(res)
  } catch (err) {
    if (err instanceof RelayError) return json(res, err.status, { ok: false, code: err.code, message: err.message })
    console.error('[hg2/mp4]', err)
    return json(res, 500, { ok: false, code: 'INTERNAL', message: '转码服务异常' })
  }
}

// 591AV 流代理：relay 自己去跟 302、带 Referer，客户端只连 relay
async function serve591Stream(req, res, url) {
  const m = url.pathname.match(/^\/v1\/av591\/stream\/([a-z0-9]+)$/i)
  if (!m) return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个资源' })
  const vid = m[1]

  const rawKey = url.searchParams.get('k') || req.headers['x-license-key'] || ''
  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, { ok: false, code: verdict.code, message: verdict.message })
  }

  let target
  try {
    target = await av591Api.resolveStream(vid)
  } catch (err) {
    if (err instanceof RelayError) return json(res, err.status, { ok: false, code: err.code, message: err.message })
    return json(res, 502, { ok: false, code: 'UPSTREAM_ERROR', message: '取流失败' })
  }

  const headers = { ...target.headers }
  if (req.headers.range) headers.Range = String(req.headers.range)

  const upstream = https.request(
    target.url,
    { method: 'GET', headers },
    (up) => {
      // 上游可能还有一跳，继续跟
      if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
        const next = new URL(up.headers.location, target.url).toString()
        const u2 = https.request(next, { method: 'GET', headers }, (up2) => pipeUpstream(up2))
        u2.on('error', () => failUpstream())
        u2.end()
        return
      }
      pipeUpstream(up)
    }
  )

  function pipeUpstream(up) {
    const out = {
      'Content-Type': up.headers['content-type'] || 'application/vnd.apple.mpegurl',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    }
    if (up.headers['content-length']) out['Content-Length'] = up.headers['content-length']
    if (up.headers['content-range']) out['Content-Range'] = up.headers['content-range']
    res.writeHead(up.statusCode || 200, out)
    up.pipe(res)
    store.recordRequest(verdict.license, { path: 'av591/stream', status: up.statusCode || 200, ms: 0, ip: clientIp(req) })
  }

  function failUpstream() {
    try {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'UPSTREAM_ERROR', message: '取流失败' }))
    } catch {
      /* 头已经发出去了 */
    }
  }

  upstream.on('error', () => failUpstream())
  res.on('close', () => upstream.destroy())
  upstream.end()
}

// 通用流代理：客户端只连 relay，由服务器去拉 CDN（解决某些网络下 CDN 不可达）
// 用法 /v1/proxy?k=<license>&u=<urlsafe-base64 目标地址>
function decodeProxyTarget(raw) {
  try {
    const s = String(raw || '')
      .replace(/-/g, '+')
      .replace(/_/g, '/')
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
    const url = Buffer.from(s + pad, 'base64').toString('utf8')
    if (!/^https?:\/\//i.test(url)) return null
    return url
  } catch {
    return null
  }
}

function encodeProxyTarget(url) {
  return Buffer.from(String(url), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

// 把 m3u8 里的地址全部改写成走 relay
function rewritePlaylist(text, baseUrl, key, referer) {
  const toProxy = (u) => {
    let abs = u
    try {
      abs = new URL(u, baseUrl).toString()
    } catch {
      return u
    }
    return '/v1/proxy?k=' + encodeURIComponent(key) + '&u=' + encodeProxyTarget(abs)
  }
  const out = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      // EXT-X-MAP:URI="..." 这类内嵌地址也要改写
      out.push(
        line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + toProxy(u) + '"')
      )
      continue
    }
    out.push(toProxy(line))
  }
  return out.join('\n') + '\n'
}

async function serveProxy(req, res, url) {
  const rawKey = url.searchParams.get('k') || req.headers['x-license-key'] || ''
  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, { ok: false, code: verdict.code, message: verdict.message })
  }

  const target = decodeProxyTarget(url.searchParams.get('u'))
  if (!target) return json(res, 400, { ok: false, code: 'INVALID_ARGUMENT', message: '目标地址不合法' })

  const referer = url.searchParams.get('r') || ''
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
    Accept: '*/*',
  }
  if (referer) headers.Referer = referer
  if (req.headers.range) headers.Range = String(req.headers.range)

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25000)
    const up = await fetch(target, { headers, redirect: 'follow', signal: controller.signal })
    clearTimeout(timer)

    if (!up.ok) {
      return json(res, up.status === 404 ? 404 : 502, {
        ok: false,
        code: 'UPSTREAM_ERROR',
        message: '源站返回 ' + up.status,
      })
    }

    const ctype = up.headers.get('content-type') || ''
    const isPlaylist =
      /mpegurl/i.test(ctype) || /\.m3u8(\?|$)/i.test(target) || /\.m3u8(\?|$)/i.test(up.url || '')

    if (isPlaylist) {
      const text = await up.text()
      const body = text.includes('#EXTM3U') ? rewritePlaylist(text, up.url || target, rawKey, referer) : text
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      })
      store.recordRequest(verdict.license, { path: 'proxy/m3u8', status: 200, ms: 0, ip: clientIp(req) })
      return res.end(body)
    }

    const len = up.headers.get('content-length')
    const out = {
      'Content-Type': ctype || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    }
    if (len) out['Content-Length'] = len
    res.writeHead(up.statusCode || 200, out)
    const buf = Buffer.from(await up.arrayBuffer())
    store.recordRequest(verdict.license, { path: 'proxy/seg', status: up.statusCode || 200, ms: 0, ip: clientIp(req) })
    return res.end(buf)
  } catch (err) {
    return json(res, 502, { ok: false, code: 'UPSTREAM_ERROR', message: '拉流失败：' + err.message })
  }
}

async function handleV1(req, res, url) {
  const name = url.pathname.replace(/^\/v1\//, '')
  const route = V1_ROUTES[name]
  if (!route) return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个接口' })

  const rawKey = req.headers['x-license-key'] || url.searchParams.get('key') || ''
  const verdict = store.verifyKey(rawKey, { ip: clientIp(req) })
  if (!verdict.ok) {
    return json(res, verdict.status || 403, {
      ok: false,
      code: verdict.code,
      message: verdict.message,
      ...(verdict.expiresAt ? { expiresAt: verdict.expiresAt } : {}),
      ...(verdict.retryAfterSec ? { retryAfterSec: verdict.retryAfterSec } : {}),
    }, verdict.retryAfterSec ? { 'Retry-After': String(verdict.retryAfterSec) } : {})
  }

  const t0 = Date.now()
  try {
    const data = await route(url.searchParams, verdict.license)
    store.recordRequest(verdict.license, { path: name, status: 200, ms: Date.now() - t0, ip: clientIp(req) })
    return json(res, 200, { ok: true, data })
  } catch (err) {
    const relay = err instanceof RelayError ? err : null
    const status = relay ? relay.status : 500
    store.recordRequest(verdict.license, { path: name, status, ms: Date.now() - t0, ip: clientIp(req) })
    if (relay) {
      return json(res, status, { ok: false, code: relay.code, message: relay.message, ...relay.extra })
    }
    console.error('[v1/' + name + ']', err)
    return json(res, 500, { ok: false, code: 'INTERNAL', message: '服务器内部错误' })
  }
}

// ---- 后台 API ------------------------------------------------------------

async function handleAdminApi(req, res, url) {
  const route = url.pathname.replace(/^\/admin\/api\//, '')
  const method = req.method || 'GET'

  if (route === 'login' && method === 'POST') {
    const ip = clientIp(req)

    // 同一个 IP 连续试错就锁一会儿，避免密码被慢慢磨
    const gate = loginGuard(ip)
    if (!gate.ok) {
      return json(res, 429, { ok: false, code: 'TOO_MANY_ATTEMPTS', message: gate.message })
    }

    const body = await readJson(req)
    const password = String(body.password || '')
    if (!config.adminPassword) {
      return json(res, 500, { ok: false, code: 'NO_ADMIN_PASSWORD', message: '服务端没有配置 ADMIN_PASSWORD' })
    }
    const a = Buffer.from(password)
    const b = Buffer.from(config.adminPassword)
    const same = a.length === b.length && crypto.timingSafeEqual(a, b)
    if (!same) {
      gate.fail()
      await new Promise((r) => setTimeout(r, 400))
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '密码不对' })
    }
    gate.pass()

    // 密码对了就认这台机器：换宽带 IP 之后不用再找运维改白名单
    const autoAdded = allowIpIfNeeded(ip)

    const session = store.makeSession()
    return json(res, 200, { ok: true, exp: session.exp, autoAllowedIp: autoAdded || undefined }, {
      'Set-Cookie': `lg_admin=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionHours * 3600}`,
    })
  }

  if (route === 'logout' && method === 'POST') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'lg_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' })
  }

  if (!requireAdmin(req, res)) return

  if (route === 'session') return json(res, 200, { ok: true, hours: config.sessionHours })

  if (route === 'stats') {
    return json(res, 200, {
      ok: true,
      data: {
        ...store.stats(),
        huangguo: hgApi.health(),
        cache: cacheStats(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        upstream: { site: config.site, api: config.api },
      },
    })
  }

  if (route === 'licenses' && method === 'GET') {
    const q = String(url.searchParams.get('q') || '').toLowerCase()
    const rows = store.listLicenses()
      .filter((r) => !q || r.key.toLowerCase().includes(q) || String(r.name).toLowerCase().includes(q))
      .map((r) => ({
        ...r,
        todayCount: store.todayCount(r.key),
        devices: store.deviceCountOf(r.key),
        daysLeft: Math.max(0, Math.ceil((r.expiresAt - Date.now()) / 86400000)),
        expired: Date.now() >= r.expiresAt,
      }))
    return json(res, 200, { ok: true, data: rows })
  }

  if (route === 'export' && method === 'GET') {
    const rows = store.listLicenses()
    const cell = (v) => {
      const s = v == null ? '' : String(v)
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
    }
    const fmt = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '')
    const head = ['key', 'name', 'plan', 'expiresAt', 'daysLeft', 'enabled', 'deviceLimit', 'devices', 'quotaPerMin', 'todayCount', 'createdAt', 'lastSeenAt', 'lastIp', 'note']
    const lines = [head.join(',')]
    for (const r of rows) {
      lines.push([
        r.key, r.name, r.plan,
        fmt(r.expiresAt),
        Math.max(0, Math.ceil((r.expiresAt - Date.now()) / 86400000)),
        r.enabled ? 1 : 0,
        r.deviceLimit,
        store.deviceCountOf(r.key),
        r.quotaPerMin,
        store.todayCount(r.key),
        fmt(r.createdAt),
        fmt(r.lastSeenAt),
        r.lastIp,
        r.note,
      ].map(cell).join(','))
    }
    const csv = '\uFEFF' + lines.join('\r\n') + '\r\n'
    const stamp = new Date().toISOString().slice(0, 10)
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="languo-licenses-${stamp}.csv"`,
      'Cache-Control': 'no-store',
    })
    return res.end(csv)
  }

  if (route === 'bulk' && method === 'POST') {
    const body = await readJson(req)
    const action = String(body.action || '')
    const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean) : []
    if (!keys.length) return json(res, 400, { ok: false, code: 'NO_KEYS', message: '没有选中任何 key' })
    if (keys.length > 500) return json(res, 400, { ok: false, code: 'TOO_MANY', message: '一次最多 500 个' })

    const done = []
    const failed = []
    for (const key of keys) {
      let result
      if (action === 'extend') result = store.updateLicense(key, { extendsDays: Number(body.days) || 30 })
      else if (action === 'disable') result = store.updateLicense(key, { enabled: false })
      else if (action === 'enable') result = store.updateLicense(key, { enabled: true })
      else if (action === 'deviceLimit') result = store.updateLicense(key, { deviceLimit: Number(body.deviceLimit) || 0 })
      else if (action === 'delete') result = store.deleteLicense(key)
      else result = { ok: false, code: 'BAD_ACTION', message: '不支持的操作：' + action }
      if (result.ok) done.push(key)
      else failed.push({ key, message: result.message || result.code })
    }
    return json(res, 200, { ok: true, data: { action, done: done.length, failed } })
  }

  if (route === 'licenses' && method === 'POST') {
    const body = await readJson(req)
    const result = store.createLicense({
      name: body.name,
      product: body.product,
      plan: body.plan,
      days: body.days,
      expiresAt: body.expiresAt,
      quotaPerMin: body.quotaPerMin,
      deviceLimit: body.deviceLimit,
      note: body.note,
      key: body.key,
    })
    return json(res, result.ok ? 200 : 400, result)
  }

  const m = route.match(/^licenses\/([^/]+)$/)
  if (m) {
    const key = decodeURIComponent(m[1])
    if (method === 'PATCH') {
      const body = await readJson(req)
      const result = store.updateLicense(key, body)
      return json(res, result.ok ? 200 : 400, result)
    }
    if (method === 'DELETE') {
      const result = store.deleteLicense(key)
      return json(res, result.ok ? 200 : 404, result)
    }
    if (method === 'GET') {
      const row = store.getLicense(key)
      if (!row) return json(res, 404, { ok: false, code: 'NOT_FOUND', message: '没有这个 key' })
      return json(res, 200, {
        ok: true,
        data: { license: row, usage: store.usageFor(key, 7), logs: store.tailLogs(50, key) },
      })
    }
  }

  if (route === 'logs' && method === 'GET') {
    const limit = Math.min(500, Number(url.searchParams.get('limit') || 100))
    return json(res, 200, { ok: true, data: store.tailLogs(limit, String(url.searchParams.get('key') || '')) })
  }

  if (route === 'usage' && method === 'GET') {
    return json(res, 200, { ok: true, data: store.usageFor(String(url.searchParams.get('key') || ''), Number(url.searchParams.get('days') || 7)) })
  }

  return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个后台接口' })
}

// ---- 服务 ----------------------------------------------------------------

function serveAdmin(res, file) {
  const target = path.join(publicDir, file)
  let body
  try {
    body = fs.readFileSync(target)
  } catch {
    return text(res, 404, '后台页面缺失：public/' + file)
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'))
  const pathname = url.pathname

  try {
    if (pathname === '/health') {
      return json(res, 200, {
        ok: true,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        ...cacheStats(),
        huangguo: hgApi.health(),
      })
    }
    // 订阅发布目录：manifest.json 与插件 js 放一起，HGhub 填 /pub/<manifest>.json 即可
    if (pathname.startsWith('/pub/')) {
      const name = pathname.slice('/pub/'.length)
      if (!/^[A-Za-z0-9._-]+\.(json|js|txt|zip|sh|tgz)$/.test(name)) {
        return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个文件' })
      }
      const file = path.join(config.dataDir, 'published', name)
      const types = { '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.txt': 'text/plain; charset=utf-8' }
      const ext = path.extname(name).toLowerCase()
      try {
        const stat = fs.statSync(file)
        res.writeHead(200, {
          'Content-Type': types[ext] || 'application/octet-stream',
          'Content-Length': stat.size,
          'Cache-Control': 'no-store',
        })
        return fs.createReadStream(file).pipe(res)
      } catch {
        // 静态文件不存在时，按 key 现场生成（后台手动新建的授权不必再跑脚本）
        const generated = generateSubscription(name)
        if (generated) {
          res.writeHead(200, { 'Content-Type': generated.type, 'Cache-Control': 'no-store' })
          return res.end(generated.body)
        }
        return json(res, 404, { ok: false, code: 'NOT_FOUND', message: '文件不存在' })
      }
    }
    // 自检用：返回请求方 IP，方便把 IP 填进后台白名单
    if (pathname === '/whoami') {
      return json(res, 200, {
        ip: clientIp(req),
        allowListConfigured: config.adminAllowIps.length > 0,
        allowed: ipAllowed(req),
      })
    }
    if (pathname.startsWith('/v1/hg2/hls/')) return await handleHongguoHls(req, res, url)
    if (pathname.startsWith('/v1/hg2/mp4/')) return await serveHongguoMp4(req, res, url)
    if (pathname.startsWith('/v1/av591/stream/')) return await serve591Stream(req, res, url)
    if (pathname === '/v1/proxy') return await serveProxy(req, res, url)
    if (pathname === '/v1/hg2/stream') return await proxyHongguoStream(req, res, url)
    if (pathname.startsWith('/v1/')) return await handleV1(req, res, url)
    // 对外发布的远端签名授权文件：把 xxx.json 放进 data/licenses-published/ 即可公网访问
    if (pathname.startsWith('/license/')) {
      const name = pathname.slice('/license/'.length)
      if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) {
        return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个授权文件' })
      }
      const file = path.join(config.dataDir, 'licenses-published', name)
      try {
        const body = fs.readFileSync(file)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        return res.end(body)
      } catch {
        return json(res, 404, { ok: false, code: 'NOT_FOUND', message: '授权文件不存在' })
      }
    }
    if (pathname === '/admin' || pathname === '/admin/') {
      // 页面本身没有数据，IP 不符也给登录页；输对密码后会自动把 IP 加进白名单
      return serveAdmin(res, 'admin.html')
    }
    if (pathname.startsWith('/admin/api/')) {
      const isLogin = pathname === '/admin/api/login'
      if (!isLogin && !ipAllowed(req)) {
        return json(res, 403, {
          ok: false,
          code: 'IP_NOT_ALLOWED',
          message: '这个 IP 不在后台白名单里。如果密码没变，重新登录一次即可自动放行；也可以访问 /whoami 查看当前 IP',
        })
      }
      return await handleAdminApi(req, res, url)
    }
    if (pathname === '/') return text(res, 200, 'languo-relay ok\n后台：/admin\n接口：/v1/home（需 X-License-Key）\n')
    return json(res, 404, { ok: false, code: 'NO_ROUTE', message: '没有这个路径' })
  } catch (err) {
    if (err instanceof RelayError) return json(res, err.status, { ok: false, code: err.code, message: err.message })
    console.error('[server]', err)
    return json(res, 500, { ok: false, code: 'INTERNAL', message: '服务器内部错误' })
  }
})

// ---- 启动 ----------------------------------------------------------------

const problems = assertAdminConfig()
const info = store.initStore()
console.log(`[store] 已加载 ${info.count} 个授权`)
if (problems.length) {
  console.warn('[config] ' + problems.join('；') + ' —— 后台登录会被拒绝')
}

server.listen(config.port, config.host, () => {
  console.log(`languo-relay 已启动：http://${config.host}:${config.port}`)
  console.log(`  后台  http://127.0.0.1:${config.port}/admin`)
  console.log(`  接口  http://127.0.0.1:${config.port}/v1/home（需要 X-License-Key）`)
  console.log(`  数据  ${config.dataDir}`)
})

function shutdown(signal) {
  console.log(`收到 ${signal}，落盘退出`)
  try { store.flush() } catch { /* ignore */ }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
