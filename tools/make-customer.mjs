#!/usr/bin/env node
/**
 * 一键生成「指定天数」的客户插件包（远端签名方式）
 *
 * 用法：
 *   node tools/make-customer.mjs --key LG-100D-0001 --days 100 --plan 100天 --name 客户A
 *   node tools/make-customer.mjs --key LG-30D-0002  --days 30  --plan 1个月 --name 客户B \
 *        --license-base https://你的域名/license
 *
 * 产出（默认在 customers/<key>/ 下）：
 *   languo.source.js   已改好 id / 名称 / key / 授权地址 的插件
 *   license.json       对应天数的签名授权
 *   manifest.json      订阅列表（同目录 url）
 *   README.txt         发给客户的一句话说明
 *
 * 注意：secret 会写进插件，客户拿到的插件里就有它。
 *       要「能停用 / 能限设备 / 能续期」的正式卡，请用 relay（详见 relay/README.md）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

function arg(name, fallback) {
  const at = process.argv.indexOf('--' + name)
  if (at < 0) return fallback
  const v = process.argv[at + 1]
  return v === undefined ? fallback : v
}

const key = arg('key')
const days = Number(arg('days'))
const plan = arg('plan', days + '天')
const name = arg('name', '')
const secret = arg('secret', 'lg-trial-fpv0521-2f9c41d7')
const licenseBase = arg('license-base', 'https://你的授权地址')
const outRoot = arg('out', 'customers')
const template = arg('template', 'trial/languo.trial.source.js')

if (!key || !/^[A-Za-z0-9_-]{4,64}$/.test(key)) {
  console.error('--key 必填，只能字母数字-_，4~64 位')
  process.exit(1)
}
if (!Number.isFinite(days) || days <= 0) {
  console.error('--days 必填，正整数（例如 100）')
  process.exit(1)
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tplFile = path.join(root, template)
if (!fs.existsSync(tplFile)) {
  console.error('模板不存在：' + tplFile)
  process.exit(1)
}

const slug = key.toLowerCase().replace(/[^a-z0-9]+/g, '-')
const licenseUrl = licenseBase.replace(/\/+$/, '') + '/' + key + '.json'

let src = fs.readFileSync(tplFile, 'utf8')
const swaps = [
  [/id: '[^']+',/, `id: 'languo.${slug}.source',`],
  [/name: '[^']*',/, `name: '蓝果短剧（${plan}）',`],
  [/plan: '[^']*',/, `plan: '${plan}',`],
  [/url: 'https?:\/\/[^']*',/, `url: '${licenseUrl}',`],
  [/key: '[^']*',/, `key: '${key}',`],
  [/secret: '[^']*',/, `secret: '${secret}',`],
]
for (const [re, to] of swaps) {
  if (!re.test(src)) {
    console.error('模板里找不到锚点：' + re)
    process.exit(1)
  }
  src = src.replace(re, to)
}

// 签名：与插件内 licenseSign 完全一致
const now = Date.now()
const expiresAt = now + days * 24 * 3600 * 1000
const payload = `${key}|${expiresAt}|${plan}|${now}`
const sig = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(Buffer.from(payload, 'utf8')).digest('hex')
const license = { key, plan, expiresAt, serverNow: now, sig }

const outDir = path.join(root, outRoot, key)
fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(path.join(outDir, 'languo.source.js'), src, 'utf8')
fs.writeFileSync(path.join(outDir, key + '.json'), JSON.stringify(license, null, 2) + '\n', 'utf8')
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
  name: `蓝果短剧 ${plan}${name ? ' · ' + name : ''}`,
  description: 'HPP 1.0 单文件数据源',
  plugins: [{
    id: `languo.${slug}.source`,
    name: `蓝果短剧（${plan}）`,
    version: '1.0.0',
    description: `蓝果短剧 ${plan}授权：远端签名校验，到期后提示联系客服（微信 FPv0521）`,
    url: 'languo.source.js',
  }],
}, null, 2) + '\n', 'utf8')
fs.writeFileSync(path.join(outDir, 'README.txt'), [
  `蓝果短剧 · ${plan}${name ? ' · ' + name : ''}`,
  '',
  `授权 key：${key}`,
  `到期时间：${new Date(expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
  '',
  '使用方法：HGhub → 插件中心 → 从网址导入，填 manifest.json 的完整路径；或直接把 languo.source.js 用「粘贴代码导入」。',
  '到期后任何内容都会提示联系客服（微信 FPv0521）续期。',
  '',
  '部署提醒：' + key + '.json 必须放在插件里 url 指向的地址，并且能被客户网络访问。',
].join('\n') + '\n', 'utf8')

console.log('已生成：' + outDir)
console.log('  key        ' + key)
console.log('  套餐       ' + plan)
console.log('  到期       ' + new Date(expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '（' + days + ' 天）')
console.log('  授权地址   ' + licenseUrl)
console.log('  插件 id    languo.' + slug + '.source')
console.log('')
console.log('下一步：把 ' + key + '.json 放到上面那个地址，再把 customers/' + key + '/ 里的插件导入或发给客户。')
