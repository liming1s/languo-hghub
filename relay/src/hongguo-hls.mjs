// 红果 HLS 转码：把 HEVC 源边转成 H.264 的 HLS 分片，播放器首片几秒就能开播
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.mjs'
import { RelayError } from './upstream.mjs'

const CACHE_ROOT = config.hg2HlsDir || '/opt/hg2-hls'
const MAX_CONCURRENT = Number(config.hg2HlsConcurrency || 2)
const KEEP_DAYS = Number(config.hg2HlsKeepDays || 3)

const jobs = new Map() // key -> { state, dir, proc, startedAt, error }
let running = 0
const queue = []

fs.mkdirSync(CACHE_ROOT, { recursive: true })

const jobKey = (sid, ep) => String(sid) + '_' + String(ep)
const jobDir = (sid, ep) => path.join(CACHE_ROOT, String(sid), String(ep))

function m3u8Path(sid, ep) {
  return path.join(jobDir(sid, ep), 'index.m3u8')
}

function isReady(sid, ep) {
  try {
    const p = m3u8Path(sid, ep)
    if (!fs.existsSync(p)) return false
    const text = fs.readFileSync(p, 'utf8')
    // 有水但没写结束标记，说明还在转
    return text.includes('#EXT-X-ENDLIST')
  } catch {
    return false
  }
}

function startJob(sid, ep) {
  const key = jobKey(sid, ep)
  const existing = jobs.get(key)
  if (existing && (existing.state === 'running' || existing.state === 'queued')) return existing
  if (existing && existing.state === 'done') return existing

  const dir = jobDir(sid, ep)
  fs.mkdirSync(dir, { recursive: true })

  const job = { state: 'queued', dir, proc: null, startedAt: Date.now(), error: null }
  jobs.set(key, job)
  queue.push({ key, sid, ep, job })
  pump()
  return job
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const item = queue.shift()
    run(item)
  }
}

function run({ key, sid, ep, job }) {
  running++
  job.state = 'running'

  const backend = String(config.hongguoBackend || 'http://127.0.0.1:8000').replace(/\/+$/, '')
  const srcUrl = backend + '/stream?series_id=' + encodeURIComponent(sid) + '&ep=' + ep
  const outM3u8 = path.join(job.dir, 'index.m3u8')

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-headers', 'x-api-key: ' + String(config.hongguoApiKey || '') + '\r\n',
    '-i', srcUrl,
    '-vf', 'scale=-2:1280',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
    '-f', 'hls',
    '-hls_time', '4',
    '-hls_list_size', '0',
    '-hls_segment_filename', path.join(job.dir, 'seg%04d.ts'),
    '-hls_flags', 'independent_segments',
    outM3u8,
  ]

  let stderr = ''
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  job.proc = proc

  proc.stderr.on('data', (d) => {
    stderr += d.toString()
    if (stderr.length > 4000) stderr = stderr.slice(-2000)
  })

  proc.on('error', (err) => {
    job.state = 'failed'
    job.error = err.message
    running--
    pump()
  })

  proc.on('close', (code) => {
    running--
    if (code === 0 && fs.existsSync(outM3u8)) {
      job.state = 'done'
    } else {
      job.state = 'failed'
      job.error = 'ffmpeg 退出码 ' + code + '：' + stderr.slice(-300)
      console.warn('[hg2-hls] 转码失败 ' + key + ' → ' + job.error)
    }
    pump()
  })
}

// 等 m3u8 出现（首片生成即可开播）
async function waitForPlaylist(sid, ep, timeoutMs = 45000) {
  const p = m3u8Path(sid, ep)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(p)) {
      const text = fs.readFileSync(p, 'utf8')
      if (text.includes('#EXTINF')) return text
    }
    const job = jobs.get(jobKey(sid, ep))
    if (job && job.state === 'failed') throw new RelayError('TRANSCODE_FAILED', '转码失败：' + (job.error || '未知'), 502)
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new RelayError('TRANSCODE_TIMEOUT', '转码超时，请稍后重试', 504)
}

export async function getPlaylist(sid, ep) {
  if (!/^\d+$/.test(String(sid))) throw new RelayError('INVALID_ARGUMENT', 'series_id 不合法', 400)
  const n = Math.max(1, parseInt(ep, 10) || 1)

  if (!isReady(sid, n)) startJob(sid, n)
  const text = await waitForPlaylist(sid, n)
  return text
}

export function getSegment(sid, ep, name) {
  if (!/^seg\d+\.ts$/.test(name)) return null
  const p = path.join(jobDir(sid, ep), name)
  try {
    const stat = fs.statSync(p)
    return { path: p, size: stat.size }
  } catch {
    return null
  }
}

export function status() {
  const rows = []
  for (const [key, job] of jobs) {
    rows.push({ key, state: job.state, error: job.error, ageSec: Math.round((Date.now() - job.startedAt) / 1000) })
  }
  return { running, queued: queue.length, jobs: rows.slice(-20), cacheRoot: CACHE_ROOT }
}

// 清理过期缓存
export function cleanup(maxAgeDays = KEEP_DAYS) {
  const cutoff = Date.now() - maxAgeDays * 86400000
  let removed = 0
  try {
    for (const sid of fs.readdirSync(CACHE_ROOT)) {
      const sidDir = path.join(CACHE_ROOT, sid)
      let stat
      try {
        stat = fs.statSync(sidDir)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      for (const ep of fs.readdirSync(sidDir)) {
        const dir = path.join(sidDir, ep)
        try {
          if (fs.statSync(dir).mtimeMs < cutoff) {
            fs.rmSync(dir, { recursive: true, force: true })
            removed++
          }
        } catch {
          /* 忽略 */
        }
      }
      try {
        if (fs.readdirSync(sidDir).length === 0) fs.rmdirSync(sidDir)
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 忽略 */
  }
  return removed
}

export function diskUsage() {
  let bytes = 0
  let files = 0
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else {
        try {
          bytes += fs.statSync(p).size
          files++
        } catch {
          /* 忽略 */
        }
      }
    }
  }
  walk(CACHE_ROOT)
  return { bytes, files, mb: Math.round(bytes / 1024 / 1024) }
}
