# HGhub 短剧插件集（HPP 1.0）

## 一键订阅（直连 v2.0.0 · 免配置）

```
https://raw.githubusercontent.com/liming1s/languo-hghub/main/direct/manifest.json
```

- jsDelivr 镜像（raw 打不开时）：`https://cdn.jsdelivr.net/gh/liming1s/languo-hghub@main/direct/manifest.json`
- 插件 id：`languo.direct`，版本 `2.0.0`，文件：`direct/languo.direct.source.js`
- 能力：首页三分区 / 信息流 / 蓝果原创·男同短剧·男同GV 与全部标签（每个分类都支持「最近更新 / 最热」）/ 日·周·月榜 / 短剧与 GV 搜索（含联想、热词）/ 完整分集详情 / HLS+HEVC 播放（按宿主 codecs 偏好排序）/ 只读评论 / 粘贴链接识别
- 封面 `pic.*` 走站点 AES-128-CBC 图床协议，由宿主 `transform` 解密；`auth_key` 已剥除
- API 线路 `api1/api2/api3.languotv.com` 自动回退；接口不可用时详情/播放回退到 SSR 内嵌数据

> 对照 HPP 1.0 协议做了工程化重构：统一网络层（错误码映射、`ctx.deadline` 预算、CANCELLED/TIMEOUT 原样上抛）、自包含 JSON 游标、`locked` 标记不可播集、`type=short`、镜像回退与探测缓存。详见 `direct/languo.direct.source.js` 头部注释。

---

## 红果短剧 · 一键订阅（直连 v2.0.0）

```
https://raw.githubusercontent.com/liming1s/languo-hghub/main/hongguo/manifest.json
```

- jsDelivr 镜像（raw 打不开时）：`https://cdn.jsdelivr.net/gh/liming1s/languo-hghub@main/hongguo/manifest.json`
- 插件 id：`hongguo.direct`，版本 `2.0.0`，文件：`hongguo/hongguo.direct.source.js`
- 能力：首页（Banner + 4 个热播分区）/ 信息流 / 分类（真人剧、漫剧、AI剧 + 动态筛选）/ 4 个热播榜 / App 级搜索（游标分页，后台不可用时回退官方联想词）/ 完整分集详情 / 公开 360P 播放 / 只读评论 / 链接识别
- 官网游客只公开前 N 集（通常 5 集）的 MP4；后续集由平台权限锁定，详情仍返回完整集数和 `locked` 原因。不调用需要 CENC 解密能力的 App 取流
- 搜索后端：`http://103.236.97.121:23920/hg/search`（复用现有 relay，只读；不可用时自动回退官网 `/incent_resource/suggestion`）
- 解析：官网 SSR `_ROUTER_DATA` 括号配平；大于 2⁵³ 的数字 ID 先保护成字符串再 `JSON.parse`（官方 suggestion 的 `series_id` 是 number）

---

## 黄豆短剧 · 一键订阅（v2.0.0 · 会员账号全分集）

```
https://raw.githubusercontent.com/liming1s/languo-hghub/main/huangdou/manifest.json
```

- jsDelivr 镜像（raw 打不开时）：`https://cdn.jsdelivr.net/gh/liming1s/languo-hghub@main/huangdou/manifest.json`
- 插件 id：`hghub.huangdou`，版本 `2.0.0`，文件：`huangdou/huangdou.js`
- 能力：首页推荐 / 最新 / 限时免费 / 热播榜、信息流、全部榜单、分类与专题、分类标签筛选、搜索、详情、多线路 HLS 播放
- 账号：在插件账号区选择「账号密码登录」或「Token 登录（高级）」；登录后自动按官方要求拼成 `token_userId`。**会员账号可播放全部会员分集**；普通账号保留免费集与限时免费集
- 同步官方 `/v2/drama/limitedFree`：当前限时免费的全部分集可直接全量观看
- 线路：`c4d5heq9z4.cc` / `kkdrep8cb2.cc` 同后端，登录态可跨线路使用
- 官方对非会员的会员分集只在 `/drama/play` 返回 10 秒试看；插件识别为 `CONTENT_LOCKED` 并保留真实 `locked` 状态，不把试看当正片。完整会员集需要黄豆会员权限
- v1 的单一 token 设置已由 HPP `auth` 账号登录替代（原始 token 需要与 user_id 组合才有效）

---

给 HGhub 用的单文件数据源（旧版说明）。这一版有**两个文件**，按需选一个：

| 文件 | 版本 | 说明 |
| --- | --- | --- |
| `plugins/languo.source.js` | **1.0.3 中转版（推荐）** | 所有数据走你自己的中转服务器，插件只带授权 `key`；停用/到期在服务端生效，改插件也拿不到内容 |
| `plugins/languo.direct.source.js` | 1.0.2 直连版（备用） | 插件自己抓站点，适合自用/离线；授权只能做成本地常量，容易被改 |

配套服务端在 [`../languo-relay/`](../languo-relay/README.md)：中转 API + 授权后台（新建/续期/停用/看用量）。

## 按天数发卡（远端签名，最快）

天数**不写在插件里**，写在签名的授权文件里；插件只认 key。所以"发 100 天"就是"发一个 100 天的 license"。

```bash
# 100 天
node tools/make-customer.mjs --key LG-100D-0001 --days 100 --plan "100天" --name "客户A" \
  --license-base https://你的域名/license

# 30 天
node tools/make-customer.mjs --key LG-30D-0002 --days 30 --plan "1个月" --name "客户B" \
  --license-base https://你的域名/license
```

产出 `customers/<key>/`：

| 文件 | 用途 |
| --- | --- |
| `languo.source.js` | 已改好 `id` / 显示名 / `key` / 授权地址的插件 |
| `<key>.json` | 对应天数的签名授权 |
| `manifest.json` | 订阅列表（同目录 url） |
| `README.txt` | 发给客户的一句话说明 |

把 `<key>.json` 放到 `--license-base` 指向的地址（relay 的 `/license/` 路由，或任意 HTTPS 静态托管），插件导入或发给客户即可。

`customers/` 已加入 `.gitignore`：客户的 key 不进公开仓库。

> 正式售卖建议用 relay：远端签名的 `secret` 在插件里，客户能逆向；relay 版可以随时停用、限设备、看用量。

## 用中转版（正经发卡就走这条）

1. 先把 [`languo-relay`](../languo-relay/README.md) 部署起来，拿到后台地址与一个 `LG-XXXX-XXXX`
2. 打开 `plugins/languo.source.js`，只改顶部两行：

   ```js
   const RELAY = 'https://relay.example.com/v1';   // 你的服务器，/v1 不能省
   const LICENSE_KEY = 'LG-XXXX-XXXX';             // 后台签发的 key
   ```

3. 插件中心导入本目录的 `manifest/manifest.json`（版本 1.0.3）
4. 每个客户发一份改好 `LICENSE_KEY` 的插件包；到期或欠费就在后台停用/不续期，他下一次请求直接 403

插件侧没有任何解析逻辑、也没有站点域名，只有服务器地址 + key。数据出不来时先看后台日志，再看插件报的错误码（`LICENSE_EXPIRED` / `LICENSE_DISABLED` / `RATE_LIMITED` / `RELAY_UNREACHABLE`）。

## 导入方式

**方式一：本地 manifest 路径**

```
<本目录>\manifest\manifest.json
```

插件中心 →「从网址导入插件或订阅列表」→ 填上面的完整路径 → 「读取列表或插件」→ 安装。

**方式二：扁平布局**（宿主不吃 `../` 相对路径时）

```
<本目录>\flat\manifest.json
```

**方式三**：把 `manifest/` 与 `plugins/` 原样上传到任意 HTTPS 静态托管，填 manifest 的 URL。

## 1.0.3 变了什么

- 插件从「自己抓 + 自己解析」改成「只调中转」：从 33 KB 降到 5.8 KB，不再包含站点域名、解析选择器、图床密钥
- 授权从「插件里的常量」搬到「服务器判定」：`LICENSE_EXPIRED` / `LICENSE_DISABLED` / `LICENSE_INVALID` / `RATE_LIMITED` 都由服务器返回，插件原样抛出
- 保留 `/v1/detail` 的完整分集与封面 `transform`，所以封面、8 集、分集播放这些行为跟 1.0.2 一致

## 1.0.1 修过的三个坑（现在的行为）

| 现象 | 原因 | 现在 |
| --- | --- | --- |
| 封面全空 | 图床 `pic.qnlycc.cn` 返回的是 AES-CBC 密文，不是图片 | 服务器返回 `{url, transform:{type:'aes-cbc',key,iv,padding:'none'}}`，宿主解密 |
| 所有剧只有 2 集 | 详情页内联 JSON 只带当前集 ±1 集 | 走 `api/videos/{id}` 的完整 `episodes[]`（8 集就是 8 集） |
| 第 3 集播不了 | 内联 JSON 里没有第 3 集地址 | 逐集 `api/videos/{id}/play?ep=n` |

## 站点接口（中转服务器在用）

| 用途 | 接口 |
| --- | --- |
| 详情 + 全集 | `GET https://api1.languotv.com/api/videos/{id}` |
| 分集播放 | `GET https://api1.languotv.com/api/videos/{id}/play?ep={n}` |
| 全部作品 | `GET /api/videos?page=&size=` |
| 搜索 | `GET /api/search?q=&page=&size=` |
| 首页 / 分类 / 榜单 | 服务端渲染 HTML（`section.ll-section`、`article.ll-card`、`section.llb-board`） |

## 封面解密参数

```
AES-128-CBC，无填充，整文件即密文
key  f5d965df75336270   iv  97b60394abc2fbe1   （16 字节 ASCII，接口要 Base64）
```

中转服务器已把这两个值拼进 `transform` 下发，插件不需要知道。

## 备用直连版（`languo.direct.source.js`）

`meta.id` 是 `languo.direct.source`，可以和别的源共存。它把解析、图床密钥、`LICENSE` 常量都放在插件里，所以：

- 好处：不需要服务器，装上就能用
- 坏处：改一行 `expiresAt` 就能续命；改本机时间也能绕过（`local` 模式）
- 内置的 `remote` 签名模式能防篡改，但删掉 `guard()` 调用即可绕过

要对外发卡，用中转版。

## 目录

```
languo-hghub/
├─ manifest/manifest.json          # 订阅列表（指向中转版 1.0.3）
├─ plugins/languo.source.js        # 中转版（要改 RELAY + LICENSE_KEY）
├─ plugins/languo.direct.source.js # 直连版备用（无需服务器）
├─ trial/                          # 1 天体验版（远端签名 + 客服微信 FPv0521）
│  ├─ languo.trial.source.js       # 试用插件（改 url 指向授权文件）
│  ├─ license.json                 # 1 天授权（含签名）
│  ├─ manifest.json                # 试用包的订阅列表
│  └─ README.md                    # 放授权文件、续期、强度说明
├─ flat/                           # 扁平布局备选
├─ tools/make-license.mjs          # 发证脚本（直连版 / 试用版都用它）
└─ README.md
```
