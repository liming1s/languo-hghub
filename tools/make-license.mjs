#!/usr/bin/env node
/**
 * 生成/续期蓝果短剧插件（languo.source）的授权文件。
 *
 * 用法：
 *   node make-license.mjs --key CUSTOMER-0001 --plan 1年 --days 365 --secret "你的密钥"
 *   node make-license.mjs --key CUSTOMER-0002 --plan 3个月 --days 90  --secret "你的密钥" --out license.json
 *   node make-license.mjs --key CUSTOMER-0001 --plan 1年 --until 2027-12-01 --secret "你的密钥"
 *
 * 输出：
 *   { "key": "...", "plan": "...", "expiresAt": 1800000000000, "serverNow": 1796090000000, "sig": "…" }
 *   sig = HMAC-SHA256(secret, `${key}|${expiresAt}|${plan}|${serverNow}`)
 *
 * 把这个 JSON 传到你的静态托管（GitHub raw / 自己的域名 / 对象存储），
 * 再把插件里 LICENSE.mode 改成 'remote'、url 指向它、key/secret 与这里保持一致。
 *
 * 续期：同一条命令换个 --days/--until 重新生成并覆盖线上文件即可，插件 10 分钟内自动生效。
 * 吊销：把该 key 的授权文件换成已过期的 expiresAt，或直接删掉文件（插件会报 LICENSE_UNAVAILABLE）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function arg(name, fallback) {
  const at = process.argv.indexOf('--' + name)
  if (at < 0) return fallback
  const v = process.argv[at + 1]
  return v === undefined ? fallback : v
}

const key = arg('key')
const secret = arg('secret')
const plan = arg('plan', '1年')
const days = arg('days')
const until = arg('until')
const out = arg('out', 'license.json')

if (!key || !secret) {
  console.error('必须给 --key 和 --secret\n例如：node make-license.mjs --key CUSTOMER-0001 --plan 1年 --days 365 --secret "CHANGE-ME-languo-2026"')
  process.exit(1)
}
if (!days && !until) {
  console.error('必须给 --days（多少天后到期）或 --until（YYYY-MM-DD）')
  process.exit(1)
}

const now = Date.now()
let expiresAt
if (until) {
  const parsed = Date.parse(until.length <= 10 ? until + 'T23:59:59+08:00' : until)
  if (!Number.isFinite(parsed)) {
    console.error('--until 解析失败：', until)
    process.exit(1)
  }
  expiresAt = parsed
} else {
  expiresAt = now + Math.round(Number(days) * 24 * 3600 * 1000)
}
if (!Number.isFinite(expiresAt) || expiresAt <= now) {
  console.error('到期时间必须在将来')
  process.exit(1)
}

const payload = `${key}|${expiresAt}|${plan}|${now}`
const sig = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(Buffer.from(payload, 'utf8')).digest('hex')

const doc = { key, plan, expiresAt, serverNow: now, sig }
const target = path.resolve(out)
fs.writeFileSync(target, JSON.stringify(doc, null, 2) + '\n', 'utf8')

console.log('已生成：', target)
console.log(JSON.stringify(doc, null, 2))
console.log('到期时间：', new Date(expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }))
console.log('签名 payload：', payload)
