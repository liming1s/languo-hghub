// 黄果短剧 · 中转版（数据经自建中转，带 key 校验）
// HPP 1.0 单文件插件；实际抓取与解析都在中转服务器上完成

export const meta = {
  id: 'huangguo.relay.source',
  name: '黄果短剧（中转）',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description: '黄果短剧中转版：首页分区、分类与榜单、搜索、详情、HLS 播放与图文；数据全部经自建中转，到期或停用立刻失效。',
  author: 'local',
  mature: true,
  allowInsecureHttp: true,
  // 线路只做标识（宿主对非 https 线路校验不过），真实请求都打 RELAY
  linkDomains: ['103.236.97.121', 'huangguoai.com', 'www.huangguoai.com'],
  defaultHeaders: {
    Referer: 'https://huangguoai.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 25, playback: 30 },
};

const RELAY = 'http://103.236.97.121:23920/v1';
const LICENSE_KEY = 'LG-D6GT-JNT6';
const SUPPORT = '客服微信 FPv0521';

const NO_LICENSE_HINT = '，请联系 ' + SUPPORT

// 中转侧可能返回的授权类错误码（新旧名都认，别让宿主只显示"插件出错"）
const AUTH_ERROR_CODES = [
  'LICENSE_EXPIRED', 'LICENSE_DISABLED', 'LICENSE_INVALID', 'LICENSE_DEVICE_LIMIT', 'LICENSE_RATE_LIMITED',
  'EXPIRED', 'DISABLED', 'INVALID_KEY', 'DEVICE_LIMIT', 'RATE_LIMITED', 'KEY_NOT_FOUND',
]

const AUTH_ERROR_LABELS = {
  EXPIRED: '授权已到期',
  LICENSE_EXPIRED: '授权已到期',
  DISABLED: '授权已被停用',
  LICENSE_DISABLED: '授权已被停用',
  INVALID_KEY: '授权无效',
  LICENSE_INVALID: '授权无效',
  KEY_NOT_FOUND: '授权不存在',
  DEVICE_LIMIT: '设备数已超限',
  LICENSE_DEVICE_LIMIT: '设备数已超限',
  RATE_LIMITED: '请求太频繁',
  LICENSE_RATE_LIMITED: '请求太频繁',
};

function qs(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function failure(ctx, hg, code, message) {
  if (code === 'CANCELLED') return new hg.PluginError(code, message);
  return new hg.PluginError(code, message);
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
      const message = String(body.message || '中转服务返回失败');
      if (AUTH_ERROR_CODES.indexOf(code) >= 0) {
        const label = AUTH_ERROR_LABELS[code] || '授权不可用';
        throw failure(ctx, hg, 'LICENSE_ERROR', label + '：' + message + NO_LICENSE_HINT);
      }
      throw new hg.PluginError(code, message);
    }
    return body.data;
  }

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '黄果短剧（中转）', url: 'https://huangguoai.com' }];
      },
    },

    home: {
      async getSections(params, ctx) {
        return await call('/hg/home', ctx);
      },
      async listSection(params, ctx) {
        return await call(
          '/hg/section' + qs({ section: params && params.sectionId, page: params && params.cursor, limit: params && params.limit }),
          ctx
        );
      },
    },

    feed: {
      async list(params, ctx) {
        return await call('/hg/feed' + qs({ page: params && params.cursor, limit: params && params.limit }), ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return await call('/hg/categories', ctx);
      },
      async getFilters(params, ctx) {
        return await call('/hg/filters' + qs({ category: params && params.categoryId }), ctx);
      },
      async list(params, ctx) {
        return await call(
          '/hg/list' +
            qs({
              category: (params && (params.categoryId || params.filterId)) || 'all',
              page: params && params.cursor,
              sort: params && params.sort,
              limit: params && params.limit,
            }),
          ctx
        );
      },
    },

    search: {
      async search(params, ctx) {
        const q = String((params && params.query) || '').trim();
        if (!q) return { items: [], next: null };
        return await call('/hg/search' + qs({ q, page: params && params.cursor, limit: params && params.limit }), ctx);
      },
      async trending(params, ctx) {
        try {
          return await call('/hg/trending', ctx);
        } catch (err) {
          if (err && err.code === 'CANCELLED') throw err;
          return [];
        }
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少作品 ID');
        return await call('/hg/detail' + qs({ id }), ctx);
      },

      async resolvePlayback(params, ctx) {
        const id = String((params && params.mediaId) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少作品 ID');
        const ep = String((params && params.episodeId) || '1');
        const codecs = Array.isArray(params && params.codecs) ? params.codecs.join(',') : '';
        return await call('/hg/play' + qs({ id, ep, codecs }), ctx);
      },

      matchUrl(params) {
        let u;
        try {
          u = new URL(String((params && params.url) || ''));
        } catch {
          return null;
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (host !== 'huangguoai.com') return null;
        const m = u.pathname.match(/\/video\/(\d+)/);
        if (!m) return null;
        const out = { mediaId: m[1] };
        const ep = u.searchParams.get('ep') || u.searchParams.get('episode') || '';
        if (/^\d+$/.test(ep)) out.episodeId = ep;
        return out;
      },
    },

    articles: {
      async list(params, ctx) {
        return await call('/hg/articles' + qs({ page: params && params.cursor, limit: params && params.limit }), ctx);
      },
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少图文 ID');
        return await call('/hg/article' + qs({ id }), ctx);
      },
    },
  };
}
