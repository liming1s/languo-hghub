# languo-relay · 蓝果短剧中转 API + 授权后台

给 HGhub 插件用的自建中转：**插件不再碰站点，只带 `key` 请求这台服务器**；服务器校验到期/停用/限流后，自己抓站点、解析、回数据。

```
HGhub + 插件(1.0.3)  ──X-License-Key──▶  languo-relay  ──▶  languodrama.com / api1.languotv.com
                         (只认 key)        校验→抓取→整形→缓存        (插件永远看不到上游)
```

所以：客户改插件源码拿不到内容，因为他手里没有服务器；你停用一个 key，他下一次请求就断。

## 快速开始（本地）

```bash
cd languo-relay
npm install

# 最低要求：设一个后台密码
ADMIN_PASSWORD='change-me-please-123' node src/server.mjs
# 或者
cp .env.example .env          # 改里面的 ADMIN_PASSWORD
node --env-file=.env src/server.mjs        # Node 20.6+ 才支持 --env-file
```

打开 `http://127.0.0.1:8787/admin` → 输密码 → 「+ 新建授权」→ 拿到 `LG-XXXX-XXXX`。

接口自测：

```bash
curl -H "X-License-Key: LG-XXXX-XXXX" http://127.0.0.1:8787/v1/home
```

没有 key 会得到 `{"ok":false,"code":"LICENSE_MISSING"}`。

## 生产部署

### 1. 进程常驻（systemd）

```ini
# /etc/systemd/system/languo-relay.service
[Unit]
Description=languo relay
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/languo-relay
EnvironmentFile=/opt/languo-relay/.env
ExecStart=/usr/bin/node src/server.mjs
Restart=always
RestartSec=3
User=www-data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now languo-relay
sudo journalctl -u languo-relay -f
```

### 2. HTTPS 反代（Caddy，推荐）

```
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Nginx 等价：

```nginx
server {
    listen 443 ssl http2;
    server_name relay.example.com;
    client_max_body_size 128k;
    location / { proxy_pass http://127.0.0.1:8787; proxy_set_header X-Forwarded-For $remote_addr; }
}
```

插件里的 `RELAY` 要写成 `https://relay.example.com/v1`（**末尾 `/v1` 不能省**）。

### 3. 订阅链接（一个 URL 装好插件）

把两个文件放进 `data/published/`：

```
data/published/languo.json              ← 订阅列表（plugins[].url 指向下面那个 js，相对路径）
data/published/languo-zp5n.source.js    ← 插件本体（RELAY / LICENSE_KEY 已写好）
```

HGhub 插件中心 →「从网址导入插件或订阅列表」填：

```
https://你的域名/pub/languo.json
```

就能一次读到插件并安装。之后改了插件或换了 key，覆盖 `published/` 里的 js，客户端点「检查插件更新」即可拉到新版。

`/pub/` 是公开只读目录，只允许 `.json` / `.js` / `.txt`，不允许路径穿越；不要往里放 `licenses.json` 这类后台数据。

### 4. 后台别裸奔

后台只有一层密码。生产上至少加一层：

- Caddy：`@admin path /admin*` + `remote_ip 你的出口IP` 才放行；
- 或者把后台放到只监听 127.0.0.1 的第二个实例上；
- `ADMIN_PASSWORD` 用 16 位以上随机串，别复用别处密码。

### 5. 没有公网 IP：Cloudflare 隧道（已验证可用）

```powershell
# Windows：下载一次，之后开机跑这条
curl -L -o cloudflared.exe https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe
.\cloudflared.exe tunnel --url http://127.0.0.1:8787 --no-autoupdate
```

输出里会给出 `https://xxx-yyy-zzz.trycloudflare.com`，把它当成插件里的 `RELAY` 主机：

```js
const RELAY = 'https://xxx-yyy-zzz.trycloudflare.com/v1';
```

- 免费、无需账号、自带 HTTPS；**quick tunnel 域名每次重启都变**，进程关掉就失效
- 长期用「命名隧道」：`cloudflared tunnel login` → `create` → `route dns` → 用固定域名 `cloudflared tunnel run`
- 走 Cloudflare 时设备识别用的是 `CF-Connecting-IP`（边缘写入，客户端改不了）；直连或自有反代才需要 `TRUST_PROXY=1`

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 空 | **必填**，后台登录密码（少于 8 位会告警） |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据目录：`licenses.json`、`usage.json`、`requests.ndjson`、`meta.json` |
| `SESSION_SECRET` | 自动生成 | 后台 cookie 签名密钥，不填会写进 `data/meta.json` |
| `SESSION_HOURS` | `12` | 后台登录有效期 |
| `UPSTREAM_SITE` / `UPSTREAM_API` | 蓝果站点 | 上游换域名只改这两个 |
| `UPSTREAM_TIMEOUT_MS` | `15000` | 上游超时 |
| `CACHE_HOME_SEC` / `CACHE_LIST_SEC` / `CACHE_DETAIL_SEC` / `CACHE_PLAY_SEC` | 300 / 120 / 60 / 30 | 各级缓存，越大越省上游、越不实时 |
| `LICENSE_DEFAULT_DAYS` | `30` | 新建授权默认天数 |
| `LICENSE_QUOTA_PER_MIN` | `120` | 默认每分钟请求上限 |
| `LICENSE_MAX_KEYS` | `5000` | key 上限 |
| `TRUST_PROXY` | `0` | 置 `1` 才信任 `X-Forwarded-For`。放在自己可控的反代后面才开；Cloudflare 场景自动用 `CF-Connecting-IP`，无需开 |
| `ADMIN_ALLOW_IPS` | 空 | 后台 IP 白名单，逗号分隔；留空=不限制。`127.0.0.1` 永远放行。只影响 `/admin*`，`/v1` 与 `/pub` 不受影响。查自己的 IP：访问 `/whoami` |

## 接口

所有 `/v1/*` 都必须带 `X-License-Key`（或 `?key=`），返回统一为 `{"ok":true,"data":…}` / `{"ok":false,"code":"…","message":"…"}`。

| 接口 | 作用 |
| --- | --- |
| `GET /v1/home` | 首页三个分区 |
| `GET /v1/section?section=floor:featured_gv&page=1` | 分区翻页 |
| `GET /v1/feed?page=1` | 信息流 |
| `GET /v1/categories` | 分类目录（25 项，含排行榜子项） |
| `GET /v1/filters?category=drama` | 可用排序 |
| `GET /v1/list?category=drama&page=1&sort=hot` | 列表（分类/标签/榜单，`category` 取 `drama`、`drama:urban`、`gv`、`gv:xiongnanbear`、`rank:day`…） |
| `GET /v1/search?q=男&page=1` | 搜索 |
| `GET /v1/trending` | 热词 |
| `GET /v1/detail?id=990613` | 详情 + 完整分集 + 解密封面参数 |
| `GET /v1/play?id=990613&ep=5` | 该集播放地址（正片 + HEVC，带 `expiresAt`） |
| `GET /v1/license` | 当前 key 的套餐/到期/剩余天数 |
| `GET /whoami` | **公开**：返回请求方 IP 与是否在后台上白名单内，用于填 `ADMIN_ALLOW_IPS` |
| `GET /license/{文件名}.json` | **公开**（不需要 key）：把远端签名授权文件放进 `data/licenses-published/`，给「1 天体验版」这类直连插件用。走反代后可访问 `https://你的域名/license/LG-TRIAL-0001.json` |

错误码：`LICENSE_MISSING` `LICENSE_INVALID` `LICENSE_DISABLED` `LICENSE_EXPIRED` `DEVICE_LIMIT` `RATE_LIMITED` `NOT_FOUND` `CONTENT_LOCKED` `INVALID_ARGUMENT` `UPSTREAM_ERROR` `UPSTREAM_CHANGED`。

后台接口（cookie `lg_admin` 保护）：`POST /admin/api/login|logout`、`GET /admin/api/session|stats|licenses|logs|usage|export`、`POST /admin/api/licenses|bulk`、`PATCH|DELETE /admin/api/licenses/:key`。

## 设备数限制怎么算

给 key 设 `deviceLimit`（0 = 不限），超过就返回 403 `DEVICE_LIMIT`。

- **设备指纹用的是请求 IP**（`X-Forwarded-For` 优先，否则 socket 地址），24 小时滑动窗口内按不同 IP 去重。
- 同一个 IP 反复请求只算一台；换网络（或代理出口变了）会被当成新设备。
- 所以「同一 WiFi 下两台电脑」算 1 台，手机流量算第 2 台。想更严就得让插件上报持久化的设备 ID（宿主不一定给存储，本版没做）。
- 后台「设备」列显示 `当前 24h 设备数 / 上限`，达到上限时标黄。

## 后台怎么用

- **新建**：客户名 + 套餐 + 天数（1 个月 / 3 个月 / 1 年 / 7 天试用按钮）+ 每分钟配额 + 设备上限，生成 `LG-XXXX-XXXX` 直接发给客户。
- **续期**：行内 `+30天 / +90天 / +1年`，或进详情精确改到期时间。
- **停用**：立刻生效（下一次请求 403 `LICENSE_DISABLED`），可再启用。
- **删除**：客户立刻失效，无法恢复（除非重新建）。
- **详情**：近 7 天请求柱状图 + 最近请求日志（时间、接口、状态、耗时、IP）。
- **批量**：勾选多行（表头可全选）→ 条上出现 `+30天 / +90天 / +1年 / 停用 / 启用 / 设设备上限 / 删除`，一次最多 500 个。
- **导出**：右上「导出 CSV」下载全部授权（带 BOM，Excel 直接打开不乱码），字段含 key、客户、套餐、到期、剩余天数、设备上限/当前设备、配额、今日请求、最后请求 IP、备注。

## 插件侧怎么配

`plugins/languo.source.js`（1.0.3）顶部两行：

```js
const RELAY = 'https://relay.example.com/v1';
const LICENSE_KEY = 'LG-XXXX-XXXX';
```

改完重新导入 HGhub。每个客户一份 key，各发各的包（或者你把 key 做成设置项，见下）。

> 想让客户自己在 HGhub 里填 key？把 `LICENSE_KEY` 换成读取插件设置即可；目前版本是硬编码，发卡时按客户替换这一行最简单。

## 备份与迁移

```bash
tar czf relay-backup-$(date +%F).tgz data/
```

`data/licenses.json` 就是全部授权，搬到新机器改 `DATA_DIR` 即可。`requests.ndjson` 可以只留最近几天。

## 排错

| 现象 | 原因 |
| --- | --- |
| 插件报 `RELAY_UNREACHABLE` | 域名/端口不通，或 `RELAY` 少了 `/v1` |
| 401 `LICENSE_MISSING` | 插件里 `LICENSE_KEY` 空，或宿主没带 `X-License-Key` |
| 403 `LICENSE_INVALID` | key 打错、被删、或用了别的机器的 key |
| 403 `LICENSE_EXPIRED` | 到期了，后台点 `+30天` |
| 403 `DEVICE_LIMIT` | 这个 key 的 24h 内设备数到上限，调大上限或让客户换回原网络 |
| 429 `RATE_LIMITED` | 触发每分钟上限，调大该 key 的配额 |
| 502 `UPSTREAM_ERROR` | 站点挂了或被墙；看 `UPSTREAM_SITE` 是否还能访问 |
| 502 `UPSTREAM_CHANGED` | 站点改版，解析选择器要更新（`src/upstream.mjs`） |
| 后台打不开 | 没配 `ADMIN_PASSWORD`，或反代拦了 `/admin` |

## 已验证（本地端到端，0 失败）

- 无 key → 401 `LICENSE_MISSING`；错 key → 403 `LICENSE_INVALID`；未登录后台 → 401
- 新建授权、重复 key 被拒、到期 30 天计算正确
- `/v1/home`（三区）、`/v1/list`（短剧/GV 最热/日榜 18 条）、`/v1/categories`（25 项）、`/v1/search`（20 条）
- `/v1/detail?id=990613` → 8 集 + 封面 `transform`；`/v1/play?ep=5` → 正片 + HEVC；越界集 → 404 `该集不存在或已下架`
- 停用 → `LICENSE_DISABLED`；重新启用 → 恢复；到期 → `LICENSE_EXPIRED`；续期 → 恢复
- 配额 3/分钟：6 次请求里 3 次 429
- **设备限制**：`deviceLimit=1` 时第 1 个 IP 通过、同 IP 再请求通过、第 2 个 IP 被 403 `DEVICE_LIMIT`；后台设备列显示 `1 / 1`；改成 0 后第 2 个 IP 恢复
- **批量**：3 个 key 批量 +30 天（剩余 40 天）、批量停用/启用、批量设设备上限、未知动作全部失败、批量删除后请求 403
- **导出**：`text/csv`、BOM 正确（`EF BB BF`）、表头 14 列、行数 = 授权数 + 1
- 后台 stats / logs / 单 key 详情（含 7 天用量）
- 插件瘦客户端对接本地中转：home / detail(8 集) / play(ep3) / list 全通，错误码原样透传
- 后台页静态检查：内联脚本语法、47 个 `id` 与 47 个 `$()` 引用一一对应、弹窗 `data-close` 全有效、`/admin/api/bulk` 与 `/admin/api/export` 均被引用

## 目录

```
languo-relay/
├─ src/
│  ├─ server.mjs     # 路由：/v1/* + /admin/api/* + /admin 页面
│  ├─ upstream.mjs   # 上游抓取、解析、缓存
│  ├─ store.mjs      # 授权、用量、日志、后台会话
│  └─ config.mjs     # 环境变量
├─ public/admin.html # 后台单页（无外链、无框架）
├─ .env.example
└─ package.json
```
