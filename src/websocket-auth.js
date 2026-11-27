// Browser-only discovery. Never share a default user between server requests or
// send an automatically discovered session to an unrelated gateway origin.
const sessions = new WeakMap();

function origin(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
  } catch { return null; }
}

export function registerWebSocketAuth(auth, { storage, apiUrl, gatewayUrl, tenancyName }) {
  if (typeof window === 'undefined') return;
  const origins = new Set([origin(apiUrl), origin(gatewayUrl)].filter(Boolean));
  if (!origins.size) return;
  const entries = sessions.get(window) ?? [];
  // Re-creating the same session helper (including React Strict Mode) replaces
  // its registration. Distinct tenants/storage remain separate and ambiguous
  // matches require an explicit auth option.
  const previous = entries.findIndex(entry => entry.storage === storage && entry.tenancyName() === tenancyName());
  const entry = { auth, storage, origins, tenancyName };
  if (previous >= 0) entries[previous] = entry;
  else entries.push(entry);
  sessions.set(window, entries);
}

export function findWebSocketAuth(url) {
  if (typeof window === 'undefined') return null;
  const target = origin(url);
  if (!target) return null;
  const matches = (sessions.get(window) ?? []).filter(entry => entry.origins.has(target));
  return matches.length === 1 ? matches[0].auth : null;
}
