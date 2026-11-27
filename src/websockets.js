// ============================================================
// Cloudgate WebSockets — live workflow events.
//
// Cloudgate exposes WebSocket channels at
//   wss://{gateway-host}/ws/{environment}/{channel}
// using Basic credentials, an IdP user access token, or anonymous
// access, plus an optional server-side
// `filter` (substring match on the emitted JSON payload).
//
// One manager holds one authentication configuration and any number of
// channel connections. Each connection auto-reconnects with
// exponential backoff.
//
//   const sockets = createCloudgateWebSockets({
//     baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,      // origin, or origin/env
//     environment: import.meta.env.VITE_ENVIRONMENT,         // "sbx" | "prod" | ""
//     // Uses the app's configured Cloudgate IdP session by default.
//   });
//
//   const key = sockets.connect("table-session", {
//     filter: '"Id":31',
//     onMessage: (payload) => console.log(payload),
//   });
//   ...
//   sockets.disconnect(key);   // one channel
//   sockets.dispose();         // everything, permanently
// ============================================================

import { findWebSocketAuth } from './websocket-auth.js';

/** Base64-encode a UTF-8 string in both browsers and Node. */
function toBase64(text) {
  if (typeof globalThis.btoa === "function") {
    // Handle non-Latin1 characters safely.
    return globalThis.btoa(
      String.fromCharCode(...new TextEncoder().encode(text))
    );
  }
  // Node fallback.
  // eslint-disable-next-line no-undef
  return Buffer.from(text, "utf8").toString("base64");
}

/**
 * Resolves an HTTP(S) gateway base (optionally ending in an environment
 * segment such as `/sbx` or `/prod`) into a WebSocket origin + environment.
 *
 * @param {string} apiBase e.g. "https://acme.cloudgate.dev/sbx"
 * @returns {{ wsOrigin: string, env: string } | null}
 */
export function parseWebSocketBase(apiBase) {
  const trimmed = String(apiBase ?? "").trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    const protocol =
      u.protocol === "http:" || u.protocol === "ws:" ? "ws:" : "wss:";
    const wsOrigin = `${protocol}//${u.host}`;
    const segments = u.pathname.split("/").filter(Boolean);
    const last = (segments[segments.length - 1] ?? "").toLowerCase();
    const env = last === "sbx" || last === "prod" ? last : "";
    return { wsOrigin, env };
  } catch {
    return null;
  }
}

/**
 * Create a WebSocket manager for Cloudgate live channels.
 *
 * @param {object} options
 * @param {string | (() => string | null | undefined)} options.baseUrl
 *        Gateway base — the same value you give `createCloudgateClient`
 *        ("https://acme.cloudgate.dev"), optionally already carrying the
 *        environment segment ("https://acme.cloudgate.dev/sbx"). Pass a
 *        FUNCTION when the base is only known at runtime (e.g. it arrives
 *        via a QR code) — it is re-read on every (re)connect.
 * @param {string} [options.environment] Environment segment ("sbx" | "prod").
 *        Overrides any environment carried by `baseUrl`. Omit to use the
 *        one embedded in `baseUrl`, or none.
 * @param {string} [options.username] Basic-auth username for the channels.
 *        Wire this to an env var, e.g. `VITE_CLOUDGATE_WS_USER`.
 * @param {string} [options.password] Basic-auth password.
 *        Wire this to an env var, e.g. `VITE_CLOUDGATE_WS_PASSWORD`.
 * @param {"basic"|"idp"|"anonymous"} [options.authentication]
 *        Defaults to IdP using the configured Cloudgate browser session.
 *        Basic and anonymous access must be selected explicitly. No fallback
 *        to another method when authentication fails.
 * @param {object} [options.auth] Explicit Cloudgate auth manager (also for Node/SSR).
 * @param {string | (() => string | null | undefined | Promise<string | null | undefined>)} [options.accessToken]
 *        IdP app-user token, or a callback read on every (re)connect.
 *        Use () => auth.ensureAccessToken() to refresh expiring tokens.
 * @param {number} [options.connectionTimeoutMs=15000] Abort a CONNECTING
 *        socket or token lookup after this long and schedule a reconnect.
 * @param {number} [options.authenticationTimeoutMs=10000] Time to wait for
 *        the server's IdP authentication acknowledgement after opening.
 * @param {object} [options.reconnect]
 * @param {number} [options.reconnect.maxAttempts=5]
 * @param {number} [options.reconnect.initialDelayMs=1000] Doubles per attempt.
 * @param {number} [options.reconnect.maxDelayMs=30000]
 * @param {typeof WebSocket} [options.WebSocket] Custom implementation
 *        (Node < 22, tests). Defaults to `globalThis.WebSocket`.
 * @param {{ log?: Function, warn?: Function, error?: Function } | false}
 *        [options.logger=console] Pass `false` to silence all logging.
 */
export function createCloudgateWebSockets({
  baseUrl,
  environment,
  username = "",
  password = "",
  authentication,
  accessToken,
  auth,
  connectionTimeoutMs = 15000,
  authenticationTimeoutMs = 10000,
  reconnect = {},
  WebSocket: WebSocketImpl,
  logger = console,
} = {}) {
  const getBase = typeof baseUrl === "function" ? baseUrl : () => baseUrl;
  const explicitEnv =
    environment == null
      ? null
      : String(environment).trim().replace(/^\/+|\/+$/g, "");
  const user = String(username ?? "").trim();
  const pass = String(password ?? "").trim();
  const method = authentication ?? "idp";
  if (!["basic", "idp", "anonymous"].includes(method)) {
    throw new Error('authentication must be "basic", "idp", or "anonymous"');
  }
  if (method === "basic" && (!user || !pass)) {
    throw new Error("Basic WebSocket authentication requires a username and password");
  }
  const maxReconnectAttempts = reconnect.maxAttempts ?? 5;
  const initialDelayMs = reconnect.initialDelayMs ?? 1000;
  const maxDelayMs = reconnect.maxDelayMs ?? 30000;
  const WS = WebSocketImpl ?? globalThis.WebSocket;

  const log = logger === false ? () => {} : (logger.log ?? (() => {})).bind(logger);
  const warn = logger === false ? () => {} : (logger.warn ?? log).bind(logger);
  const error = logger === false ? () => {} : (logger.error ?? log).bind(logger);

  /** Includes pending asynchronous token lookups, not just live sockets. */
  const sockets = new Map();
  /** @type {Map<string, number>} */
  const reconnectAttempts = new Map();
  const reconnectTimers = new Map();
  /** @type {Map<string, { channel: string, filter?: string, onMessage: Function, onStatus?: Function }>} */
  const subscriptions = new Map();
  let disposed = false;

  function credentialsQuery() {
    if (method !== "basic") return null;
    return `Basic ${toBase64(`${user}:${pass}`)}`;
  }

  function connectionKey(channel, filter) {
    const c = String(channel).replace(/^\/+/, "");
    return filter != null && filter !== "" ? `${c}|${filter}` : c;
  }

  function buildUrl(channel, filter) {
    const rawBase = getBase();
    if (!rawBase) return null;
    const parsed = parseWebSocketBase(rawBase);
    if (!parsed) return null;
    const env = explicitEnv != null ? explicitEnv : parsed.env;
    const name = String(channel).replace(/^\/+/, "");
    const path = env ? `/ws/${env}/${name}` : `/ws/${name}`;
    const url = new URL(parsed.wsOrigin + path);
    const auth = credentialsQuery();
    if (auth) url.searchParams.set("Authorization", auth);
    if (filter != null && filter !== "") url.searchParams.set("filter", filter);
    return url.toString();
  }

  function maskUrl(urlStr) {
    return urlStr.replace(/Authorization=[^&]+/, "Authorization=****");
  }

  function notifyStatus(key, status) {
    const sub = subscriptions.get(key);
    try {
      sub?.onStatus?.(status);
    } catch {
      /* subscriber errors must not break the socket loop */
    }
  }

  function closeConnection(key) {
    const state = sockets.get(key);
    if (!state) return;
    sockets.delete(key);
    clearTimeout(state.timer);
    state.unsubscribeAuth?.();
    const socket = state.socket;
    if (!socket) return;
    try {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState === WS.CONNECTING) {
        // Some implementations cannot close during the handshake. A late open
        // must close only this old socket, never a replacement subscription.
        socket.onopen = () => {
          socket.onopen = null;
          socket.onclose = null;
          socket.close();
        };
        socket.onclose = () => { socket.onopen = null; socket.onclose = null; };
        socket.close();
      } else if (socket.readyState === WS.OPEN) {
        socket.close();
      }
    } catch {
      /* already closed */
    }
  }

  function tryReconnect(key) {
    if (disposed || !subscriptions.has(key) || sockets.has(key) || reconnectTimers.has(key)) return;
    const attempts = (reconnectAttempts.get(key) ?? 0) + 1;
    if (attempts > maxReconnectAttempts) {
      warn(`[CloudgateWS] Gave up on ${key} after ${maxReconnectAttempts} attempts`);
      notifyStatus(key, "failed");
      return;
    }
    reconnectAttempts.set(key, attempts);
    const delay = Math.min(initialDelayMs * 2 ** (attempts - 1), maxDelayMs);
    log(`[CloudgateWS] Reconnecting ${key} in ${delay}ms (attempt ${attempts}/${maxReconnectAttempts})`);
    reconnectTimers.set(key, setTimeout(() => {
      reconnectTimers.delete(key);
      if (disposed) return;
      const sub = subscriptions.get(key);
      if (!sub) return;
      open(key, sub);
    }, delay));
    notifyStatus(key, "reconnecting");
  }

  function open(key, sub) {
    if (disposed || !subscriptions.has(key) || sockets.has(key)) return;

    if (!WS) {
      error("[CloudgateWS] No WebSocket implementation available");
      return;
    }
    const url = buildUrl(sub.channel, sub.filter);
    if (!url) {
      warn(`[CloudgateWS] connect skipped for ${key}: no base URL yet`);
      return;
    }

    clearTimeout(reconnectTimers.get(key));
    reconnectTimers.delete(key);
    const state = { socket: null, timer: undefined, ready: false };
    sockets.set(key, state);
    const isCurrent = () => !disposed && sockets.get(key) === state && subscriptions.has(key);

    function fail(message) {
      if (!isCurrent()) return;
      // Token providers, WebSocket errors and close reasons can contain secrets.
      // Log only our own diagnostic text.
      error(`[CloudgateWS] ${message} for ${key}`);
      closeConnection(key);
      notifyStatus(key, "closed");
      tryReconnect(key);
    }

    function ready() {
      state.ready = true;
      clearTimeout(state.timer);
      reconnectAttempts.delete(key);
      log(`[CloudgateWS] Connected ${key}`);
      notifyStatus(key, "open");
    }

    state.timer = setTimeout(() => fail("Connection or token lookup timeout"), connectionTimeoutMs);
    log(`[CloudgateWS] Connecting ${key} to ${maskUrl(url)}`);
    notifyStatus(key, "connecting");

    function startSocket(token) {
      if (!isCurrent()) return;
      try {
        const socket = new WS(url);
        state.socket = socket;

        socket.onopen = () => {
          if (!isCurrent()) return;
          if (method === "idp") {
            clearTimeout(state.timer);
            state.timer = setTimeout(() => fail("IdP authentication timeout"), authenticationTimeoutMs);
            notifyStatus(key, "authenticating");
            if (!isCurrent()) return;
            try {
              socket.send(JSON.stringify({ type: "authenticate", token }));
              token = null;
            } catch {
              fail("Could not send IdP authentication");
            }
          } else {
            ready();
          }
        };

        socket.onmessage = (event) => {
          if (!isCurrent()) return;
          const data = event?.data;
          if (typeof data !== "string") return;
          let payload = data;
          try {
            payload = JSON.parse(data);
          } catch {
            /* non-JSON frames are delivered as raw strings */
          }
          if (!state.ready) {
            if (method === "idp" && payload?.type === "authenticated" && Object.keys(payload).length === 1) ready();
            return; // Never deliver authentication frames or data before acknowledgement.
          }
          try {
            subscriptions.get(key)?.onMessage(payload, { channel: sub.channel, filter: sub.filter, key });
          } catch (err) {
            error("[CloudgateWS] onMessage handler threw", err);
          }
        };

        socket.onerror = () => fail("WebSocket connection error");

        socket.onclose = (event) => {
          if (!isCurrent()) return;
          log(`[CloudgateWS] Closed ${key}`, event?.code ?? "");
          closeConnection(key);
          notifyStatus(key, "closed");
          tryReconnect(key);
        };
      } catch {
        fail("Failed to connect");
      }
    }

    if (method === "idp") {
      Promise.resolve().then(() => {
        if (!isCurrent()) return null;
        if (accessToken !== undefined) return typeof accessToken === "function" ? accessToken() : accessToken;
        const session = auth ?? findWebSocketAuth(url);
        if (!session) return null;
        let identity = session.getUser?.()?.id;
        state.unsubscribeAuth = session.subscribe?.(current => {
          const nextIdentity = current?.user?.id;
          if (!current || (identity != null && nextIdentity !== identity)) {
            fail("IdP session changed");
          }
          identity = nextIdentity;
        });
        return session.ensureAccessToken?.() ?? session.getAccessToken?.();
      }).then(value => {
        if (!isCurrent()) return;
        const token = typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "").trim() : "";
        if (!token) { fail("IdP access token unavailable"); return; }
        if (new TextEncoder().encode(JSON.stringify({ type: "authenticate", token })).length > 16 * 1024) {
          fail("IdP authentication message exceeds 16 KiB");
          return;
        }
        startSocket(token);
      }).catch(() => fail("Could not obtain IdP access token"));
    } else {
      startSocket(null);
    }
  }

  return {
    /** Whether a credential source is available for the chosen method (not validation). */
    get hasCredentials() {
      return method === "basic" || (method === "idp" && Boolean(auth || findWebSocketAuth(parseWebSocketBase(getBase())?.wsOrigin) || typeof accessToken === "function" || (typeof accessToken === "string" && accessToken.trim())));
    },

    /**
     * Subscribe to a channel. Returns the connection key — pass it to
     * `disconnect` to close just this subscription. Connecting the same
     * channel + filter twice reuses the existing socket (the handler is
     * replaced).
     *
     * @param {string} channel e.g. "table-session"
     * @param {object} opts
     * @param {string} [opts.filter] Server-side payload filter,
     *        e.g. '"Id":31' or '"table_session_id":31'.
     * @param {(payload: unknown, meta: { channel: string, filter?: string, key: string }) => void} opts.onMessage
     * @param {(status: "connecting"|"authenticating"|"open"|"closed"|"reconnecting"|"failed") => void} [opts.onStatus]
     * @returns {string} connection key
     */
    connect(channel, { filter, onMessage, onStatus } = {}) {
      if (disposed) return "";
      if (typeof onMessage !== "function") {
        throw new Error("connect(channel, { onMessage }) requires an onMessage handler");
      }
      const key = connectionKey(channel, filter);
      subscriptions.set(key, { channel, filter, onMessage, onStatus });
      open(key, subscriptions.get(key));
      return key;
    },

    /** Close one subscription by the key `connect` returned. */
    disconnect(key) {
      subscriptions.delete(key);
      reconnectAttempts.delete(key);
      clearTimeout(reconnectTimers.get(key));
      reconnectTimers.delete(key);
      closeConnection(key);
    },

    /** Close every subscription but keep the manager usable. */
    disconnectAll() {
      for (const key of [...subscriptions.keys()]) this.disconnect(key);
    },

    /** Close everything and refuse further connects. */
    dispose() {
      disposed = true;
      this.disconnectAll();
    },
  };
}
