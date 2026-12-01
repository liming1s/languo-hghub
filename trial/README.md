# 蓝果短剧 · 1 天体验版（远端签名）

给客户试用的成品包：插件自己抓站点，但**授权走远端签名文件**，到期后任何内容接口都会拒绝，并提示联系客服。

```
languo.trial.source.js   试用插件（已内置 key LG-TRIAL-0001、secret、客服微信）
license.json             1 天授权（远端签名，到期 2026-12-02 14:40）
manifest.json            订阅列表，指向本目录插件
```

## 三步发出去

**1. 把 `license.json` 放到公网能访问的地方**，三种都行：

| 方式 | 操作 | 插件里 `url` 写成 |
| --- | --- | --- |
| 你的 relay（推荐） | 把 `license.json` 复制到 `languo-relay/data/licenses-published/LG-TRIAL-0001.json` | `https://你的域名/license/LG-TRIAL-0001.json` |
| GitHub | 传到仓库，用 raw 链接 | `https://raw.githubusercontent.com/.../license.json` |
| 任意静态托管 | 上传到对象存储/OSS/COS | 对应的 HTTPS 地址 |

**2. 改插件里的这一行**（文件顶部，约第 89 行）：

```js
url: 'https://relay.example.com/license/LG-TRIAL-0001.json', // ← 改成你的授权文件地址
```

**3. 导入 HGhub**：插件中心填 `trial/manifest.json` 的完整路径；或直接把 `languo.trial.source.js` 改好后发给客户，让他用「粘贴代码导入」。

## 到期后客户看到什么

```
LICENSE_EXPIRED 授权已到期（2026-12-02 14:40），续期请联系 客服微信 FPv0521
```

首页、分类、搜索、详情、播放全部是这个提示；分类目录不拦（插件不会从列表里消失）。

授权文件取不到、签名被改、key 不匹配时也都带客服微信：

| 情况 | 提示 |
| --- | --- |
| 到期 | `授权已到期（…），续期请联系 客服微信 FPv0521` |
| 文件 404 / 网络不通 | `授权服务暂时不可用（HTTP 404），稍后重试；急用请联系 客服微信 FPv0521` |
| 到期日被改但没重签 | `授权文件与本插件不匹配（key 或签名错误），请联系 客服微信 FPv0521 重新获取` |

## 续期 / 重发

```bash
# 续 1 天
node tools/make-license.mjs --key LG-TRIAL-0001 --plan "1天体验" --days 1 \
  --secret "lg-trial-fpv0521-2f9c41d7" --out trial/license.json

# 换成 7 天试用
node tools/make-license.mjs --key LG-TRIAL-0001 --plan "7天试用" --days 7 \
  --secret "lg-trial-fpv0521-2f9c41d7" --out trial/license.json

# 给另一个客户单独一个 key（记得同时改插件里的 key 那一行）
node tools/make-license.mjs --key LG-TRIAL-0002 --plan "1天体验" --days 1 \
  --secret "lg-trial-fpv0521-2f9c41d7" --out trial/license-LG-TRIAL-0002.json
```

重新生成后**覆盖同一个 URL 上的文件**即可，插件每 10 分钟（`cacheSec`）重新拉一次，客户重开就能继续看。

## 签名怎么算

```
sig = HMAC-SHA256(secret, "key|expiresAt|plan|serverNow")
secret = lg-trial-fpv0521-2f9c41d7      ← 插件里也有，见下方说明
```

`serverNow` 是发证时刻的服务器时间，插件用它校正客户本机时钟——把系统时间调回过去也会被判到期。

## 必须知道的强度边界

这是**单文件 JS 插件**，`secret` 就写在插件里。所以：

- 能挡住：改授权文件里的到期日（签名对不上）、换别人的授权文件（key 对不上）、把本机时间调回去（`serverNow` 校正）、到期后继续用
- 挡不住：会用文本编辑器的人把 `secret` 抠出来自己签一份、或者把 `await guard(ctx)` 那几行删掉

1 天试用的场景够用（到期即废、转手也没几天）。**正式卖卡请用中转版**（`plugins/languo.source.js` + `languo-relay`），那里数据必须经服务器，删代码也变不出内容。

## 实测（本地 relay + 真实站点，0 失败）

| 场景 | 结果 |
| --- | --- |
| 授权有效 24h | home 三区、detail 8 集、play ep2 全部正常 |
| 授权过期 | home / detail / play / search 全部 `LICENSE_EXPIRED`，消息含 `客服微信 FPv0521` |
| 把到期日改大、未重签 | `LICENSE_INVALID`，消息含客服微信 |
| 授权文件 404 | `LICENSE_UNAVAILABLE`，消息含客服微信 |
| 授权文件是别人的 key | `LICENSE_INVALID` |
