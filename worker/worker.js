// Family Hub helper — a free Cloudflare Worker.
// Keeps the hub's shared data in sync between devices and reads iCloud
// public calendar links (which web pages are not allowed to read directly).
// Setup: create a Worker, paste this file, then add a KV namespace binding named HUB.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,X-Family',
  'Access-Control-Max-Age': '86400',
};
const DOCS = ['state', 'note', 'apple'];
const APPLE_TTL = 30 * 60 * 1000;

const reply = (body, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

async function nsFor(code) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('familyhub:' + code));
  return [...new Uint8Array(h)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === '/' || url.pathname === '') return reply({ ok: true, app: 'family-hub', kv: !!env.HUB });
    const m = url.pathname.match(/^\/d\/([a-z]+)$/);
    if (!m || !DOCS.includes(m[1])) return reply({ error: 'not found' }, 404);
    if (!env.HUB) return reply({ error: 'KV namespace HUB is not connected to this Worker' }, 500);
    const code = req.headers.get('X-Family') || '';
    if (code.length < 16) return reply({ error: 'missing family code' }, 401);
    const ns = await nsFor(code), doc = m[1], key = ns + ':' + doc;

    if (doc === 'apple') {
      if (req.method !== 'GET') return reply({ error: 'read only' }, 405);
      const cached = await env.HUB.get(key, { type: 'json' });
      const force = url.searchParams.has('fresh');
      if (cached && Date.now() - (cached.at || 0) < (force ? 60000 : APPLE_TTL)) return reply(cached);
      let links = [];
      try {
        const st = await env.HUB.get(ns + ':state', { type: 'json' });
        links = (JSON.parse(st.json).icals || []).filter(u => typeof u === 'string');
      } catch (e) {}
      if (!links.length) return reply({ updated: new Date().toISOString(), events: [], errors: [], at: Date.now() });
      const out = await readCalendars(links);
      out.at = Date.now();
      await env.HUB.put(key, JSON.stringify(out));
      return reply(out);
    }

    if (req.method === 'GET') return reply((await env.HUB.get(key)) || 'null');
    if (req.method === 'PUT') {
      const body = await req.text();
      if (body.length > 20e6) return reply({ error: 'too big' }, 413);
      try { JSON.parse(body); } catch (e) { return reply({ error: 'bad json' }, 400); }
      await env.HUB.put(key, body);
      return reply({ ok: true });
    }
    return reply({ error: 'method' }, 405);
  },
};

// ---------- iCloud calendar reading ----------

const DAY = 86400000;

export async function readCalendars(links, now = Date.now()) {
  const events = [], errors = [];
  for (const raw of links.slice(0, 20)) {
    const u = raw.trim().replace(/^webcals?:\/\//i, 'https://');
    try {
      const h = new URL(u);
      if (h.protocol !== 'https:' || !/(^|\.)icloud\.com$/i.test(h.hostname)) throw new Error('not an iCloud link');
      const r = await fetch(u, { headers: { 'User-Agent': 'FamilyHub/1.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      events.push(...occurrences(await r.text(), now));
    } catch (e) {
      errors.push(u.slice(0, 40) + '…: ' + (e && e.message || e));
    }
  }
  events.sort((a, b) => (a.s || a.d).localeCompare(b.s || b.d));
  const seen = new Set(), uniq = [];
  for (const x of events) { const k = x.t + '|' + x.c + '|' + (x.s || x.d); if (!seen.has(k)) { seen.add(k); uniq.push(x); } }
  return { updated: new Date(now).toISOString(), events: uniq.slice(0, 3000), errors };
}

function unfold(text) {
  const out = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if ((line[0] === ' ' || line[0] === '\t') && out.length) out[out.length - 1] += line.slice(1);
    else if (line) out.push(line);
  }
  return out;
}
function parseLine(line) {
  const m = line.match(/^([^:;]+)((?:;[^:]*)?):(.*)$/);
  if (!m) return [null, {}, ''];
  const p = {};
  for (const s of m[2].split(';').slice(1)) { const i = s.indexOf('='); if (i > 0) p[s.slice(0, i).toUpperCase()] = s.slice(i + 1).replace(/^"|"$/g, ''); }
  return [m[1].toUpperCase(), p, m[3]];
}
const unesc = s => s.replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\').trim();

function validTz(z) { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch (e) { return null; } }
const fmtCache = {};
function tzOffset(ms, tz) { // ms of wall clock minus UTC, at instant ms
  if (tz === 'UTC') return 0;
  const f = fmtCache[tz] || (fmtCache[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const p = {}; for (const x of f.formatToParts(new Date(ms))) p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
function wallToUtc(w, tz) { // w = naive ms (wall clock as if UTC)
  let t = w - tzOffset(w, tz);
  t = w - tzOffset(t, tz);
  return t;
}

// returns {w: naive wall ms, allday, utc: bool(Z)}
function toDt(val, p) {
  val = val.trim();
  if (p.VALUE === 'DATE' || /^\d{8}$/.test(val)) return { w: Date.UTC(+val.slice(0, 4), +val.slice(4, 6) - 1, +val.slice(6, 8)), allday: true };
  const w = Date.UTC(+val.slice(0, 4), +val.slice(4, 6) - 1, +val.slice(6, 8), +val.slice(9, 11) || 0, +val.slice(11, 13) || 0, +val.slice(13, 15) || 0);
  return { w, allday: false, z: val.endsWith('Z'), tz: p.TZID };
}

function durMs(s) {
  const m = s.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [w, d, h, mi, se] = m.slice(2).map(x => +x || 0);
  const t = ((w * 7 + d) * 24 * 3600 + h * 3600 + mi * 60 + se) * 1000;
  return m[1] === '-' ? -t : t;
}

function parseIcs(text) {
  let cal = 'iCloud', deftz = 'UTC', cur = null;
  const evs = [];
  for (const line of unfold(text)) {
    const [name, p, val] = parseLine(line);
    if (!name) continue;
    if (name === 'X-WR-CALNAME' && !cur) cal = unesc(val) || cal;
    else if (name === 'X-WR-TIMEZONE' && !cur) deftz = validTz(val.trim()) || deftz;
    else if (name === 'BEGIN' && val.toUpperCase() === 'VEVENT') cur = { ex: [], rdate: [] };
    else if (name === 'END' && val.toUpperCase() === 'VEVENT') { if (cur) evs.push(cur); cur = null; }
    else if (cur) {
      if (['DTSTART', 'DTEND', 'RECURRENCE-ID'].includes(name)) cur[name] = [val, p];
      else if (name === 'EXDATE') for (const v of val.split(',')) cur.ex.push([v, p]);
      else if (name === 'RDATE' && p.VALUE !== 'PERIOD') for (const v of val.split(',')) cur.rdate.push([v, p]);
      else if (['SUMMARY', 'RRULE', 'UID', 'STATUS', 'DURATION'].includes(name)) cur[name] = val;
    }
  }
  return { cal, deftz, evs };
}

const WD = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const dim = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

// Expand an RRULE over naive wall-clock ms. Calls emit(w) in order; emit returns false to stop.
function expand(rule, base, emit) {
  const r = {};
  for (const part of rule.split(';')) { const i = part.indexOf('='); if (i > 0) r[part.slice(0, i).toUpperCase()] = part.slice(i + 1); }
  const freq = r.FREQ, iv = Math.max(1, +r.INTERVAL || 1), count = r.COUNT ? +r.COUNT : Infinity;
  const tod = base - Math.floor(base / DAY) * DAY;
  const bd = new Date(base), by = bd.getUTCFullYear(), bm = bd.getUTCMonth(), bdd = bd.getUTCDate();
  const byday = r.BYDAY ? r.BYDAY.split(',').map(s => { const m = s.match(/^([+-]?\d+)?([A-Z]{2})$/); return m ? { n: m[1] ? +m[1] : 0, wd: WD[m[2]] } : null; }).filter(x => x && x.wd != null) : null;
  const bymd = r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map(Number).filter(Boolean) : null;
  const bymon = r.BYMONTH ? r.BYMONTH.split(',').map(n => +n - 1) : null;
  const setpos = r.BYSETPOS ? r.BYSETPOS.split(',').map(Number) : null;
  const wkst = WD[r.WKST] ?? 1;
  let n = 0;
  const inMonth = (y, m) => {
    const out = [], last = dim(y, m);
    if (byday) {
      for (const b of byday) {
        const days = [];
        for (let d = 1; d <= last; d++) if (new Date(Date.UTC(y, m, d)).getUTCDay() === b.wd) days.push(d);
        if (!b.n) out.push(...days); else { const d = b.n > 0 ? days[b.n - 1] : days[days.length + b.n]; if (d) out.push(d); }
      }
      if (bymd) return out.filter(d => bymd.some(x => (x > 0 ? x : last + 1 + x) === d));
    } else if (bymd) { for (const x of bymd) { const d = x > 0 ? x : last + 1 + x; if (d >= 1 && d <= last) out.push(d); } }
    else if (bdd <= last) out.push(bdd);
    return out;
  };
  for (let k = 0; k < 5000; k++) {
    let c = [];
    if (freq === 'DAILY') c = [base + k * iv * DAY];
    else if (freq === 'WEEKLY') {
      const bday = Math.floor(base / DAY), wd = new Date(base).getUTCDay();
      const ws = bday - ((wd - wkst + 7) % 7) + k * iv * 7;
      const days = byday ? byday.map(b => b.wd) : [wd];
      for (const d of days) c.push((ws + ((d - wkst + 7) % 7)) * DAY + tod);
    } else if (freq === 'MONTHLY') {
      const t = bm + k * iv, y = by + Math.floor(t / 12), m = ((t % 12) + 12) % 12;
      if (!bymon || bymon.includes(m)) c = inMonth(y, m).map(d => Date.UTC(y, m, d) + tod);
    } else if (freq === 'YEARLY') {
      const y = by + k * iv;
      for (const m of bymon || [bm]) {
        if (byday || bymd) c.push(...inMonth(y, m).map(d => Date.UTC(y, m, d) + tod));
        else if (bdd <= dim(y, m)) c.push(Date.UTC(y, m, bdd) + tod);
      }
    } else { emit(base); return; }
    c = [...new Set(c)].sort((a, b) => a - b);
    if (setpos) c = setpos.map(p => (p > 0 ? c[p - 1] : c[c.length + p])).filter(x => x != null).sort((a, b) => a - b);
    for (const w of c) {
      if (w < base) continue;
      if (n >= count) return;
      n++;
      if (emit(w, r.UNTIL) === false) return;
    }
  }
}

export function occurrences(text, now = Date.now()) {
  const { cal, deftz, evs } = parseIcs(text);
  const START = now - 7 * DAY, END = now + 120 * DAY;
  const zoneOf = d => (d.z ? 'UTC' : validTz(d.tz) || deftz);
  const utcOf = d => (d.z ? d.w : wallToUtc(d.w, zoneOf(d)));
  const dkey = w => new Date(w).toISOString().slice(0, 10);
  const out = [];
  const overrides = {};
  for (const e of evs) if (e['RECURRENCE-ID'] && e.DTSTART) {
    const rid = toDt(...e['RECURRENCE-ID']);
    overrides[e.UID + '|' + (rid.allday ? dkey(rid.w) : utcOf(rid))] = e;
  }
  const emitOne = (e, d, len) => {
    if ((e.STATUS || '').toUpperCase() === 'CANCELLED') return;
    const t = unesc(e.SUMMARY || '') || '(no title)';
    if (d.allday) {
      const days = Math.max(1, Math.round(len / DAY));
      for (let i = 0; i < days; i++) { const w = d.w + i * DAY; if (w >= START - DAY && w <= END) out.push({ t, c: cal, d: dkey(w) }); }
    } else {
      const s = utcOf(d);
      if (s >= START && s <= END) out.push({ t, c: cal, s: new Date(s).toISOString().replace(/\.\d{3}Z$/, 'Z') });
    }
  };
  for (const e of evs) {
    if (!e.DTSTART || e['RECURRENCE-ID']) continue;
    const st = toDt(...e.DTSTART);
    let len;
    if (e.DTEND) { const en = toDt(...e.DTEND); len = st.allday ? en.w - st.w : utcOf({ ...en, tz: en.tz || st.tz }) - utcOf(st); }
    else if (e.DURATION) len = durMs(e.DURATION);
    else len = st.allday ? DAY : 0;
    if (!e.RRULE && !e.rdate.length) { emitOne(e, st, len); continue; }
    const keyOf = w => (st.allday ? dkey(w) : utcOf({ ...st, w }));
    const ex = new Set();
    for (const [v, p] of e.ex) { try { const x = toDt(v, p); ex.add(x.allday ? dkey(x.w) : utcOf({ ...x, tz: x.tz || st.tz })); } catch (err) {} }
    const occ = [];
    if (e.RRULE) {
      let untilUtc = Infinity;
      const um = e.RRULE.match(/UNTIL=(\d{8})(?:T(\d{6}))?(Z)?/i);
      if (um) {
        if (!um[2]) untilUtc = st.allday ? Date.UTC(+um[1].slice(0, 4), +um[1].slice(4, 6) - 1, +um[1].slice(6, 8)) : wallToUtc(Date.UTC(+um[1].slice(0, 4), +um[1].slice(4, 6) - 1, +um[1].slice(6, 8), 23, 59, 59), zoneOf(st));
        else { const u = toDt(um[1] + 'T' + um[2] + (um[3] || ''), {}); untilUtc = st.allday ? u.w : (u.z ? u.w : wallToUtc(u.w, zoneOf(st))); }
      }
      expand(e.RRULE, st.w, w => {
        const u = st.allday ? w : utcOf({ ...st, w });
        if (u > untilUtc || u > END + DAY) return false;
        occ.push(w);
      });
    }
    for (const [v, p] of e.rdate) { try { occ.push(toDt(v, p).w); } catch (err) {} }
    for (const w of occ) {
      const k = keyOf(w);
      if (ex.has(k)) continue;
      const ov = overrides[e.UID + '|' + k];
      if (ov) {
        const s2 = toDt(...ov.DTSTART);
        const l2 = ov.DTEND ? (s2.allday ? toDt(...ov.DTEND).w - s2.w : utcOf(toDt(...ov.DTEND)) - utcOf(s2)) : len;
        emitOne({ ...e, SUMMARY: ov.SUMMARY ?? e.SUMMARY, STATUS: ov.STATUS ?? e.STATUS }, s2, l2);
      } else emitOne(e, { ...st, w }, len);
    }
  }
  return out;
}
