const isAppId = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) &&
  value !== '00000000-0000-0000-0000-000000000000';

/** Public discovery only. API credentials remain in Cloudgate's encrypted store. */
export function createAppProxyResolver({ baseUrl, environment, appProxy, fetchImpl, timeoutMs, ErrorType }) {
  const explicit = /\/api\/app-proxy\//.test(new URL(baseUrl).pathname);
  const cache = new Map();
  return async () => {
    if (!appProxy || explicit) return { baseUrl, environment, proxy: explicit };
    const scope = await appProxy.resolveIdentity?.() ?? appProxy;
    const webAppId = scope.webAppId;
    const env = String(scope.environment ?? environment).toLowerCase();
    if (!isAppId(webAppId) || !['sbx', 'sandbox', 'prod', 'production'].includes(env) || !appProxy.tenancyName)
      throw new ErrorType('App proxy discovery requires a tenant, web-app GUID and sandbox or production environment.');
    const segment = /^prod/.test(env) ? 'prod' : 'sbx';
    const key = `${webAppId}:${segment}`;
    let entry = cache.get(key);
    if (!entry || entry.expires <= Date.now()) {
      entry = { expires: Infinity };
      entry.promise = (async () => {
        const apiUrl = appProxy.apiUrl || new URL(baseUrl).origin;
        const url = new URL(`/api/idp/${encodeURIComponent(appProxy.tenancyName)}/website`, apiUrl);
        url.search = new URLSearchParams({ webAppId, environment: segment }).toString();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetchImpl(url.href, {
            method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit',
            redirect: 'error', cache: 'no-store', signal: controller.signal,
          });
          if (!response.ok) throw new ErrorType('Could not load Cloudgate app proxy settings.', { status: response.status });
          const raw = await response.json();
          const settings = raw?.result ?? raw;
          if (raw?.success === false || !settings || typeof settings !== 'object' || Array.isArray(settings) ||
              (settings.gatewayProxy !== undefined && typeof settings.gatewayProxy?.enabled !== 'boolean'))
            throw new ErrorType('Cloudgate returned invalid app proxy settings.');
          const proxy = settings.gatewayProxy?.enabled === true;
          entry.expires = Date.now() + 30_000;
          return {
            baseUrl: proxy ? new URL(`/api/app-proxy/${encodeURIComponent(appProxy.tenancyName)}/${webAppId}`, baseUrl).href : baseUrl,
            environment: segment, proxy,
          };
        } finally { clearTimeout(timer); }
      })().catch(error => {
        if (cache.get(key) === entry) cache.delete(key);
        if (error instanceof ErrorType) throw error;
        throw new ErrorType('Could not load Cloudgate app proxy settings. Check your connection and try again.');
      });
      cache.set(key, entry);
    }
    return entry.promise;
  };
}
