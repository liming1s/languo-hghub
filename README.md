# 蓝果短剧 · HGhub 插件 + 授权中转

给 [HGhub](https://github.com/) 用的蓝果短剧（languo.ai → languodrama.com）数据源，外加一套自建的**中转 API + 授权后台**。

两种情况自己挑：

| 你要做的事 | 用哪个 |
| --- | --- |
| 自己看 / 测试 | `plugins/languo.direct.source.js`（直连，不需要服务器） |
| 发卡给客户、要能停用和到期 | `plugins/languo.source.js` + `relay/`（数据必须过你的服务器） |
| 发 1 天试用 | `trial/`（远端签名授权，到期提示联系客服） |

## 目录

```
plugins/
  languo.source.js         # 中转版（5.8 KB，只带服务器地址 + key）
  languo.direct.source.js  # 直连版（33 KB，自带解析与图床解密）
trial/
  languo.trial.source.js   # 1 天体验版（远端签名 + 客服微信）
  license.json             # 1 天授权（含 HMAC 签名）
  manifest.json
  README.md
manifest/
  manifest.json            # 订阅列表（导入插件中心用）
flat/
  manifest.json + 插件      # 扁平布局备选（宿主不吃 ../ 相对路径时）
relay/
  src/ public/             # 中转 API + 授权后台（Node 18+）
  README.md                # 部署、接口、后台用法
tools/
  make-license.mjs         # 发证脚本（直连版 / 试用版）
```

## 插件怎么导入

HGhub → 插件中心 → 「从网址导入插件或订阅列表」→ 填 `manifest/manifest.json` 的完整路径（本地）或 raw 链接（GitHub）。

## 中转服务怎么起

```bash
cd relay
npm install
ADMIN_PASSWORD='你的强密码' node src/server.mjs
# 后台 http://127.0.0.1:8787/admin
```

新建授权 → 拿到 `LG-XXXX-XXXX` → 填进 `plugins/languo.source.js` 的 `RELAY` 与 `LICENSE_KEY`。

详见 [relay/README.md](relay/README.md)。

## 站点接口（中转服务在用）

| 用途 | 接口 |
| --- | --- |
| 详情 + 全集 | `GET https://api1.languotv.com/api/videos/{id}` |
| 分集播放 | `GET https://api1.languotv.com/api/videos/{id}/play?ep={n}` |
| 全部作品 | `GET /api/videos?page=&size=` |
| 搜索 | `GET /api/search?q=&page=&size=` |
| 首页 / 分类 / 榜单 | 服务端渲染 HTML（`section.ll-section`、`article.ll-card`、`section.llb-board`） |

封面是 AES-128-CBC 加密的图床，插件通过宿主的 `transform` 字段交给播放器解密：

```
key f5d965df75336270   iv 97b60394abc2fbe1   （16 字节 ASCII，接口要 Base64，无填充）
```

## 说明

- 插件不存储任何视频，只做目录与播放地址的搬运；内容版权归站点所有。
- 站点含成人内容，插件 `meta.mature` 已置 `true`。
- 授权强度：直连版只能挡住普通用户；要真正可控请用中转版（数据必须过服务器）。
- 站点改版会导致解析失效，改 `relay/src/upstream.mjs` 里的选择器即可。

## License

MIT（不含站点内容与商标）。
