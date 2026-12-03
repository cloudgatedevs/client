# @cloudgatedevs/cloudgate-client

## App proxy (0.7.1)

Browser wallets can use Cloudgate's per-app proxy without shipping an API key or secret:

```js
import { createCloudgateAuth, createCloudgateClient } from '@cloudgatedevs/cloudgate-client';

const auth = createCloudgateAuth({
  idpBaseUrl: 'https://idp.cloudgate.dev',
  idpApiUrl: 'https://rainfin.cloudgate.dev',
  tenancyName: 'rainfin',
});
const client = createCloudgateClient({
  baseUrl: 'https://rainfin.cloudgate.dev',
  environment: 'sbx',
  auth,
  appProxy: { tenancyName: 'rainfin', webAppId: '12345678-1234-4234-8234-123456789abc' },
});
await auth.init();
const balance = await client.get('/account/balance');
```

Enable the proxy and save its credentials in Cloudgate's web-app settings. The client reads the public
`/api/idp/{tenant}/website` switch anonymously and derives
`/api/app-proxy/{tenant}/{webAppId}/{sbx|prod}` from the existing gateway origin. Use `appProxy.apiUrl`
when the IdP API has a separate origin. `appProxy.resolveIdentity` may return a published web-app ID
and environment to override build-time defaults. Discovery is shared and cached for 30 seconds per
app/environment. Invalid settings or network errors stop the request; they never trigger a direct fallback.
Older servers without the switch, or an explicitly disabled proxy, retain direct gateway routing.

Explicit proxy base URLs also work. Proxy requests require a bearer token and discard all API-key,
timestamp and HMAC headers, even if supplied by the caller. Their cookies and redirects are disabled.
With `auth`, the client refreshes before expiry and retries a 401 once. A workflow refusal after a
successful refresh does not log the user out. `verifySession` is an optional IdP check when refresh
fails but the stored bearer still looks valid. Authentication and WebSockets continue to use direct
Cloudgate endpoints. Existing clients without `appProxy` or `auth` keep their original behavior.

`baseUrl` is the gateway origin (or explicit proxy base); supply `sbx`/`prod` separately as `environment`.
`client.baseUrl` reports the configured URL, not the discovered target. `signingEnabled` reports whether
direct requests can be signed; discovered proxy requests never use signing credentials.

Tiny, **dependency-free** client for [Cloudgate](https://cloudgate.dev) workflow-API
gateways, with the standard HMAC-SHA512 request signing built in.
Works in the **browser** and in **Node 18+** — no axios, no build step.

When API key and secret are supplied, requests carry these signing headers:

| Header | Value |
| --- | --- |
| `X-Api-Key` | your API key |
| `X-Timestamp` | Unix milliseconds |
| `X-Authentication-Signature` | HMAC-SHA512 hex of `timestamp + VERB + path + body` |

`path` includes the query string, and the signature is computed with
Web Crypto — available natively in browsers and Node 18+.

## Package split in 0.7

This package contains only framework-independent API, hosted IdP authentication and WebSocket
helpers. It works with Angular, Vue, React, plain JavaScript and Node.js without UI dependencies.

The full React back office, platform clients, widgets, styles, Tailwind preset and widget CLI/MCP
have moved to [`@cloudgatedevs/cloudgate-client-react`](https://www.npmjs.com/package/@cloudgatedevs/cloudgate-client-react).
Applications using the former `/react`, `/platform`, `/widgets` or `/tailwind` entries
must switch those imports to the React package. Existing API/auth/WebSocket root imports stay the same.

The core retains the current auth improvements: session subscriptions, refresh deduplication,
cross-tab session monitoring and protection against late refresh responses restoring a signed-out session.
These helpers have no framework or back-office dependency.

Use bearer headers from `auth.authHeader()` in browser apps. HMAC signing with an API secret
is for trusted server code; do not embed API secrets in browser bundles. Signing is optional.

## Install

```bash
npm install @cloudgatedevs/cloudgate-client
```

## Quick start

```js
import { createCloudgateClient } from "@cloudgatedevs/cloudgate-client";

const cloudgate = createCloudgateClient({
  baseUrl: "https://acme.api.cloudgate.dev", // gateway origin only
  environment: "prod",                       // prod | sbx — becomes {baseUrl}/{environment}
  basePath: "api",                           // controller/project path, set once
  apiKey: "your-api-key",
  apiSecret: "your-api-secret",
});

// Request paths are just the route — env + basePath are prepended for you:
// GET https://acme.api.cloudgate.dev/prod/api/explorer/stats
const stats = await cloudgate.get("/explorer/stats");
const page = await cloudgate.get("/payments/tickets", {
  params: { skip: 0, take: 25, status: "pending" },
});

// POST https://acme.api.cloudgate.dev/prod/api/contact
const created = await cloudgate.post("/contact", {
  name: "Jane Doe",
  email: "jane@company.com",
  message: "Hello!",
});
```

### In a browser app (any framework)

For example, Vite can supply the public API and hosted-login settings:

```bash
VITE_CLOUDGATE_API_URL=https://acme.cloudgate.dev
VITE_ENVIRONMENT=prod
VITE_IDP_BASE_URL=https://hub.cloudgate.dev
VITE_IDP_TENANCY_NAME=acme
```

```js
// src/services/cloudgate.js — create once, import everywhere
import { createCloudgateAuth, createCloudgateClient } from "@cloudgatedevs/cloudgate-client";

export const auth = createCloudgateAuth({
  idpBaseUrl: import.meta.env.VITE_IDP_BASE_URL,
  tenancyName: import.meta.env.VITE_IDP_TENANCY_NAME,
});

export const cloudgate = createCloudgateClient({
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,
  environment: import.meta.env.VITE_ENVIRONMENT,
  headers: () => auth.authHeader(),
});

await auth.init(); // restore a session or consume the hosted-login callback
```

The same helpers work with Angular, Vue and plain JavaScript. Supply configuration
through your framework's configuration system. Keep API secrets on the server.

### In Node (scripts, servers, cron jobs)

```js
import { createCloudgateClient } from "@cloudgatedevs/cloudgate-client";

const cloudgate = createCloudgateClient({
  baseUrl: process.env.CLOUDGATE_API_URL,
  environment: process.env.CLOUDGATE_ENVIRONMENT,
  apiKey: process.env.CLOUDGATE_API_KEY,
  apiSecret: process.env.CLOUDGATE_API_SECRET,
});

const rows = await cloudgate.get("/api/reports/daily", { params: { date: "2026-07-12" } });
```

## API

### `createCloudgateClient(options) → client`

| Option | Type | Notes |
| --- | --- | --- |
| `baseUrl` | `string` (required) | Gateway origin, e.g. `https://acme.cloudgate.dev` or `http://acme.localhost:44301`. |
| `environment` | `string` | Environment segment (`prod`, `sbx`, …) appended to the origin. Omit to use `baseUrl` as-is. |
| `basePath` | `string` | **Optional** convenience prefix appended after the environment — usually a controller/project path, e.g. `api`. Set it to pin one controller and then call bare routes (`/contact`). **Omit it** (the default) to keep the client general: pass the full path per call, controller included. Never a limit — just a shortcut. |

### One client, any controller (default)

Only `environment` shapes the URL automatically (the `/prod` or `/sbx`
segment). Leave `basePath` unset and pass the full path — controller and
route — on each call, so a single client reaches everything:

```js
const cg = createCloudgateClient({
  baseUrl: "https://acme.api.cloudgate.dev",
  environment: "prod",
  apiKey, apiSecret,
});

await cg.post("/api/contact", body);      // → …/prod/api/contact
await cg.get("/crm/leads", { params });   // → …/prod/crm/leads
await cg.get("/some-project/widgets");    // → …/prod/some-project/widgets
```

Set `basePath: "api"` only if you specifically want to pin one controller and
then call `cg.post("/contact")`.
| `apiKey` | `string` | Omit both key and secret to send unsigned requests. |
| `apiSecret` | `string` | Used for HMAC-SHA512 signing. |
| `timeoutMs` | `number` | Default per-request timeout (default `30000`). |
| `fetch` | `typeof fetch` | Custom fetch implementation (tests, polyfills). |
| `headers` | `object` | Extra headers sent on every request. |

### Client methods

```ts
client.get(path, opts?)            // GET
client.post(path, body?, opts?)    // POST (JSON body)
client.put(path, body?, opts?)     // PUT
client.patch(path, body?, opts?)   // PATCH
client.delete(path, opts?)         // DELETE
client.request(path, opts?)        // anything else
client.signingEnabled              // boolean
client.baseUrl                     // normalised base URL
```

`opts`: `{ params, headers, timeoutMs, raw }` — see `index.d.ts` for full types.

### Responses

Cloudgate sometimes returns workflow results as JSON **strings** (even
double-encoded), and some gateways wrap payloads in `{ result: ... }` or
`{ data: ... }`. The client normalises all of that — you get the actual value.
Pass `{ raw: true }` to skip envelope unwrapping.

### Errors

Non-2xx responses, timeouts and network failures throw a `CloudgateError`:

```js
import { CloudgateError } from "@cloudgatedevs/cloudgate-client";

try {
  await cloudgate.post("/contact", form);
} catch (err) {
  if (err instanceof CloudgateError) {
    console.error(err.status, err.body, err.url);
  }
}
```

## WebSockets (live workflow events)

Cloudgate workflows can push to WebSocket channels (`wss://{host}/ws/{env}/{channel}`).
`createCloudgateWebSockets` supports Basic credentials, an IdP app-user token,
or anonymous access, and reconnects automatically with exponential backoff.
One manager uses one authentication method for all its channels.

**IdP is the default.** In a browser, the SDK finds the session created by
`createCloudgatePlatform` or `createCloudgateAuth` for the same API/gateway origin.
It refreshes the token on connection/reconnection and closes the stream on logout.
Existing calls that pass only `baseUrl`, `environment`, or old Basic credentials now
use the signed-in IdP user; username/password values are ignored unless Basic is
explicitly selected. Enable **IdP User Authentication** on the Cloudgate channel.

```js
const sockets = createCloudgateWebSockets({
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,
  environment: import.meta.env.VITE_CLOUDGATE_API_ENV,
});
```

The platform client already registers its configured `gatewayUrl`. If you create
the auth helper directly and the gateway differs from `idpApiUrl`, pass
`gatewayUrl` to `createCloudgateAuth` too. The SDK does not send an automatically
discovered token to an unrelated origin. With custom auth, multiple sessions on
the same gateway, or Node/SSR, pass `auth: yourAuthManager` or an `accessToken`
callback explicitly. Node never uses a process-wide default user.

| App connection | Client configuration | WebSocket setting in Cloudgate |
| --- | --- | --- |
| App without user login, using channel credentials | `authentication: "basic"`, `username`, `password` | Enable Basic Authentication |
| Signed-in app user | `authentication: "idp"`, `accessToken` | Enable IdP User Authentication |
| Public data stream without login or credentials | `authentication: "anonymous"` | Allow Anonymous |

Basic and IdP can both be enabled on the same Cloudgate channel; each connection
uses one of them. Allow Anonymous makes that channel public.

### Basic authentication — no user login required

Select `authentication: "basic"` for custom apps using channel credentials,
independent of the app user's login. This is required when upgrading from the
previous default:

```bash
# .env
VITE_CLOUDGATE_WS_USER=yourUser
VITE_CLOUDGATE_WS_PASSWORD=yourPassword
```

```js
import { createCloudgateWebSockets } from "@cloudgatedevs/cloudgate-client";

export const sockets = createCloudgateWebSockets({
  authentication: "basic",
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,   // https://acme.cloudgate.dev
  environment: import.meta.env.VITE_ENVIRONMENT,     // sbx | prod
  username: import.meta.env.VITE_CLOUDGATE_WS_USER,
  password: import.meta.env.VITE_CLOUDGATE_WS_PASSWORD,
});

// Multiple channels, same credentials:
const a = sockets.connect("table-session", {
  filter: `"Id":${sessionId}`,               // server-side payload filter
  onMessage: (payload) => refetchSession(),
});
const b = sockets.connect("order-items", {
  filter: `"table_session_id":${sessionId}`,
  onMessage: (payload) => refetchOrders(),
  onStatus: (s) => console.log("order-items:", s),
});

// Later:
sockets.disconnect(a);   // one subscription
sockets.disconnectAll(); // all of them (manager stays usable)
sockets.dispose();       // all of them, permanently
```

Basic credentials in a browser app are visible to its visitors, including when
configured with Vite env variables. Use this mode for streams those visitors
are allowed to receive.

### IdP authentication — use the signed-in app user

Pass the app's existing `createCloudgateAuth` instance through a token callback:

```js
const userSockets = createCloudgateWebSockets({
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,
  environment: import.meta.env.VITE_CLOUDGATE_API_ENV,
  authentication: "idp",
  accessToken: () => auth.ensureAccessToken(),
});

const key = userSockets.connect("orders", {
  onMessage: (payload) => updateOrders(payload),
  onStatus: (status) => console.log(status),
});

// Close user subscriptions when the app signs out. Subscribe again after login.
const stopWatchingAuth = auth.subscribe(session => {
  if (!session) userSockets.disconnectAll();
});
// On app teardown: stopWatchingAuth(); userSockets.dispose();
```

`accessToken` accepts a token string or a synchronous/asynchronous callback.
Prefer the callback: it is read on every reconnect, and `ensureAccessToken()`
refreshes expired or expiring tokens without redirecting to login.
Use an **IdP app-user access token** from the same workspace, not a management
token or refresh token. The WebSocket manager itself never starts a login flow.

The client sends `{"type":"authenticate","token":"…"}` as its first message.
Tokens are never added to the WebSocket URL. The status is `authenticating`
until the server replies with `{"type":"authenticated"}`, then becomes `open`.
The acknowledgement is consumed by the SDK and does not reach `onMessage`.
The server closes an expired-token connection; the reconnect reads a fresh token.
If a token is missing or rejected, retries are bounded by `reconnect.maxAttempts`.
There is no fallback to Basic or anonymous access after an IdP failure.

### Anonymous access — no login or credentials

```js
const publicSockets = createCloudgateWebSockets({
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,
  environment: import.meta.env.VITE_CLOUDGATE_API_ENV,
  authentication: "anonymous",
});
publicSockets.connect("public-updates", {
  onMessage: (payload) => updatePublicStream(payload),
});
```

Explicit Basic or anonymous mode ignores any `accessToken` callback, so neither
depends on a user session. Omitting `authentication` always selects IdP.
A missing session fails without falling back to Basic or anonymous.

Notes:

- Use `wss://` (or an HTTPS base URL) outside local development.
- IdP identifies who may connect to the channel. It does not make its messages
  user-specific; the optional `filter` is not an access-control rule.
- `connectionTimeoutMs` includes token lookup and opening the socket (default
  15 seconds). `authenticationTimeoutMs` bounds the IdP acknowledgement wait
  (default 10 seconds).
- Status values: `connecting`, `authenticating` (IdP only), `open`, `closed`,
  `reconnecting`, `failed`.
- `baseUrl` accepts a **function** when the gateway is only known at runtime
  (e.g. it arrives via a QR code): `createCloudgateWebSockets({ baseUrl: () => getStoreBase(), ... })`.
  The function is re-read on every (re)connect, and connects are skipped
  while it returns `null`.
- If `baseUrl` already ends in `/sbx` or `/prod`, that environment is used
  automatically; an explicit `environment` option overrides it.
- JSON frames are parsed before reaching `onMessage`; non-JSON frames are
  delivered as raw strings.
- Connecting the same channel + filter twice reuses the socket and just
  replaces the handler.
- In Node < 22 pass a `WebSocket` implementation (e.g. the `ws` package):
  `createCloudgateWebSockets({ ..., WebSocket: WS })`.

## Require login (IdP auth)

The package also ships the hosted-login session flow used across Cloudgate
apps. Set `VITE_REQUIRE_LOGIN=true` and unauthenticated visitors are redirected
to the IdP login page **before the page loads** — the current URL is passed as
`returnUrl` at redirect time, so there is nothing to configure for it.

```bash
VITE_REQUIRE_LOGIN=true
VITE_IDP_BASE_URL=https://idp.cloudgate.dev
VITE_IDP_TENANCY_NAME=acme     # optional — falls back to ?idp_tenant= or the subdomain
```

```js
// src/services/auth.js — create once, import everywhere
import { createCloudgateAuth } from "@cloudgatedevs/cloudgate-client";

export const auth = createCloudgateAuth({
  idpBaseUrl: import.meta.env.VITE_IDP_BASE_URL,
  tenancyName: import.meta.env.VITE_IDP_TENANCY_NAME,
  requireLogin: import.meta.env.VITE_REQUIRE_LOGIN,
});
```

```js
// src/main.js — gate your framework's startup
import { auth } from "./services/auth.js";
import { startApp } from "./app.js"; // your Angular/Vue/React/plain JavaScript bootstrap

auth.init().then((session) => {
  if (auth.requireLogin && !session) return; // browser is redirecting to login
  startApp();
});
```

`init()` does the whole dance: it consumes the `?access_token=…` /
`?refresh_token=…` params the IdP appends on the way back (and cleans them out
of the address bar), otherwise restores the stored session from
`localStorage`, silently refreshes an expired token via
`POST {idpApiUrl}/api/idp/{tenant}/Refresh`, and only then — when
`requireLogin` is on and no session could be established — redirects to
`{idpBaseUrl}/idp/{tenant}/login?returnUrl={current page}`.

After boot:

```js
auth.isAuthenticated();  // boolean
auth.getUser();          // { id, displayName, email, claims } from the JWT
auth.getAccessToken();   // valid token or null
auth.logout();           // clear session, revoke its IdP family, and redirect to login
```

`logout()` clears local credentials synchronously and sends a navigation-safe request to
`POST /api/idp/{tenancyName}/Logout`. Its promise resolves to `false` if remote revocation
could not be confirmed (for example, while offline). Use `await auth.logout({ redirectToLogin: false })`
when the application needs to show that result. The backend must include the IdP session-family update;
older SDK releases only clear local credentials. No API credentials or provider tokens are logged.

To send the user's bearer token on gateway calls, pass headers as a function —
it's evaluated per request, so it always uses the current token:

```js
const cloudgate = createCloudgateClient({
  baseUrl: import.meta.env.VITE_CLOUDGATE_API_URL,
  environment: import.meta.env.VITE_ENVIRONMENT,
  headers: () => auth.authHeader(), // Authorization: Bearer … when signed in
});
```

## Tests

```bash
npm test
```

Runs `node --test`: spins up a local mock gateway that **verifies the HMAC
signature server-side**, plus coverage for query-param signing, envelope
unwrapping, error mapping and unsigned mode.

## Publishing (maintainers)

```bash
npm login            # as a member of the @cloudgatedevs org
npm publish          # publishConfig.access is already "public"
```

## License

MIT © Cloudgate Devs

## Optional app and business SDKs

This package stays dependency-free and framework-independent. Use `@cloudgatedevs/cloudgate-app` for native platform APIs and optional owner controls, agents and AI building without a business shell or theme. Use `@cloudgatedevs/cloudgate-client-react` for the business back office and widgets. Both build on this core; templates are optional. Inspect the installed versions and exports before integrating.
