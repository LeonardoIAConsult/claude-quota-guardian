// Shared usage fetch + normalize for the Guardian monitor extension.
//
// It calls the SAME endpoint claude.ai's own "Uso" screen uses
// (`/api/organizations/<org>/usage`), authenticated by the user's existing
// session cookies via `credentials: 'include'`. No token is ever read, stored,
// or transmitted -- the extension only needs host permission for claude.ai.
//
// The window model mirrors lib/usage-api.js on the CLI side:
//   - account-wide windows (no scope) BLOCK conceptually -> shown as main bars.
//   - scoped windows (per model, e.g. Fable, or per surface) are advisory.
// Attached to globalThis so both the popup (<script>) and the service worker
// (importScripts) can use it.
(function (root) {
  const CLAUDE = 'https://claude.ai';
  // claude.ai can hang; without a limit the popup spins forever on "Cargando…".
  const FETCH_TIMEOUT_MS = 10000;

  // Texts live in _locales/<lang>/messages.json. In the browser chrome.i18n
  // picks the language; in Node (no `chrome`) the tests hand one language's
  // messages.json to setMessages() and t() reads it, placeholders included.
  let messages = null;

  function setMessages(json) {
    messages = json || null;
  }

  function t(key, ...subs) {
    if (!messages) return chrome.i18n.getMessage(key, subs.map(String));
    const m = messages[key];
    if (!m) return '';
    // Placeholder names ignore case, as in chrome.i18n.
    const named = new Map(Object.entries(m.placeholders || {}).map(([name, p]) => [name.toLowerCase(), p.content]));
    const text = m.message.replace(/\$([\w@]+)\$/g, (all, name) => named.get(name.toLowerCase()) ?? all);
    return text.replace(/\$(\$|\d)/g, (_, n) => (n === '$' ? '$' : subs[n - 1] === undefined ? '' : String(subs[n - 1])));
  }

  function get(url) {
    const opts = { credentials: 'include' };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    return fetch(url, opts);
  }

  function clampPct(x) {
    if (typeof x !== 'number' || !Number.isFinite(x)) return null;
    return Math.max(0, Math.min(100, x));
  }

  // Ordered list of candidate org ids to try: chat-capable orgs first (the ones
  // that carry consumption), then any other org with a uuid. Trying in order and
  // using the first that actually returns usage windows is robust for users in
  // multiple orgs (e.g. a Team org + personal) where the consuming org may not
  // advertise a 'chat' capability.
  async function getOrgIds() {
    const res = await get(`${CLAUDE}/api/organizations`);
    // Only 401/403 mean "signed out"; a 429 or 5xx is Claude failing, and saying
    // "inicia sesión" to someone already signed in sends them the wrong way.
    if (res.status === 401 || res.status === 403) return [];
    if (!res.ok) throw Object.assign(new Error('http'), { reason: 'http-' + res.status });
    const orgs = await res.json();
    if (!Array.isArray(orgs) || !orgs.length) return [];
    const chat = orgs
      .filter((o) => o && o.uuid && Array.isArray(o.capabilities) && o.capabilities.includes('chat'))
      .map((o) => o.uuid);
    const rest = orgs.filter((o) => o && o.uuid).map((o) => o.uuid);
    return [...new Set([...chat, ...rest])];
  }

  // Back-compat single-id helper.
  async function getOrgId() {
    const ids = await getOrgIds().catch(() => []);
    return ids[0] || null;
  }

  function windowsFrom(raw) {
    const windows = [];
    const push = (kind, label, pct, resetAt, blocking, model) => {
      const p = clampPct(pct);
      if (p === null) return;
      windows.push({ kind, label, pct: p, resetAt: resetAt || null, blocking, model: model || null });
    };

    if (raw && Array.isArray(raw.limits) && raw.limits.length) {
      for (const l of raw.limits) {
        if (!l || !l.kind) continue;
        const model = l.scope && l.scope.model && (l.scope.model.display_name || l.scope.model.id);
        const surface = l.scope && l.scope.surface && (l.scope.surface.display_name || l.scope.surface.id);
        const scoped = Boolean(model || surface);
        let label = model || surface || l.kind;
        if (!scoped && l.kind === 'session') label = t('winSession');
        else if (!scoped && l.kind.startsWith('weekly')) label = t('winWeekly');
        push(l.kind, label, l.percent, l.resets_at, !scoped, model);
      }
    }

    // Fallback for a response shape without limits[].
    if (!windows.length && raw) {
      if (raw.five_hour) push('session', t('winSession'), raw.five_hour.utilization, raw.five_hour.resets_at, true);
      if (raw.seven_day) push('weekly_all', t('winWeekly'), raw.seven_day.utilization, raw.seven_day.resets_at, true);
    }
    return windows;
  }

  // Dollar credits (e.g. the cloud-session promo credit) are top-level entries
  // under internal codenames that can change, so they are recognized by SHAPE
  // (positive limit_dollars + numeric used/remaining), never by name. Mirrors
  // creditsFrom() in lib/usage-api.js. Informational only: never in the badge.
  const CREDIT_LABELS = { iguana_necktie: 'creditCloud' };

  function num(x) {
    return typeof x === 'number' && Number.isFinite(x) ? x : null;
  }

  function creditsFrom(raw) {
    if (!raw || typeof raw !== 'object') return [];
    const credits = [];
    for (const [key, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const limit = num(v.limit_dollars);
      if (limit === null || limit <= 0) continue;
      let used = num(v.used_dollars);
      let remaining = num(v.remaining_dollars);
      if (used === null && remaining === null) continue;
      if (used === null) used = limit - remaining;
      if (remaining === null) remaining = limit - used;
      credits.push({
        key,
        label: t(Object.hasOwn(CREDIT_LABELS, key) ? CREDIT_LABELS[key] : 'creditPromo'),
        limit,
        used: Math.max(0, used),
        remaining: Math.max(0, remaining),
        pct: clampPct((used / limit) * 100),
        expiresAt: typeof v.resets_at === 'string' ? v.resets_at : null,
      });
    }
    return credits;
  }

  async function fetchUsage() {
    let ids;
    try {
      ids = await getOrgIds();
    } catch (e) {
      return { ok: false, reason: (e && e.reason) || 'network' };
    }
    if (!ids.length) return { ok: false, reason: 'not-logged-in' };

    // Try each candidate org until one returns real usage windows.
    let lastReason = 'no-windows';
    for (const orgId of ids) {
      let res;
      try {
        res = await get(`${CLAUDE}/api/organizations/${orgId}/usage`);
      } catch {
        lastReason = 'network';
        continue;
      }
      if (res.status === 401 || res.status === 403) { lastReason = 'not-logged-in'; continue; }
      if (!res.ok) { lastReason = 'http-' + res.status; continue; }

      let raw;
      try {
        raw = await res.json();
      } catch {
        lastReason = 'bad-json';
        continue;
      }

      const windows = windowsFrom(raw);
      if (!windows.length) { lastReason = 'no-windows'; continue; }

      const blocking = windows.filter((w) => w.blocking);
      const scoped = windows.filter((w) => !w.blocking);
      // null (not 0) when there is no account-wide window, so the badge can tell
      // "no gating data" apart from a genuine 0%.
      const top = blocking.length ? blocking.reduce((a, b) => (b.pct > a.pct ? b : a)) : null;
      return {
        ok: true, windows, blocking, scoped, credits: creditsFrom(raw),
        topPct: top ? top.pct : null, topKind: top ? top.kind : null, orgId, fetchedAt: Date.now(),
      };
    }
    return { ok: false, reason: lastReason };
  }

  // A window whose reset time already passed no longer holds its old % -- the
  // next reading brings the new one. Showing the old % as current is the lie.
  function isRolledOver(w, now) {
    const at = w && w.resetAt ? Date.parse(w.resetAt) : NaN;
    return Number.isFinite(at) && at <= now;
  }

  function shortTime(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function fmtLeft(iso, now) {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return '';
    const mins = Math.round((at - now) / 60000);
    if (mins <= 0) return t('resetDone');
    if (mins < 60) return t('resetInMin', mins);
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return t('resetInHrMin', hrs, mins % 60);
    return t('resetInDays', Math.round(hrs / 24));
  }

  // The toolbar badge: the % of the most-pressing window, and in the tooltip
  // the whole picture (which window, every %, resets, reading time). Only
  // digits and "%" in the badge: at that size a letter prefix reads as a digit
  // ("S72" looked like "572").
  //   good:  last successful reading (or null if there never was one)
  //   error: reason of the latest failed refresh, null if the latest worked
  // Returns { text, color, title }. Text is at most 4 characters (Chrome's cap): "100%".
  const GREY = '#6b6b6b';

  function badgeFor(good, error, now) {
    const nowMs = now || Date.now();
    if (!good || !good.ok || !Array.isArray(good.blocking) || !good.blocking.length) {
      return { text: error ? '!' : '', color: GREY, title: `Guardian: ${reasonText(error || 'no-windows')}` };
    }
    const live = good.blocking.filter((w) => !isRolledOver(w, nowMs));
    const parts = good.blocking.map((w) => (isRolledOver(w, nowMs)
      ? t('tipRolled', w.label)
      : `${w.label} ${t('pct', Math.round(w.pct))}${w.resetAt ? ` (${fmtLeft(w.resetAt, nowMs)})` : ''}`));
    for (const w of good.scoped || []) parts.push(`${w.label} ${t('pct', Math.round(w.pct))}`);
    const stamp = good.fetchedAt ? t('tipUpdated', shortTime(good.fetchedAt)) : '';
    const stale = error ? ` · ${t('tipStale', reasonText(error))}` : '';
    const top = live.length ? live.reduce((a, b) => (b.pct > a.pct ? b : a)) : null;
    const lead = top ? t('tipLead', top.label) : t('tipAllReset');
    const title = `Guardian (${lead}) · ${parts.join(' · ')}${stamp ? ` · ${stamp}` : ''}${stale}`;
    if (!top) return { text: '…', color: GREY, title };
    const p = Math.max(0, Math.min(100, Math.round(top.pct) || 0));
    const color = error ? GREY : p >= 90 ? '#c0392b' : p >= 70 ? '#e67e22' : '#2d7d46';
    return { text: `${p}%`, color, title };
  }

  // reason -> message key in _locales
  const REASON_TEXT = {
    'not-logged-in': 'reasonNotLoggedIn',
    'network': 'reasonNetwork',
    'no-org': 'reasonNoOrg',
    'no-windows': 'reasonNoWindows',
    'bad-json': 'reasonBadJson',
    'worker-error': 'reasonWorkerError',
  };

  function reasonText(reason) {
    const r = reason || 'unknown';
    if (Object.hasOwn(REASON_TEXT, r)) return t(REASON_TEXT[r]);
    return r.startsWith('http-') ? t('reasonHttp', r.slice(5)) : t('reasonWorkerError');
  }

  root.GuardianUsage = {
    fetchUsage, getOrgId, getOrgIds, windowsFrom, creditsFrom, clampPct,
    isRolledOver, badgeFor, reasonText, fmtLeft, t, setMessages,
  };
})(typeof self !== 'undefined' ? self : globalThis);
