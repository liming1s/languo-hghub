export const meta = {
  id: 'languo.source',
  name: '蓝果短剧',
  version: '1.0.6',
  protocol: 1,
  kind: 'source',
  description: '蓝果短剧（languo.ai → languodrama.com）中转版：所有数据由自建中转 API 取回，插件只带授权 key 向服务器请求，服务器校验到期/停用后再回数据；改插件拿不到内容，必须过服务器。',
  author: 'local',
  mature: true,
  allowInsecureHttp: true,
  linkDomains: ['103.236.97.121', 'languodrama.com', 'www.languodrama.com', 'languo.ai', 'www.languo.ai'],
  defaultHeaders: {
    Referer: 'https://languodrama.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 30 },
};

// ── 部署后改这两行 ────────────────────────────────────────────────────────
// RELAY：你的中转服务地址（末尾的 /v1 必须保留）
// LICENSE_KEY：后台给每个客户生成的 key
const RELAY = 'http://103.236.97.121:23920/v1';
const LICENSE_KEY = 'LG-XXXX-XXXX';

const VIDEO_HREF_RE = /\/video\/(\d+)\//;

export default function (hg) {
  const pageOf = (cursor) => {
    const n = parseInt(cursor, 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  };
  const sizeOf = (limit) => {
    const n = parseInt(limit, 10);
    if (!Number.isFinite(n) || n <= 0) return 20;
    return Math.min(n, 50);
  };

  function qs(pairs) {
    const parts = [];
    for (const [k, v] of pairs) {
      if (v === undefined || v === null || v === '') continue;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  // 所有内容都经过中转：服务器不给，插件就拿不到
  async function call(path, ctx) {
    const url = RELAY + path;
    let res;
    try {
      res = await hg.http.fetch({
        url: url,
        headers: {
          Accept: 'application/json',
          'X-License-Key': LICENSE_KEY,
          'User-Agent': 'languo-hghub/1.0.3',
        },
        responseType: 'json',
        signal: ctx && ctx.signal,
        timeoutMs: 20000,
        retry: 1,
      });
    } catch (err) {
      throw new hg.PluginError('RELAY_UNREACHABLE', '中转服务器连不上：' + (err && err.message ? err.message : '网络错误'));
    }
    if (!res) throw new hg.PluginError('RELAY_UNREACHABLE', '中转服务器没有响应');

    const body = res.data;
    if (body && typeof body === 'object' && body.ok === false) {
      // 授权类错误统一成一句人话：宿主不认识中转的错误码，只会显示“插件出错”
      const code = String(body.code || 'RELAY_ERROR');
      const msg = String(body.message || '中转返回失败');
      const AUTH_CODES = [
        'LICENSE_EXPIRED', 'LICENSE_DISABLED', 'LICENSE_INVALID', 'LICENSE_DEVICE_LIMIT', 'LICENSE_RATE_LIMITED',
        'EXPIRED', 'DISABLED', 'INVALID_KEY', 'KEY_NOT_FOUND', 'DEVICE_LIMIT', 'RATE_LIMITED',
      ];
      if (AUTH_CODES.indexOf(code) >= 0) {
        throw new hg.PluginError('LICENSE_ERROR', '授权不可用：' + msg + '（' + SUPPORT + '）');
      }
      throw new hg.PluginError(code, msg);
    }
    if (!res.ok) {
      throw new hg.PluginError('RELAY_HTTP_' + res.status, '中转返回 HTTP ' + res.status);
    }
    if (!body || typeof body !== 'object') {
      throw new hg.PluginError('RELAY_BAD_RESPONSE', '中转返回的不是 JSON');
    }
    return body.data;
  }

  return {
    endpoints: {
      list() {
        // 线路只做标识（宿主对非 https 线路校验不过），真实请求都打 RELAY
        return [{ id: 'main', label: '蓝果短剧（中转）', url: 'https://languodrama.com' }];
      },
    },

    home: {
      getSections(params, ctx) {
        return call('/home', ctx);
      },
      listSection(params, ctx) {
        return call('/section' + qs([
          ['section', params && params.sectionId],
          ['page', pageOf(params && params.cursor)],
          ['limit', sizeOf(params && params.limit)],
        ]), ctx);
      },
    },

    feed: {
      list(params, ctx) {
        return call('/feed' + qs([
          ['page', pageOf(params && params.cursor)],
          ['limit', sizeOf(params && params.limit)],
        ]), ctx);
      },
    },

    catalog: {
      getCategories(params, ctx) {
        return call('/categories', ctx);
      },
      getFilters(params, ctx) {
        return call('/filters' + qs([['category', params && params.categoryId]]), ctx);
      },
      list(params, ctx) {
        return call('/list' + qs([
          ['category', params && params.categoryId],
          ['page', pageOf(params && params.cursor)],
          ['sort', params && params.sort],
          ['limit', sizeOf(params && params.limit)],
        ]), ctx);
      },
    },

    search: {
      search(params, ctx) {
        return call('/search' + qs([
          ['q', params && params.query],
          ['page', pageOf(params && params.cursor)],
          ['limit', sizeOf(params && params.limit)],
        ]), ctx);
      },
      trending(params, ctx) {
        return call('/trending', ctx);
      },
    },

    media: {
      getDetail(params, ctx) {
        return call('/detail' + qs([['id', params && params.id]]), ctx);
      },
      resolvePlayback(params, ctx) {
        return call('/play' + qs([
          ['id', params && params.mediaId],
          ['ep', params && params.episodeId],
          ['codecs', Array.isArray(params && params.codecs) ? params.codecs.join(',') : ''],
        ]), ctx);
      },
      matchUrl(params) {
        let u;
        try {
          u = new URL(String((params && params.url) || ''));
        } catch (err) {
          return null;
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (host !== 'languodrama.com' && host !== 'languo.ai') return null;
        const m = u.pathname.match(VIDEO_HREF_RE);
        if (!m) return null;
        const out = { mediaId: m[1] };
        const epPath = u.pathname.match(/\/ep-(\d+)\/?$/);
        const epQuery = u.searchParams.get('ep') || u.searchParams.get('episode') || '';
        const ep = epPath ? epPath[1] : epQuery;
        if (/^\d+$/.test(ep)) out.episodeId = ep;
        return out;
      },
    },
  };
}
