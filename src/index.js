// ============================================================
// @cloudgatedevs/cloudgate-client
//
// Tiny, dependency-free client for Cloudgate workflow-API
// gateways. Works in the browser and Node 18+ (needs global
// `fetch` and `crypto.subtle`, both standard).
//
// Every request is signed with three headers:
//   X-Api-Key                  -> your API key
//   X-Timestamp                -> Unix milliseconds
//   X-Authentication-Signature -> HMAC-SHA512 hex of
//                                 (timestamp + VERB + path + body)
// where `path` is the URL path INCLUDING the query string.
// ============================================================

/** Error thrown for non-2xx gateway responses. */
import { createAppProxyResolver } from './app-proxy.js';

export class CloudgateError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, body?: unknown, url?: string }} [info]
   */
  constructor(message, { status, body, url } = {}) {
    super(message);
    this.name = "CloudgateError";
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

async function hmacSha512Hex(secret, message) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new CloudgateError(
      "Web Crypto (crypto.subtle) is unavailable — Node 18+ or a modern browser is required"
    );
  }
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );
  const sig = await subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Cloudgate may return the workflow result as a JSON string (text/plain) or
// even double-encoded. Coerce to a real JS value.
function coerceValue(data) {
  let d = data;
  for (let i = 0; i < 4 && typeof d === "string"; i++) {
    const t = d.trim();
    if (!t) return null;
    try {
      d = JSON.parse(t);
    } catch {
      return d; // a plain (non-JSON) string, e.g. an error message
    }
  }
  return d;
}

// Some gateways wrap the payload: { result: ... } or { data: ... }.
function unwrapValue(d) {
  if (d && typeof d === "object" && !Array.isArray(d)) {
    if ("result" in d && Object.keys(d).length === 1) return d.result;
    if ("data" in d && Object.keys(d).length === 1) return d.data;
  }
  return d;
}

/**
 * Create a Cloudgate gateway client.
 *
 * The effective base is `{baseUrl}/{environment}`; request paths are
 * appended to that, so the route (e.g. "/api/contact") stays fully in
 * the caller's hands:
 *
 *   baseUrl: "https://acme.cloudgate.dev", environment: "prd"
 *   client.post("/api/contact", body)
 *   -> POST https://acme.cloudgate.dev/prd/api/contact
 *
 * `environment` is optional — omit it to treat `baseUrl` as the full base.
 *
 * @param {object} options
 * @param {string} options.baseUrl    Gateway origin,
 *                                    e.g. "https://acme.cloudgate.dev"
 *                                    or "http://acme.localhost:44301"
 * @param {string} [options.environment] Environment path segment appended to
 *                                    the origin, e.g. "prd" or "sbx".
 * @param {string} [options.basePath] Fixed path prefix appended after the
 *                                    environment — typically the controller /
 *                                    project path, e.g. "api". Set it once here
 *                                    so request paths are just the route
 *                                    ("/contact"). Can be multi-segment
 *                                    ("api/v2"). Independent of `environment`.
 * @param {string} [options.apiKey]   Gateway API key. Requests are sent
 *                                    unsigned when key/secret are omitted.
 * @param {string} [options.apiSecret] Gateway API secret.
 * @param {number} [options.timeoutMs=30000] Default per-request timeout.
 * @param {typeof fetch} [options.fetch]     Custom fetch (tests, polyfills).
 * @param {Record<string,string> | (() => Record<string,string>)} [options.headers]
 *        Extra headers on every request — pass a function to compute them per
 *        request (e.g. `() => auth.authHeader()` to attach the IdP bearer).
 * @param {object} [options.appProxy] Public discovery configuration: tenancyName, webAppId,
 *        optional apiUrl and async resolveIdentity returning { webAppId, environment }.
 * @param {object} [options.auth] Cloudgate auth helper for bearer attachment and one refresh retry.
 * @param {() => Promise<unknown>} [options.verifySession] Optional IdP check after failed refresh.
 */
export function createCloudgateClient({
  baseUrl,
  environment = "",
  basePath = "",
  apiKey = "",
  apiSecret = "",
  timeoutMs = 30000,
  fetch: fetchImpl,
  headers: defaultHeaders = {},
  appProxy,
  auth,
  verifySession,
} = {}) {
  const origin = String(baseUrl ?? "").trim().replace(/\/$/, "");
  if (!origin) throw new CloudgateError("baseUrl is required");
  const trim = (s) => String(s ?? "").trim().replace(/^\/+|\/+$/g, "");
  const envSegment = trim(environment);
  const basePathSegment = trim(basePath);
  // Effective base = origin [/environment] [/basePath]. Both segments are
  // optional and configured at construction; request paths append the route.
  let base = origin;
  if (envSegment) base += `/${envSegment}`;
  if (basePathSegment) base += `/${basePathSegment}`;
  const key = String(apiKey).trim();
  const secret = String(apiSecret).trim();
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (!doFetch) {
    throw new CloudgateError("global fetch is unavailable — Node 18+ required");
  }

  const signingEnabled = Boolean(key && secret);
  const resolveTarget = createAppProxyResolver({ baseUrl: origin, environment: envSegment, appProxy,
    fetchImpl: doFetch, timeoutMs, ErrorType: CloudgateError });

  /**
   * Perform a request against the gateway.
   *
   * @param {string} path route under the base URL, e.g. "/contact"
   * @param {object} [opts]
   * @param {string}  [opts.method="GET"]
   * @param {Record<string, string|number|boolean|null|undefined>} [opts.params]
   *                  Query parameters (null/undefined entries are dropped).
   * @param {unknown} [opts.body]   JSON-serialised unless already a string.
   * @param {Record<string,string>} [opts.headers]
   * @param {number}  [opts.timeoutMs]
   * @param {boolean} [opts.raw=false] Return the coerced payload without
   *                  unwrapping single-key { result } / { data } envelopes.
   * @returns {Promise<any>} the response payload
   * @throws  {CloudgateError} on non-2xx responses, timeouts and network errors
   */
  async function send(path, opts, target) {
    const {
      method = "GET",
      params,
      body,
      headers = {},
      timeoutMs: perCallTimeout,
      raw = false,
    } = opts;

    const targetBase = [target.baseUrl, target.environment, basePathSegment].filter(Boolean).join('/');
    const url = new URL(targetBase + (String(path).startsWith("/") ? path : `/${path}`));
    if (target.proxy && (url.origin !== new URL(targetBase).origin || !url.pathname.startsWith(new URL(targetBase).pathname + '/')))
      throw new CloudgateError('Use a workflow route within this app proxy.');
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
      }
    }

    const verb = String(method).toUpperCase();
    const bodyStr =
      verb !== "GET" && body != null
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : "";

    const baseHeaders =
      typeof defaultHeaders === "function" ? defaultHeaders() ?? {} : defaultHeaders;
    const reqHeaders = {
      ...(bodyStr ? { "Content-Type": "application/json" } : {}),
      ...baseHeaders,
      ...headers,
      ...auth?.authHeader?.(),
    };

    if (target.proxy) {
      for (const name of Object.keys(reqHeaders)) {
        if (/^(x-api-key|x-timestamp|x-authentication-signature)$/i.test(name)) delete reqHeaders[name];
      }
      if (!Object.entries(reqHeaders).some(([name, value]) => /^authorization$/i.test(name) && /^Bearer\s+\S+/i.test(value)))
        throw new CloudgateError('Sign in before calling the Cloudgate app proxy.', { status: 401 });
    }
    if (signingEnabled && !target.proxy) {
      // Sign exactly what we send: timestamp + VERB + path(incl. query) + body
      const timestamp = Date.now();
      const signedPath = url.pathname + url.search;
      const signature = await hmacSha512Hex(
        secret,
        `${timestamp}${verb}${signedPath}${bodyStr}`
      );
      reqHeaders["X-Api-Key"] = key;
      reqHeaders["X-Timestamp"] = String(timestamp);
      reqHeaders["X-Authentication-Signature"] = signature;
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      perCallTimeout ?? timeoutMs
    );

    let res;
    try {
      res = await doFetch(url.toString(), {
        method: verb,
        headers: reqHeaders,
        body: bodyStr || undefined,
        signal: controller.signal,
        ...(target.proxy ? { credentials: 'omit', redirect: 'error' } : {}),
      });
    } catch (err) {
      const aborted = err?.name === "AbortError";
      throw new CloudgateError(
        aborted ? `Request timed out after ${perCallTimeout ?? timeoutMs}ms` : `Network error: ${err?.message ?? err}`,
        { url: url.toString() }
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    const value = coerceValue(text);
    if (!res.ok) {
      throw new CloudgateError(`Cloudgate responded ${res.status}`, {
        status: res.status,
        body: value,
        url: url.toString(),
      });
    }
    return raw ? value : unwrapValue(value);
  }

  async function request(path, opts = {}) {
    const target = await resolveTarget();
    await auth?.ensureAccessToken?.();
    const sent = auth?.authHeader?.().Authorization;
    try { return await send(path, opts, target); }
    catch (error) {
      if (error?.status !== 401 || !sent || !auth) throw error;
      const rotated = auth.authHeader?.().Authorization;
      const refreshed = rotated && rotated !== sent ? true : await auth.refresh?.();
      const latest = auth.authHeader?.().Authorization;
      if (refreshed || (latest && latest !== sent)) return send(path, opts, target);
      if (!auth.isAuthenticated?.()) auth.logout?.({ redirectToLogin: false });
      else await verifySession?.();
      throw error;
    }
  }

  return {
    /** True when requests are HMAC-signed (key + secret provided). */
    signingEnabled: signingEnabled && !/\/api\/app-proxy\//.test(origin),
    /** The effective base URL requests are made against ({origin}[/env][/basePath]). */
    baseUrl: base,
    /** The environment segment in use ("" when none was given). */
    environment: envSegment,
    /** The base path segment in use ("" when none was given). */
    basePath: basePathSegment,
    request,
    /** GET {base}{path} */
    get: (path, opts = {}) => request(path, { ...opts, method: "GET" }),
    /** POST {base}{path} with a JSON body */
    post: (path, body, opts = {}) => request(path, { ...opts, method: "POST", body }),
    /** PUT {base}{path} with a JSON body */
    put: (path, body, opts = {}) => request(path, { ...opts, method: "PUT", body }),
    /** PATCH {base}{path} with a JSON body */
    patch: (path, body, opts = {}) => request(path, { ...opts, method: "PATCH", body }),
    /** DELETE {base}{path} */
    delete: (path, opts = {}) => request(path, { ...opts, method: "DELETE" }),
  };
}

export {
  createCloudgateAuth,
  decodeJwt,
  isTokenValid,
  IDP_ACCESS_TOKEN_KEY,
  IDP_REFRESH_TOKEN_KEY,
  IDP_ACCESS_TOKEN_EXPIRY_KEY,
} from "./auth.js";

export { createCloudgateWebSockets, parseWebSocketBase } from "./websockets.js";

export default createCloudgateClient;
