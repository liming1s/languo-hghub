// 红果 HLS 转码：HEVC → H.264
// 关键点：m3u8 一开始就是「完整」的（含总时长与 #EXT-X-ENDLIST），
// 播放器时间轴才正确；分片则边转边给，转得比播得快就不会卡。
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.mjs'
import { RelayError } from './upstream.mjs'

const CACHE_ROOT = config.hg2HlsDir || '/opt/hg2-hls'
const MAX_CONCURRENT = Number(config.hg2HlsConcurrency || 2)
const KEEP_DAYS = Number(config.hg2HlsKeepDays || 3)
const SEG_SECONDS = 2
const TARGET_HEIGHT = Number(config.hg2HlsHeight || 854)
const FFMPEG_THREADS = Number(config.hg2HlsThreads || 2)

fs.mkdirSync(CACHE_ROOT, { recursive: true })

const jobs = new Map()
let running = 0
const queue = []

// 详情接口本来就带每集时长，先存下来，播放时就不必再 ffprobe 一遍（那是最大的等待来源）
const durationCache = new Map()

const jobKey = (sid, ep) => String(sid) + '_' + String(ep)

export function setDuration(sid, ep, seconds) {
  const n = Number(seconds)
  if (Number.isFinite(n) && n > 0) durationCache.set(jobKey(sid, ep), n)
}

function knownDuration(sid, ep) {
  return durationCache.get(jobKey(sid, ep)) || 0
}
const jobDir = (sid, ep) => path.join(CACHE_ROOT, String(sid), String(ep))

function backendUrl(sid, ep) {
  const base = String(config.hongguoBackend || 'http://127.0.0.1:8000').replace(/\/+$/, '')
  return base + '/stream?series_id=' + encodeURIComponent(sid) + '&ep=' + ep
}

function authHeader() {
  return 'x-api-key: ' + String(config.hongguoApiKey || '') + '\r\n'
}

// 读源时长（用于生成完整分片表）
function probeDuration(sid, ep) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-headers', authHeader(),
        '-show_entries', 'format=duration',
        '-of', 'default=nw=1:nk=1',
        backendUrl(sid, ep),
      ],
      { timeout: 40000 },
      (err, stdout) => {
        const d = Number(String(stdout || '').trim())
        resolve(Number.isFinite(d) && d > 0 ? d : 0)
      }
    )
  })
}

// 生成完整 m3u8（分片数按总时长算，带 ENDLIST）
function buildPlaylist(sid, ep, duration) {
  const total = Math.max(1, Math.ceil(duration / SEG_SECONDS))
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:' + SEG_SECONDS, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS']
  for (let i = 0; i < total; i++) {
    const start = i * SEG_SECONDS
    const dur = Math.min(SEG_SECONDS, duration - start)
    if (dur <= 0.05) break
    lines.push('#EXTINF:' + dur.toFixed(3) + ',')
    lines.push('seg' + String(i).padStart(4, '0') + '.ts')
  }
  lines.push('#EXT-X-ENDLIST')
  return lines.join('\n') + '\n'
}

function startJob(sid, ep) {
  const key = jobKey(sid, ep)
  const existing = jobs.get(key)
  if (existing) return existing

  const dir = jobDir(sid, ep)
  fs.mkdirSync(dir, { recursive: true })

  const job = { state: 'queued', dir, proc: null, startedAt: Date.now(), error: null, duration: 0, segments: 0 }
  jobs.set(key, job)
  queue.push({ key, sid, ep, job })
  pump()
  return job
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) run(queue.shift())
}

async function run({ key, sid, ep, job }) {
  running++
  job.state = 'probing'

  // 优先用详情里已知的时长，拿不到才去 ffprobe
  let duration = knownDuration(sid, ep)
  if (!duration) {
    job.state = 'probing'
    duration = await probeDuration(sid, ep)
  }
  job.duration = duration

  if (!duration) {
    job.state = 'failed'
    job.error = '拿不到源时长'
    running--
    pump()
    return
  }

  job.segments = Math.ceil(duration / SEG_SECONDS)
  fs.writeFileSync(path.join(job.dir, 'index.m3u8'), buildPlaylist(sid, ep, duration), 'utf8')
  job.state = 'running'

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-threads', String(FFMPEG_THREADS),
    '-headers', authHeader(),
    '-i', backendUrl(sid, ep),
    '-vf', 'scale=-2:' + TARGET_HEIGHT,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-threads', String(FFMPEG_THREADS), '-x264-params', 'slices=' + FFMPEG_THREADS,
    '-crf', String(config.hg2HlsCrf || 31), '-profile:v', 'main', '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*' + SEG_SECONDS + ')',
    '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'segment',
    '-segment_time', String(SEG_SECONDS),
    '-segment_format', 'mpegts',
    '-reset_timestamps', '1',
    path.join(job.dir, 'seg%04d.ts'),
  ]

  let stderr = ''
  // 降低优先级：转码再忙也别把 relay 的响应饿死
  const proc = spawn('nice', ['-n', '10', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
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
    if (job.state !== 'failed') {
      job.state = code === 0 ? 'done' : 'failed'
      if (code !== 0) job.error = 'ffmpeg 退出码 ' + code + '：' + stderr.slice(-200)
    }
    // 每转完一集顺手检查一下总量
    try {
      trimCache()
    } catch {
      /* 忽略 */
    }
    pump()
  })
}

function readPlaylist(sid, ep) {
  try {
    return fs.readFileSync(path.join(jobDir(sid, ep), 'index.m3u8'), 'utf8')
  } catch {
    return null
  }
}

// 等到分片表生成（含 ENDLIST），最多等这么久
async function waitPlaylist(sid, ep, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = readPlaylist(sid, ep)
    if (text && text.includes('#EXT-X-ENDLIST')) return text
    const job = jobs.get(jobKey(sid, ep))
    if (job && job.state === 'failed') throw new RelayError('TRANSCODE_FAILED', '转码失败：' + (job.error || '未知'), 502)
    await new Promise((r) => setTimeout(r, 300))
  }
  const text = readPlaylist(sid, ep)
  if (text) return text
  throw new RelayError('TRANSCODE_TIMEOUT', '转码启动超时，请重试', 504)
}

export async function getPlaylist(sid, ep) {
  if (!/^\d+$/.test(String(sid))) throw new RelayError('INVALID_ARGUMENT', 'series_id 不合法', 400)
  const n = Math.max(1, parseInt(ep, 10) || 1)

  const job = jobs.get(jobKey(sid, n))
  if (!job || job.state === 'failed') startJob(sid, n)
  return await waitPlaylist(sid, n)
}

// 分片：没转好就等一会儿（转得比播得快，正常不会等太久）
export async function getSegment(sid, ep, name) {
  if (!/^seg\d+\.ts$/.test(name)) return null
  const p = path.join(jobDir(sid, ep), name)
  for (let i = 0; i < 60; i++) {
    try {
      const stat = fs.statSync(p)
      if (stat.size > 0) return { path: p, size: stat.size }
    } catch {
      /* 继续等 */
    }
    const job = jobs.get(jobKey(sid, ep))
    if (job && job.state === 'failed') return null
    if (job && job.state === 'queued') startJob(sid, ep)
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
}

// ---- 整集转成单个 MP4（H.264 + faststart），适合「宁可等一下，也要播得顺」----
const mp4Jobs = new Map()

export function prewarm(sid, ep) {
  const n = Math.max(1, parseInt(ep, 10) || 1)
  // 预热整集 MP4（播放最顺的那条），HLS 让播放时按需触发
  try {
    const out = mp4Path(sid, n)
    if (!fs.existsSync(out)) {
      fs.mkdirSync(jobDir(sid, n), { recursive: true })
      const key = 'mp4_' + jobKey(sid, n)
      if (!mp4Jobs.has(key)) {
        mp4Jobs.set(
          key,
          transcodeMp4(sid, n, out).finally(() => {
            setTimeout(() => mp4Jobs.delete(key), 5000)
          })
        )
        mp4Jobs.get(key).catch(() => {})
      }
    }
  } catch {
    /* 预热失败无所谓 */
  }
}

// ---- 整集转成单个 MP4（H.264 + faststart），适合「宁可等一下，也要播得顺」----
function mp4Path(sid, ep) {
  return path.join(jobDir(sid, ep), 'play.mp4')
}

async function transcodeMp4(sid, ep, out) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-headers', authHeader(),
      '-i', backendUrl(sid, ep),
      '-vf', 'scale=-2:' + TARGET_HEIGHT,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', String(config.hg2HlsCrf || 31),
      '-profile:v', 'main', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
      '-movflags', '+faststart',
      out,
    ]
    const proc = spawn('nice', ['-n', '5', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    proc.stderr.on('data', (d) => {
      err += d.toString()
      if (err.length > 2000) err = err.slice(-1000)
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      try {
        if (code === 0 && fs.existsSync(out) && fs.statSync(out).size > 1024) resolve(out)
        else reject(new Error('转码失败: ' + err.slice(-150)))
      } catch (e) {
        reject(e)
      }
    })
  })
}

// 拿到可播放的整集 MP4 路径；没转好就等（最多 timeoutMs）
export async function ensureMp4(sid, ep, timeoutMs = 150000) {
  const n = Math.max(1, parseInt(ep, 10) || 1)
  const key = 'mp4_' + jobKey(sid, n)
  const out = mp4Path(sid, n)

  try {
    if (fs.existsSync(out) && fs.statSync(out).size > 1024) return out
  } catch {
    /* 忽略 */
  }

  fs.mkdirSync(jobDir(sid, n), { recursive: true })
  if (!mp4Jobs.has(key)) {
    mp4Jobs.set(
      key,
      transcodeMp4(sid, n, out).finally(() => {
        setTimeout(() => mp4Jobs.delete(key), 5000)
      })
    )
  }

  const task = mp4Jobs.get(key).catch((e) => {
    console.warn('[hg2-mp4] ' + key + ' 失败: ' + e.message)
    return null
  })
  const hit = await Promise.race([task, new Promise((r) => setTimeout(() => r(null), timeoutMs))])
  if (hit) return hit
  if (fs.existsSync(out) && fs.statSync(out).size > 1024) return out
  throw new RelayError('TRANSCODE_TIMEOUT', '转码还没完成，请稍后重试', 504)
}

export function mp4Ready(sid, ep) {
  try {
    const p = mp4Path(sid, ep)
    return fs.existsSync(p) && fs.statSync(p).size > 1024
  } catch {
    return false
  }
}

export function mp4File(sid, ep) {
  try {
    const p = mp4Path(sid, ep)
    const st = fs.statSync(p)
    if (st.size > 1024) return { path: p, size: st.size }
  } catch {
    /* 忽略 */
  }
  return null
}

// 点播放时同步等一下：拿到源时长、分片表写出来就返回，最多等 12 秒
export async function ensureStarted(sid, ep, timeoutMs = 12000) {
  const n = Math.max(1, parseInt(ep, 10) || 1)
  const key = jobKey(sid, n)
  let job = jobs.get(key)
  if (job && job.state === 'done') return true
  if (!job || job.state === 'failed') job = startJob(sid, n)

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(jobDir(sid, n), 'index.m3u8'))) return true
    const cur = jobs.get(key)
    if (cur && cur.state === 'failed') return false
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

export function status() {
  const rows = []
  for (const [key, job] of jobs) {
    rows.push({
      key,
      state: job.state,
      segs: job.segments,
      durSec: Math.round(job.duration),
      ageSec: Math.round((Date.now() - job.startedAt) / 1000),
      error: job.error,
    })
  }
  return { running, queued: queue.length, jobs: rows.slice(-30) }
}

export function cleanup(maxAgeDays = KEEP_DAYS) {
  const cutoff = Date.now() - maxAgeDays * 86400000
  let removed = 0
  try {
    for (const sid of fs.readdirSync(CACHE_ROOT)) {
      const sidDir = path.join(CACHE_ROOT, sid)
      let st
      try {
        st = fs.statSync(sidDir)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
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
  return { files, mb: Math.round(bytes / 1024 / 1024) }
}

// 缓存总量超限就按最久未访问的顺序删，避免把磁盘塞满
export function trimCache(maxMb = Number(config.hg2HlsCacheMb || 1200)) {
  const limit = maxMb * 1024 * 1024
  let entries = []
  try {
    for (const sid of fs.readdirSync(CACHE_ROOT)) {
      const sidDir = path.join(CACHE_ROOT, sid)
      let st
      try {
        st = fs.statSync(sidDir)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
      for (const ep of fs.readdirSync(sidDir)) {
        const dir = path.join(sidDir, ep)
        let size = 0
        let mtime = 0
        try {
          for (const f of fs.readdirSync(dir)) {
            const s = fs.statSync(path.join(dir, f))
            size += s.size
            if (s.mtimeMs > mtime) mtime = s.mtimeMs
          }
        } catch {
          continue
        }
        entries.push({ dir, size, mtime })
      }
    }
  } catch {
    return 0
  }

  let total = entries.reduce((a, b) => a + b.size, 0)
  if (total <= limit) return 0

  entries.sort((a, b) => a.mtime - b.mtime)
  let removed = 0
  for (const e of entries) {
    if (total <= limit) break
    try {
      fs.rmSync(e.dir, { recursive: true, force: true })
      total -= e.size
      removed++
    } catch {
      /* 忽略 */
    }
  }
  if (removed) console.log('[hg2-hls] 缓存超限，清理了 ' + removed + ' 集')
  return removed
}
