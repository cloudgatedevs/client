import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCloudgateWebSockets,
  createCloudgateAuth,
  parseWebSocketBase,
} from "../src/index.js";

// ------------------------------------------------------------
// Fake WebSocket implementation for tests
// ------------------------------------------------------------
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  simulateMessage(data) {
    this.onmessage?.({ data });
  }

  send(data) {
    assert.equal(this.readyState, FakeWebSocket.OPEN);
    this.sent.push(data);
  }

  simulateClose(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason: "" });
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: "client" });
  }
}

function makeManager(overrides = {}) {
  FakeWebSocket.instances = [];
  return createCloudgateWebSockets({
    baseUrl: "https://acme.cloudgate.dev",
    environment: "sbx",
    username: "user",
    password: "pass!123",
    authentication: 'accessToken' in overrides ? 'idp' : 'basic',
    WebSocket: FakeWebSocket,
    logger: false,
    ...overrides,
  });
}

test("parseWebSocketBase derives origin and env", () => {
  assert.deepEqual(parseWebSocketBase("https://acme.cloudgate.dev/sbx"), {
    wsOrigin: "wss://acme.cloudgate.dev",
    env: "sbx",
  });
  assert.deepEqual(parseWebSocketBase("http://localhost:44301"), {
    wsOrigin: "ws://localhost:44301",
    env: "",
  });
  assert.equal(parseWebSocketBase(""), null);
});

test("connect builds /ws/{env}/{channel} with Basic auth and filter", () => {
  const sockets = makeManager();
  sockets.connect("table-session", { filter: '"Id":31', onMessage: () => {} });

  assert.equal(FakeWebSocket.instances.length, 1);
  const url = new URL(FakeWebSocket.instances[0].url);
  assert.equal(url.protocol, "wss:");
  assert.equal(url.pathname, "/ws/sbx/table-session");
  assert.equal(url.searchParams.get("filter"), '"Id":31');
  const auth = url.searchParams.get("Authorization");
  assert.ok(auth?.startsWith("Basic "));
  assert.equal(atob(auth.slice("Basic ".length)), "user:pass!123");
  sockets.dispose();
});

test("environment embedded in baseUrl is used when no explicit env", () => {
  const sockets = createCloudgateWebSockets({
    baseUrl: "https://acme.cloudgate.dev/prod",
    username: "u",
    password: "p",
    authentication: "basic",
    WebSocket: FakeWebSocket,
    logger: false,
  });
  FakeWebSocket.instances = [];
  sockets.connect("order-items", { onMessage: () => {} });
  assert.ok(FakeWebSocket.instances[0].url.includes("/ws/prod/order-items"));
  sockets.dispose();
});

test("multiple channels share one manager / one set of credentials", () => {
  const sockets = makeManager();
  const k1 = sockets.connect("table-session", { onMessage: () => {} });
  const k2 = sockets.connect("order-items", { onMessage: () => {} });
  const k3 = sockets.connect("session-guests", { filter: '"table_session_id":9', onMessage: () => {} });

  assert.equal(FakeWebSocket.instances.length, 3);
  assert.notEqual(k1, k2);
  assert.notEqual(k2, k3);
  for (const inst of FakeWebSocket.instances) {
    assert.ok(new URL(inst.url).searchParams.get("Authorization"));
  }
  sockets.dispose();
});

test("JSON frames are parsed; non-JSON delivered as raw strings", () => {
  const sockets = makeManager();
  const seen = [];
  sockets.connect("table-session", { onMessage: (p) => seen.push(p) });

  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen();
  ws.simulateMessage('{"Id": 7, "session_status": "active"}');
  ws.simulateMessage("plain text");

  assert.deepEqual(seen[0], { Id: 7, session_status: "active" });
  assert.equal(seen[1], "plain text");
  sockets.dispose();
});

test("re-connecting the same channel+filter reuses the socket", () => {
  const sockets = makeManager();
  const k1 = sockets.connect("table-session", { onMessage: () => {} });
  FakeWebSocket.instances[0].simulateOpen();
  const k2 = sockets.connect("table-session", { onMessage: () => {} });
  assert.equal(k1, k2);
  assert.equal(FakeWebSocket.instances.length, 1);
  sockets.dispose();
});

test("unexpected close schedules a reconnect", async () => {
  const sockets = makeManager({ reconnect: { initialDelayMs: 10, maxAttempts: 2 } });
  sockets.connect("table-session", { onMessage: () => {} });

  const first = FakeWebSocket.instances[0];
  first.simulateOpen();
  first.simulateClose(1006);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(FakeWebSocket.instances.length, 2, "a second socket was opened");
  sockets.dispose();
});

test("disconnect stops reconnecting", async () => {
  const sockets = makeManager({ reconnect: { initialDelayMs: 10 } });
  const key = sockets.connect("table-session", { onMessage: () => {} });
  FakeWebSocket.instances[0].simulateOpen();

  sockets.disconnect(key);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(FakeWebSocket.instances.length, 1, "no reconnect after disconnect");
  sockets.dispose();
});

test("status callbacks fire in order", () => {
  const sockets = makeManager();
  const statuses = [];
  sockets.connect("table-session", {
    onMessage: () => {},
    onStatus: (s) => statuses.push(s),
  });
  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen();
  assert.deepEqual(statuses, ["connecting", "open"]);
  sockets.dispose();
});

test("explicit anonymous mode connects without credentials or an Authorization param", () => {
  const sockets = makeManager({ username: "", password: "", authentication: "anonymous" });
  assert.equal(sockets.hasCredentials, false);
  sockets.connect("table-session", { onMessage: () => {} });
  const url = new URL(FakeWebSocket.instances[0].url);
  assert.equal(url.searchParams.get("Authorization"), null);
  sockets.dispose();
});

test("function baseUrl is re-read and can defer connection", () => {
  let base = null;
  const sockets = makeManager({ baseUrl: () => base });
  sockets.connect("table-session", { onMessage: () => {} });
  assert.equal(FakeWebSocket.instances.length, 0, "no socket without a base");

  base = "https://store.cloudgate.dev/sbx";
  sockets.connect("table-session", { onMessage: () => {} });
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.ok(FakeWebSocket.instances[0].url.startsWith("wss://store.cloudgate.dev/ws/sbx/"));
  sockets.dispose();
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("IdP sends its token in the first message and waits for acknowledgement", async t => {
  const sockets = makeManager({ accessToken: "  Bearer user-token  " });
  t.after(() => sockets.dispose());
  const statuses = [], seen = [];
  sockets.connect("events", { filter: '"Id":7', onMessage: payload => seen.push(payload), onStatus: status => statuses.push(status) });
  await settle();
  const ws = FakeWebSocket.instances[0];
  const url = new URL(ws.url);
  assert.deepEqual([...url.searchParams], [["filter", '"Id":7']]);
  assert.ok(!ws.url.includes("user-token"));
  assert.equal(sockets.hasCredentials, true);
  ws.simulateOpen();
  assert.deepEqual(ws.sent.map(JSON.parse), [{ type: "authenticate", token: "user-token" }]);
  assert.deepEqual(statuses, ["connecting", "authenticating"]);
  ws.simulateMessage('{"private":"before acknowledgement"}');
  assert.deepEqual(seen, []);
  ws.simulateMessage('{ "type": "authenticated" }');
  assert.deepEqual(statuses, ["connecting", "authenticating", "open"]);
  assert.deepEqual(seen, []);
  ws.simulateMessage('{"Id":7}');
  ws.simulateMessage("updated");
  assert.deepEqual(seen, [{ Id: 7 }, "updated"]);
});

test("explicit Basic and anonymous modes work without login or consulting the token provider", t => {
  for (const authentication of ["basic", "anonymous"]) {
    const sockets = makeManager({ authentication, accessToken: () => { throw new Error("must not require login"); } });
    t.after(() => sockets.dispose());
    const seen = [], statuses = [];
    sockets.connect("events", { onMessage: value => seen.push(value), onStatus: value => statuses.push(value) });
    const ws = FakeWebSocket.instances[0];
    assert.equal(new URL(ws.url).searchParams.has("Authorization"), authentication === "basic");
    assert.equal(sockets.hasCredentials, authentication === "basic");
    ws.simulateOpen();
    ws.simulateMessage('{"type":"authenticated"}');
    assert.deepEqual(ws.sent, []);
    assert.deepEqual(statuses, ["connecting", "open"]);
    assert.deepEqual(seen, [{ type: "authenticated" }], "public/Basic data is not treated as an IdP control frame");
  }
});

test("IdP reads a refreshed token on each reconnect", async t => {
  let token = "first-token", calls = 0;
  const sockets = makeManager({ authentication: "idp", accessToken: async () => { calls++; return token; }, reconnect: { initialDelayMs: 5 } });
  t.after(() => sockets.dispose());
  sockets.connect("events", { onMessage: () => {} });
  await settle();
  const first = FakeWebSocket.instances[0];
  first.simulateOpen();
  first.simulateMessage('{"type":"authenticated"}');
  token = "refreshed-token";
  first.simulateClose(); // Server closes expired tokens; next lookup refreshes them.
  await wait(25);
  const second = FakeWebSocket.instances[1];
  second.simulateOpen();
  assert.equal(calls, 2);
  assert.equal(JSON.parse(second.sent[0]).token, "refreshed-token");
  assert.ok(!second.url.includes("Authorization"));
});

test("a missing or rejected IdP token never falls back to supplied Basic credentials", async t => {
  const logs = [];
  for (const accessToken of [undefined, "", () => null, async () => { throw new Error("secret-token"); }]) {
    const sockets = makeManager({ authentication: "idp", accessToken, reconnect: { maxAttempts: 0 }, logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) } });
    t.after(() => sockets.dispose());
    const statuses = [];
    sockets.connect("events", { onMessage: () => {}, onStatus: value => statuses.push(value) });
    await settle();
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(statuses.at(-1), "failed");
  }
  assert.ok(!JSON.stringify(logs).includes("secret-token"));
  assert.ok(!JSON.stringify(logs).includes("pass!123"));
});

test("IdP refusal is bounded by maxAttempts even when the transport opens", async t => {
  const sockets = makeManager({ accessToken: "rejected-token", reconnect: { initialDelayMs: 5, maxAttempts: 1 } });
  t.after(() => sockets.dispose());
  const statuses = [];
  sockets.connect("events", { onMessage: () => {}, onStatus: value => statuses.push(value) });
  await settle();
  FakeWebSocket.instances[0].simulateOpen();
  FakeWebSocket.instances[0].simulateClose(1008);
  await wait(25);
  FakeWebSocket.instances[1].simulateOpen();
  FakeWebSocket.instances[1].simulateClose(1008);
  await wait(25);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(statuses.at(-1), "failed");
  assert.ok(!statuses.includes("open"));
});

test("IdP authentication times out without delivering unacknowledged data", async t => {
  const sockets = makeManager({ accessToken: "token", authenticationTimeoutMs: 5, reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  const statuses = [], seen = [];
  sockets.connect("events", { onMessage: value => seen.push(value), onStatus: value => statuses.push(value) });
  await settle();
  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen();
  ws.simulateMessage('{"type":"authenticated","untrusted":true}');
  await wait(25);
  assert.equal(ws.readyState, FakeWebSocket.CLOSED);
  assert.equal(statuses.at(-1), "failed");
  assert.deepEqual(seen, []);
});

test("late token resolution cannot reopen a disconnected or disposed subscription", async t => {
  for (const action of ["disconnect", "dispose"]) {
    let resolveToken;
    const sockets = makeManager({ accessToken: () => new Promise(resolve => { resolveToken = resolve; }) });
    t.after(() => sockets.dispose());
    const key = sockets.connect("events", { onMessage: () => {} });
    await settle();
    sockets[action](key);
    resolveToken("late-token");
    await settle();
    assert.equal(FakeWebSocket.instances.length, 0);
  }
});

test("token lookup timeout ignores late results and allows a new subscription", async t => {
  let resolveToken;
  const sockets = makeManager({ accessToken: () => new Promise(resolve => { resolveToken = resolve; }), connectionTimeoutMs: 10, reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  const statuses = [];
  const key = sockets.connect("events", { onMessage: () => {}, onStatus: value => statuses.push(value) });
  await wait(25);
  assert.equal(statuses.at(-1), "failed");
  const resolveOld = resolveToken;
  sockets.disconnect(key);
  sockets.connect("events", { onMessage: () => {} });
  await settle();
  resolveOld("stale-token");
  resolveToken("new-token");
  await settle();
  assert.equal(FakeWebSocket.instances.length, 1);
  FakeWebSocket.instances[0].simulateOpen();
  assert.equal(JSON.parse(FakeWebSocket.instances[0].sent[0]).token, "new-token");
});

test("disconnect during a handshake closes a late open without affecting its replacement", t => {
  class DelayedCloseSocket extends FakeWebSocket {
    close() { if (this.readyState !== FakeWebSocket.CONNECTING) super.close(); }
  }
  const sockets = makeManager({ WebSocket: DelayedCloseSocket });
  t.after(() => sockets.dispose());
  const key = sockets.connect("events", { onMessage: () => {} });
  const old = FakeWebSocket.instances[0];
  sockets.disconnect(key);
  const seen = [];
  sockets.connect("events", { onMessage: value => seen.push(value) });
  const replacement = FakeWebSocket.instances[1];
  old.simulateOpen();
  replacement.simulateOpen();
  replacement.simulateMessage("current");
  assert.equal(old.readyState, FakeWebSocket.CLOSED);
  assert.deepEqual(seen, ["current"]);
});

test("reusing a subscription replaces its handler, including while authentication is pending", async t => {
  const sockets = makeManager({ accessToken: "token" });
  t.after(() => sockets.dispose());
  const seen = [];
  sockets.connect("events", { onMessage: () => seen.push("old") });
  sockets.connect("events", { onMessage: () => seen.push("new") });
  await settle();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen();
  ws.simulateMessage('{"type":"authenticated"}');
  ws.simulateMessage("event");
  assert.deepEqual(seen, ["new"]);
});

test("IdP send failures do not log the bearer token", async t => {
  const logs = [];
  class FailedSendSocket extends FakeWebSocket {
    send(data) { throw new Error(data); }
  }
  const sockets = makeManager({ accessToken: "private-bearer", WebSocket: FailedSendSocket, reconnect: { maxAttempts: 0 }, logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) } });
  t.after(() => sockets.dispose());
  sockets.connect("events", { onMessage: () => {} });
  await settle();
  FakeWebSocket.instances[0].simulateOpen();
  assert.equal(FakeWebSocket.instances[0].readyState, FakeWebSocket.CLOSED);
  assert.ok(!JSON.stringify(logs).includes("private-bearer"));
});

test("server errors and close reasons are not copied into SDK logs", async t => {
  const logs = [];
  for (const event of ["error", "close"]) {
    const sockets = makeManager({ accessToken: "private-bearer", reconnect: { maxAttempts: 0 }, logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) } });
    t.after(() => sockets.dispose());
    sockets.connect("events", { onMessage: () => {} });
    await settle();
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();
    if (event === "error") ws.onerror({ message: "private-bearer" });
    else {
      ws.readyState = FakeWebSocket.CLOSED;
      ws.onclose({ code: 1008, reason: "private-bearer" });
    }
  }
  assert.ok(!JSON.stringify(logs).includes("private-bearer"));
});

test("oversized IdP authentication is rejected before opening a socket", async t => {
  const sockets = makeManager({ accessToken: "x".repeat(16 * 1024), reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  const statuses = [];
  sockets.connect("events", { onMessage: () => {}, onStatus: value => statuses.push(value) });
  await settle();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(statuses.at(-1), "failed");
});

test("explicit invalid authentication configuration cannot become an anonymous connection", () => {
  assert.throws(() => makeManager({ authentication: "bearer" }), /authentication must be/);
  assert.throws(() => makeManager({ authentication: "basic", password: "" }), /requires a username and password/);
});

test("transport errors and connection timeouts schedule only one replacement", { timeout: 2000 }, async t => {
  for (const failure of ["error", "timeout"]) {
    const sockets = makeManager({ connectionTimeoutMs: 10, reconnect: { initialDelayMs: 5, maxAttempts: 1 } });
    t.after(() => sockets.dispose());
    const statuses = [];
    const failed = new Promise(resolve => {
      sockets.connect("events", { onMessage: () => {}, onStatus: value => {
        statuses.push(value);
        if (value === "failed") resolve();
      } });
    });
    const ws = FakeWebSocket.instances[0];
    if (failure === "error") {
      ws.onerror({ type: "error" });
      ws.simulateClose();
    }
    await failed;
    assert.equal(FakeWebSocket.instances.length, 2);
    assert.equal(statuses.filter(value => value === "reconnecting").length, 1);
    assert.equal(statuses.at(-1), "failed");
  }
});

function browserSession(t, options = {}) {
  const previous = globalThis.window;
  globalThis.window = { location: { search: '', hostname: 'app.example.test' } };
  t.after(() => { globalThis.window = previous; });
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const authOptions = { idpBaseUrl: 'https://hub.example.test', idpApiUrl: 'https://idp.example.test', gatewayUrl: 'https://acme.cloudgate.dev', tenancyName: 'acme', storage, fetch: async () => new Response(null, { status: 204 }), ...options };
  return { auth: createCloudgateAuth(authOptions), authOptions };
}
const userToken = (id = '10', seconds = 3600) => `e30.${Buffer.from(JSON.stringify({ sub: id, exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.sig`;

test('default mode discovers the app IdP session and ignores old Basic options', async t => {
  const { auth } = browserSession(t);
  const token = userToken();
  auth.setSession({ accessToken: token });
  const sockets = makeManager({ authentication: undefined });
  t.after(() => sockets.dispose());
  assert.equal(sockets.hasCredentials, true);
  sockets.connect('events', { onMessage: () => {} });
  await settle();
  const ws = FakeWebSocket.instances[0];
  assert.equal(new URL(ws.url).searchParams.has('Authorization'), false);
  ws.simulateOpen();
  assert.equal(JSON.parse(ws.sent[0]).token, token);
});

test('default mode discovers auth created after the socket manager and refreshes an expiring token', async t => {
  let refreshes = 0;
  const sockets = makeManager({ authentication: undefined });
  t.after(() => sockets.dispose());
  const fresh = userToken('10', 7200);
  const { auth } = browserSession(t, { fetch: async () => { refreshes++; return Response.json({ accessToken: fresh, refreshToken: 'rotated' }); } });
  auth.setSession({ accessToken: userToken('10', 5), refreshToken: 'refresh' });
  sockets.connect('events', { onMessage: () => {} });
  await settle();
  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen();
  assert.equal(JSON.parse(ws.sent[0]).token, fresh);
  assert.equal(refreshes, 1);
});

test('default session discovery does not send tokens to an unrelated gateway or downgraded HTTP origin', async t => {
  const { auth } = browserSession(t);
  auth.setSession({ accessToken: userToken() });
  for (const baseUrl of ['https://other.example.test', 'http://acme.cloudgate.dev']) {
    const sockets = makeManager({ authentication: undefined, baseUrl, reconnect: { maxAttempts: 0 } });
    t.after(() => sockets.dispose());
    const statuses = [];
    sockets.connect('events', { onMessage: () => {}, onStatus: value => statuses.push(value) });
    await settle();
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(statuses.at(-1), 'failed');
  }
});

test('default mode fails closed without a signed-in session even when Basic credentials exist', async t => {
  browserSession(t);
  const sockets = makeManager({ authentication: undefined, reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  const statuses = [];
  sockets.connect('events', { onMessage: () => {}, onStatus: value => statuses.push(value) });
  await settle();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(statuses.at(-1), 'failed');
});

test('recreating the same browser auth manager does not make default session selection ambiguous', async t => {
  const { auth, authOptions } = browserSession(t);
  auth.setSession({ accessToken: userToken() });
  createCloudgateAuth(authOptions);
  const sockets = makeManager({ authentication: undefined });
  t.after(() => sockets.dispose());
  sockets.connect('events', { onMessage: () => {} });
  await settle();
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('distinct users sharing a gateway need an explicit session instead of guessing', async t => {
  const { auth, authOptions } = browserSession(t);
  auth.setSession({ accessToken: userToken() });
  const values = new Map();
  createCloudgateAuth({ ...authOptions, storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) } }).setSession({ accessToken: userToken('20') });
  const sockets = makeManager({ authentication: undefined, reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  sockets.connect('events', { onMessage: () => {} });
  await settle();
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('IdP logout closes an active default subscription immediately', async t => {
  const { auth } = browserSession(t);
  auth.setSession({ accessToken: userToken() });
  const sockets = makeManager({ authentication: undefined, reconnect: { maxAttempts: 0 } });
  t.after(() => sockets.dispose());
  sockets.connect('events', { onMessage: () => {} });
  await settle();
  const ws = FakeWebSocket.instances[0];
  ws.simulateOpen(); ws.simulateMessage('{"type":"authenticated"}');
  await auth.logout({ redirectToLogin: false });
  assert.equal(ws.readyState, FakeWebSocket.CLOSED);
});

test('Node has no process-wide default session; an explicit auth manager works', async t => {
  assert.equal(typeof globalThis.window, 'undefined');
  const auth = createCloudgateAuth({ idpBaseUrl: 'https://acme.cloudgate.dev', tenancyName: 'acme' });
  const token = userToken(); auth.setSession({ accessToken: token });
  const implicit = makeManager({ authentication: undefined, reconnect: { maxAttempts: 0 } });
  t.after(() => implicit.dispose());
  implicit.connect('events', { onMessage: () => {} }); await settle();
  assert.equal(FakeWebSocket.instances.length, 0);
  const explicit = makeManager({ authentication: undefined, auth });
  t.after(() => explicit.dispose());
  explicit.connect('events', { onMessage: () => {} }); await settle();
  const ws = FakeWebSocket.instances[0]; ws.simulateOpen();
  assert.equal(JSON.parse(ws.sent[0]).token, token);
});
