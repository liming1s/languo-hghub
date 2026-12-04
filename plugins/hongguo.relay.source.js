// 红果短剧 · 中转版（数据与解密都在自建服务器，带 key 校验）
// HPP 1.0 单文件插件

export const meta = {
  id: 'hongguo.relay.source',
  name: '红果短剧（中转）',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  mature: true,
  allowInsecureHttp: true,
  description:
    '红果短剧（红果免费短剧）中转版：热播/推荐/新剧榜、今日上新、分类浏览、搜索、剧集与解密播放（MP4 直出，支持拖动）；数据全部经自建中转，到期或停用立刻失效。',
  linkDomains: ['103.236.97.121', 'hongguoduanju.com'],
  timeouts: { read: 30, playback: 60 },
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
        timeoutMs: 30000,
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
        return [{ id: 'main', label: '红果短剧（中转）', url: 'https://hongguoduanju.com' }];
      },
    },

    home: {
      async getSections(params, ctx) {
        return await call('/hg2/home', ctx);
      },
      async listSection(params, ctx) {
        return await call('/hg2/section' + qs({ section: params && params.sectionId, page: params && params.cursor }), ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return await call('/hg2/categories', ctx);
      },
      async list(params, ctx) {
        return await call(
          '/hg2/list' + qs({ category: (params && (params.categoryId || params.filterId)) || 'short_play', page: params && params.cursor }),
          ctx
        );
      },
    },

    search: {
      async search(params, ctx) {
        const q = String((params && params.query) || '').trim();
        if (!q) return { items: [], next: null };
        return await call('/hg2/search' + qs({ q, page: params && params.cursor }), ctx);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少作品 ID');
        return await call('/hg2/detail' + qs({ id }), ctx);
      },

      async resolvePlayback(params, ctx) {
        const id = String((params && params.mediaId) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少作品 ID');
        return await call('/hg2/play' + qs({ id, ep: params && params.episodeId }), ctx);
      },
    },
  };
}
