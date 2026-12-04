import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

function env(name, fallback) {
  const v = process.env[name]
  return v === undefined || v === '' ? fallback : v
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const config = {
  port: Number(env('PORT', 8787)),
  host: env('HOST', '0.0.0.0'),
  dataDir: path.resolve(env('DATA_DIR', path.join(root, 'data'))),
  adminPassword: env('ADMIN_PASSWORD', ''),
  sessionSecret: env('SESSION_SECRET', ''),
  sessionHours: Number(env('SESSION_HOURS', 12)),

  // 上游站点
  site: env('UPSTREAM_SITE', 'https://languodrama.com'),
  api: env('UPSTREAM_API', 'https://api1.languotv.com'),
  huangguoSite: env('UPSTREAM_HUANGGUO', 'https://huangguoai.com'),
  // 黄果站点在国内被 SNI 阻断：走本机 WARP 的 socks5 出口 + DoH 解析真实 IP
  huangguoProxy: env('HUANGGUO_PROXY', 'socks5://127.0.0.1:40000'),
  huangguoIps: env('HUANGGUO_IPS', '99.84.41.9,99.84.41.69,99.84.41.44,99.84.41.30'),
  // 插件里要写死的中转地址（客户端从这里取数据），换域名只改这一处
  publicBase: env('PUBLIC_BASE', 'http://103.236.97.121:23920'),
  // 红果：本地 hongguo-web 后端（纯 JS 签名 + CENC 解密）
  hongguoBackend: env('HONGGUO_BACKEND', 'http://127.0.0.1:8000'),
  hongguoApiKey: env('HONGGUO_API_KEY', ''),
  hongguoProduct: env('HONGGUO_PRODUCT', '红果短剧'),
  // 红果源是 HEVC，宿主（WebView2）解不了，必须转成 H.264 的 HLS
  hg2HlsDir: env('HG2_HLS_DIR', '/opt/hg2-hls'),
  hg2HlsConcurrency: Number(env('HG2_HLS_CONCURRENCY', 2)),
  hg2HlsKeepDays: Number(env('HG2_HLS_KEEP_DAYS', 3)),
  hg2HlsHeight: Number(env('HG2_HLS_HEIGHT', 854)),
  hg2HlsCrf: Number(env('HG2_HLS_CRF', 31)),
  hg2HlsThreads: Number(env('HG2_HLS_THREADS', 2)),
  hg2HlsCacheMb: Number(env('HG2_HLS_CACHE_MB', 1200)),
  timeoutMs: Number(env('UPSTREAM_TIMEOUT_MS', 15000)),

  // 缓存（秒）
  ttl: {
    home: Number(env('CACHE_HOME_SEC', 300)),
    list: Number(env('CACHE_LIST_SEC', 120)),
    detail: Number(env('CACHE_DETAIL_SEC', 60)),
    play: Number(env('CACHE_PLAY_SEC', 0)),
  },

  // 授权默认值
  defaultDays: Number(env('LICENSE_DEFAULT_DAYS', 30)),
  defaultQuotaPerMin: Number(env('LICENSE_QUOTA_PER_MIN', 120)),
  maxKeys: Number(env('LICENSE_MAX_KEYS', 5000)),

  // 日志
  logKeepDays: Number(env('LOG_KEEP_DAYS', 14)),
  usageKeepDays: Number(env('USAGE_KEEP_DAYS', 30)),

  // 是否信任 X-Forwarded-For（放在自己可控的反代后面才开；Cloudflare 场景用 CF-Connecting-IP，无需开）
  trustProxy: env('TRUST_PROXY', '0') === '1',

  // 后台 IP 白名单：逗号分隔。留空 = 不限制；127.0.0.1 永远放行（方便服务器上自检）
  adminAllowIps: (env('ADMIN_ALLOW_IPS', '') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // 图床解密参数（下发给宿主，属于公开值）
  imageKey: 'f5d965df75336270',
  imageIv: '97b60394abc2fbe1',
}

export const paths = {
  licenses: path.join(config.dataDir, 'licenses.json'),
  usage: path.join(config.dataDir, 'usage.json'),
  logs: path.join(config.dataDir, 'requests.ndjson'),
  meta: path.join(config.dataDir, 'meta.json'),
}

export function ensureDataDir() {
  fs.mkdirSync(config.dataDir, { recursive: true })
}

export function assertAdminConfig() {
  const problems = []
  if (!config.adminPassword) problems.push('缺少 ADMIN_PASSWORD')
  else if (config.adminPassword.length < 8) problems.push('ADMIN_PASSWORD 太短（至少 8 位）')
  if (!config.sessionSecret) {
    // 没配就生成一个落到 meta.json，保证重启后 session 不失效
    const meta = readMeta()
    if (!meta.sessionSecret) {
      meta.sessionSecret = Buffer.from(String(Date.now()) + Math.random()).toString('base64url').slice(0, 32)
      writeMeta(meta)
    }
    config.sessionSecret = meta.sessionSecret
  }
  return problems
}

export function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(paths.meta, 'utf8'))
  } catch {
    return {}
  }
}

export function writeMeta(meta) {
  ensureDataDir()
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), 'utf8')
}
