// 591AV · 中转版（数据经自建中转，带 key 校验）
// HPP 1.0 单文件插件；HTML 解析与取流签名全部在中转服务器完成

export const meta = {
  id: 'av591.relay.source',
  name: '591AV（中转）',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  allowInsecureHttp: true,
  description:
    '591AV / PPP.Porn 中转版：首页五分区、33 个分类翻页、关键词搜索、详情与 HLS 播放（按地址时间戳声明有效期）；数据全部经自建中转，到期或停用立刻失效。',
  linkDomains: ['103.236.97.121', '591av.ws', 'www.591av.ws'],
  timeouts: { read: 25, playback: 30 },
};

const RELAY = 'http://103.236.97.121:23920/v1';
const LICENSE_KEY = 'LG-XXXX-XXXX';
const SUPPORT = '客服微信 FPv0521';

const AUTH_ERROR_CODES = [
  'LICENSE_EXPIRED', 'LICENSE_DISABLED', 'LICENSE_INVALID', 'LICENSE_DEVICE_LIMIT', 'LICENSE_RATE_LIMITED',
  'EXPIRED', 'DISABLED', 'INVALID_KEY', 'KEY_NOT_FOUND', 'DEVICE_LIMIT', 'RATE_LIMITED',
];

function qs(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

export default function (hg) {
  async function call(path, ctx) {
    let res;
    try {
      res = await hg.http.fetch({
        url: RELAY + path,
        headers: { Accept: 'application/json', 'X-License-Key': LICENSE_KEY },
        responseType: 'json',
        signal: ctx && ctx.signal,
        timeoutMs: 25000,
        retry: 1,
        cache: 0,
      });
    } catch (err) {
      throw new hg.PluginError('NETWORK', '连不上中转服务：' + (err && err.message ? err.message : '网络错误'));
    }

    const body = res && res.data;
    if (!body || typeof body !== 'object') {
      throw new hg.PluginError('BAD_RESPONSE', '中转服务返回异常（HTTP ' + (res ? res.status : 0) + '）');
    }
    if (body.ok === false) {
      const code = String(body.code || 'RELAY_ERROR');
      const msg = String(body.message || '中转返回失败');
      if (AUTH_ERROR_CODES.indexOf(code) >= 0) {
        throw new hg.PluginError('LICENSE_ERROR', '授权不可用：' + msg + '（' + SUPPORT + '）');
      }
      throw new hg.PluginError(code, msg);
    }
    return body.data;
  }

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '591AV（中转）', url: 'https://591av.ws' }];
      },
    },

    home: {
      async getSections(params, ctx) {
        return await call('/av591/home', ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return await call('/av591/categories', ctx);
      },
      async list(params, ctx) {
        return await call(
          '/av591/list' + qs({ category: (params && (params.categoryId || params.filterId)) || '1', page: params && params.cursor }),
          ctx
        );
      },
    },

    search: {
      async search(params, ctx) {
        const q = String((params && params.query) || '').trim();
        if (!q) return { items: [], next: null };
        return await call('/av591/search' + qs({ q, page: params && params.cursor }), ctx);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少影片 ID');
        return await call('/av591/detail' + qs({ id }), ctx);
      },

      async resolvePlayback(params, ctx) {
        const id = String((params && params.mediaId) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少影片 ID');
        return await call('/av591/play' + qs({ id }), ctx);
      },

      matchUrl(params) {
        const m = String((params && params.url) || '').match(/^https?:\/\/(?:www\.)?591av\.ws\/v\/([a-z0-9]+)\/?/i);
        if (!m) return null;
        return { mediaId: m[1] };
      },
    },
  };
}
