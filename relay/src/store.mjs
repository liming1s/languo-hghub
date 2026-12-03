import fs from 'node:fs'
import crypto from 'node:crypto'
import { config, paths, ensureDataDir, readMeta, writeMeta } from './config.mjs'

// 单进程内存态 + 原子落盘：几千个 key 的量级，JSON 足够，且没有原生依赖
let licenses = new Map()
let usage = {} // { 'YYYY-MM-DD': { KEY: count } }
let dirty = false
let flushTimer = null

function today() {
  const d = new Date()
  const pad = (n) => (n < 10 ? '0' + n : '' + n)
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function initStore() {
  ensureDataDir()
  const doc = readJson(paths.licenses, { licenses: [] })
  licenses = new Map()
  for (const row of Array.isArray(doc.licenses) ? doc.licenses : []) {
    if (row && typeof row.key === 'string') licenses.set(row.key, normalize(row))
  }
  usage = readJson(paths.usage, {})
  pruneUsage()
  markDirty()
  if (flushTimer) clearInterval(flushTimer)
  flushTimer = setInterval(flush, 15000)
  flushTimer.unref?.()
  return { count: licenses.size }
}

export function markDirty() {
  dirty = true
}

export function flush() {
  if (!dirty) return false
  dirty = false
  writeJsonAtomic(paths.licenses, { licenses: Array.from(licenses.values()) })
  writeJsonAtomic(paths.usage, usage)
  if (flushTimer) clearInterval(flushTimer)
  flushTimer = setInterval(flush, 15000)
  flushTimer.unref?.()
  return true
}

function normalize(row) {
  return {
    key: String(row.key),
    name: String(row.name || ''),
    product: String(row.product || ''),
    plan: String(row.plan || ''),
    expiresAt: Number(row.expiresAt) || 0,
    enabled: row.enabled !== false,
    createdAt: Number(row.createdAt) || Date.now(),
    note: String(row.note || ''),
    quotaPerMin: Number(row.quotaPerMin) || config.defaultQuotaPerMin,
    deviceLimit: Number(row.deviceLimit) || 0,
    firstSeenAt: Number(row.firstSeenAt) || Number(row.lastSeenAt) || 0,
    lastSeenAt: Number(row.lastSeenAt) || 0,
    lastIp: String(row.lastIp || ''),
    revokedAt: Number(row.revokedAt) || 0,
  }
}

// ---- key 生成 ------------------------------------------------------------

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 去掉易混的 I/O/0/1

export function generateKey(prefix = 'LG') {
  const block = () =>
    Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('')
  return `${prefix}-${block()}-${block()}`
}

// ---- CRUD ----------------------------------------------------------------

export function listLicenses() {
  // 按客户名里的数字正序（客户1 → 客户100），没编号的排最后
  const orderOf = (r) => {
    const m = String(r.name || '').match(/\d+/)
    return m ? Number(m[0]) : Number.MAX_SAFE_INTEGER
  }
  return Array.from(licenses.values()).sort((a, b) => {
    const na = orderOf(a)
    const nb = orderOf(b)
    if (na !== nb) return na - nb
    return a.createdAt - b.createdAt
  })
}

export function getLicense(key) {
  return licenses.get(String(key || '').trim()) || null
}

export function createLicense(input = {}) {
  if (licenses.size >= config.maxKeys) {
    return { ok: false, code: 'TOO_MANY_KEYS', message: `授权数量已达上限 ${config.maxKeys}` }
  }
  const days = Number(input.days)
  const expireAt = Number(input.expiresAt) > 0
    ? Number(input.expiresAt)
    : Date.now() + Math.max(1, Number.isFinite(days) && days > 0 ? days : config.defaultDays) * 24 * 3600 * 1000
  if (expireAt <= Date.now()) return { ok: false, code: 'BAD_EXPIRY', message: '到期时间必须在将来' }

  let key = String(input.key || '').trim()
  if (key) {
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(key)) return { ok: false, code: 'BAD_KEY', message: 'key 只能包含字母数字-_，4~64 位' }
    if (licenses.has(key)) return { ok: false, code: 'DUPLICATE_KEY', message: '这个 key 已经存在' }
  } else {
    do {
      key = generateKey()
    } while (licenses.has(key))
  }

  const row = normalize({
    key,
    name: input.name,
    plan: input.plan,
    product: input.product,
    expiresAt: expireAt,
    enabled: true,
    quotaPerMin: input.quotaPerMin,
    deviceLimit: input.deviceLimit,
    note: input.note,
  })
  licenses.set(key, row)
  markDirty()
  flush()
  return { ok: true, license: row }
}

export function updateLicense(key, patch = {}) {
  const row = getLicense(key)
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '没有这个 key' }

  if (patch.name !== undefined) row.name = String(patch.name).slice(0, 64)
  if (patch.product !== undefined) row.product = String(patch.product).slice(0, 32)
  if (patch.plan !== undefined) row.plan = String(patch.plan).slice(0, 32)
  if (patch.note !== undefined) row.note = String(patch.note).slice(0, 500)
  if (patch.quotaPerMin !== undefined) {
    const q = Number(patch.quotaPerMin)
    if (!Number.isFinite(q) || q < 1) return { ok: false, code: 'BAD_QUOTA', message: '每分钟配额必须 ≥ 1' }
    row.quotaPerMin = Math.round(q)
  }
  if (patch.deviceLimit !== undefined) {
    const d = Number(patch.deviceLimit)
    if (!Number.isFinite(d) || d < 0) return { ok: false, code: 'BAD_DEVICE_LIMIT', message: '设备数上限不能为负（0 表示不限）' }
    row.deviceLimit = Math.round(d)
    if (row.deviceLimit === 0) deviceSeen.delete(row.key)
  }
  if (patch.enabled !== undefined) {
    row.enabled = patch.enabled !== false
    row.revokedAt = row.enabled ? 0 : Date.now()
  }
  if (patch.days !== undefined && Number(patch.days) > 0) {
    row.expiresAt = Date.now() + Number(patch.days) * 24 * 3600 * 1000
  } else if (patch.extendsDays !== undefined && Number(patch.extendsDays) > 0) {
    const base = Math.max(row.expiresAt, Date.now())
    row.expiresAt = base + Number(patch.extendsDays) * 24 * 3600 * 1000
  } else if (patch.expiresAt !== undefined) {
    const t = Number(patch.expiresAt)
    if (!Number.isFinite(t) || t <= 0) return { ok: false, code: 'BAD_EXPIRY', message: '到期时间无效' }
    row.expiresAt = t
  }
  markDirty()
  flush()
  return { ok: true, license: row }
}

export function deleteLicense(key) {
  const row = getLicense(key)
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '没有这个 key' }
  licenses.delete(String(key))
  markDirty()
  flush()
  return { ok: true }
}

// ---- 校验（每次请求都走）--------------------------------------------------

const rateBuckets = new Map() // key -> { windowStart, count }

// 设备指纹（无客户端配合时就是 IP）：24 小时窗口内同一个 key 见过多少台设备
const DEVICE_WINDOW_MS = 24 * 3600 * 1000
const deviceSeen = new Map() // key -> Map(ip -> lastSeenAt)

function pruneDevices(key) {
  const m = deviceSeen.get(key)
  if (!m) return 0
  const cutoff = Date.now() - DEVICE_WINDOW_MS
  let count = 0
  for (const [ip, at] of m) {
    if (at < cutoff) m.delete(ip)
    else count += 1
  }
  if (!m.size) deviceSeen.delete(key)
  return count
}

function touchDevice(key, ip) {
  if (!ip) return
  let m = deviceSeen.get(key)
  if (!m) {
    m = new Map()
    deviceSeen.set(key, m)
  }
  m.set(ip, Date.now())
}

function deviceKnown(key, ip) {
  const m = deviceSeen.get(key)
  return !!(m && ip && m.has(ip))
}

export function deviceCountOf(key) {
  return pruneDevices(key)
}

export function deviceCountTotal() {
  let n = 0
  for (const key of deviceSeen.keys()) n += pruneDevices(key)
  return n
}

export function verifyKey(rawKey, meta) {
  const key = String(rawKey || '').trim()
  if (!key) return { ok: false, code: 'LICENSE_MISSING', message: '缺少授权 key', status: 401 }
  const row = licenses.get(key)
  if (!row) return { ok: false, code: 'LICENSE_INVALID', message: '授权 key 不存在', status: 403 }
  if (!row.enabled) return { ok: false, code: 'LICENSE_DISABLED', message: '授权已被停用', status: 403 }
  if (Date.now() >= row.expiresAt) {
    return { ok: false, code: 'LICENSE_EXPIRED', message: '授权已到期，续期后才能继续观看', status: 403, expiresAt: row.expiresAt }
  }

  const ip = meta && meta.ip ? String(meta.ip) : ''
  if (ip) {
    const known = deviceKnown(key, ip)
    const used = pruneDevices(key)
    if (row.deviceLimit > 0 && !known && used >= row.deviceLimit) {
      return {
        ok: false,
        code: 'DEVICE_LIMIT',
        message: '这个授权已经在 ' + used + ' 台设备上使用（上限 ' + row.deviceLimit + ' 台），换网络或联系管理员',
        status: 403,
      }
    }
    // 不限设备数时也记录，后台才看得到真实设备数
    touchDevice(key, ip)
  }

  const now = Date.now()
  const bucket = rateBuckets.get(key)
  const limit = row.quotaPerMin || config.defaultQuotaPerMin
  if (!bucket || now - bucket.windowStart >= 60000) {
    rateBuckets.set(key, { windowStart: now, count: 1 })
  } else if (bucket.count >= limit) {
    return {
      ok: false,
      code: 'RATE_LIMITED',
      message: `请求太频繁（每分钟上限 ${limit} 次）`,
      status: 429,
      retryAfterSec: Math.ceil((60000 - (now - bucket.windowStart)) / 1000),
    }
  } else {
    bucket.count += 1
  }

  return { ok: true, license: row }
}

// ---- 用量与日志 ----------------------------------------------------------

export function recordRequest(license, meta) {
  const day = today()
  if (!usage[day]) usage[day] = {}
  usage[day][license.key] = (usage[day][license.key] || 0) + 1
  const now = Date.now()
  if (!license.firstSeenAt) license.firstSeenAt = now
  license.lastSeenAt = now
  if (meta && meta.ip) license.lastIp = String(meta.ip).slice(0, 64)
  markDirty()

  const line = JSON.stringify({
    at: Date.now(),
    key: license.key,
    name: license.name,
    path: meta && meta.path,
    status: meta && meta.status,
    ms: meta && meta.ms,
    ip: meta && meta.ip,
  })
  try {
    fs.appendFileSync(paths.logs, line + '\n', 'utf8')
  } catch {
    /* 日志失败不影响请求 */
  }
}

export function usageFor(key, days = 7) {
  const out = []
  const now = new Date()
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000)
    const pad = (n) => (n < 10 ? '0' + n : '' + n)
    const day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    out.push({ day, count: (usage[day] && usage[day][key]) || 0 })
  }
  return out
}

export function todayCount(key) {
  const day = today()
  return (usage[day] && usage[day][key]) || 0
}

export function stats() {
  const all = Array.from(licenses.values())
  const day = today()
  const todayUsage = usage[day] || {}
  let todayRequests = 0
  for (const k of Object.keys(todayUsage)) todayRequests += todayUsage[k]

  const now = Date.now()
  const startOfDay = (() => {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  })()
  const endOfDay = startOfDay + 86400000
  const soon = now + 7 * 86400000

  const active = all.filter((r) => r.enabled && now < r.expiresAt)
  const expired = all.filter((r) => now >= r.expiresAt)
  const recently = all.filter((r) => now - r.lastSeenAt < 24 * 3600 * 1000)

  // 近 7 天总体请求趋势
  const trend7 = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now - i * 86400000)
    const pad = (n) => (n < 10 ? '0' + n : '' + n)
    const k = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    const bucket = usage[k] || {}
    let sum = 0
    for (const key of Object.keys(bucket)) sum += bucket[key]
    trend7.push({ day: k, count: sum })
  }

  return {
    total: all.length,
    active: active.length,
    expired: expired.length,
    disabled: all.filter((r) => !r.enabled).length,
    seenToday: recently.length,
    todayRequests,
    devices: deviceCountTotal(),
    deviceLimited: all.filter((r) => r.deviceLimit > 0).length,

    // ---- 运营指标 ----
    todayActivated: all.filter((r) => r.firstSeenAt >= startOfDay && r.firstSeenAt < endOfDay).length,
    todayCreated: all.filter((r) => r.createdAt >= startOfDay && r.createdAt < endOfDay).length,
    todayExpiring: all.filter((r) => r.enabled && r.expiresAt >= startOfDay && r.expiresAt < endOfDay).length,
    expiringSoon: all.filter((r) => r.enabled && r.expiresAt > now && r.expiresAt <= soon).length,
    neverUsed: all.filter((r) => !r.firstSeenAt).length,
    usedToday: all.filter((r) => r.lastSeenAt >= startOfDay && r.lastSeenAt < endOfDay).length,
    activeKeysToday: Object.keys(todayUsage).filter((k) => todayUsage[k] > 0).length,
    trend7,
  }
}

export function tailLogs(limit = 100, filterKey = '') {
  let text = ''
  try {
    const stat = fs.statSync(paths.logs)
    const size = Math.min(stat.size, 512 * 1024)
    const fd = fs.openSync(paths.logs, 'r')
    const buf = Buffer.alloc(size)
    fs.readSync(fd, buf, 0, size, stat.size - size)
    fs.closeSync(fd)
    text = buf.toString('utf8')
  } catch {
    return []
  }
  const lines = text.split('\n').filter(Boolean)
  const out = []
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const row = JSON.parse(lines[i])
      if (filterKey && row.key !== filterKey) continue
      out.push(row)
    } catch {
      /* 忽略半行 */
    }
  }
  return out
}

export function pruneUsage() {
  const keep = config.usageKeepDays
  const days = Object.keys(usage).sort()
  while (days.length > keep) {
    delete usage[days.shift()]
    markDirty()
  }
  // 日志按天裁剪
  try {
    const stat = fs.statSync(paths.logs)
    if (stat.size > 32 * 1024 * 1024) {
      const rows = tailLogs(20000)
      fs.writeFileSync(paths.logs, rows.reverse().map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    }
  } catch {
    /* 没有日志文件 */
  }
}

// ---- 后台会话 ------------------------------------------------------------

export function readSessionSecret() {
  return readMeta().sessionSecret || config.sessionSecret
}

export function saveSessionSecret(secret) {
  const meta = readMeta()
  meta.sessionSecret = secret
  writeMeta(meta)
}

export function signSession(payload) {
  const secret = readSessionSecret()
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url')
}

export function makeSession() {
  const exp = Date.now() + config.sessionHours * 3600 * 1000
  const payload = `admin.${exp}`
  return { payload, token: payload + '.' + signSession(payload), exp }
}

export function checkSession(token) {
  if (typeof token !== 'string') return false
  const at = token.lastIndexOf('.')
  if (at < 0) return false
  const payload = token.slice(0, at)
  const sig = token.slice(at + 1)
  if (signSession(payload) !== sig) return false
  const exp = Number(payload.split('.')[1])
  return Number.isFinite(exp) && Date.now() < exp
}
