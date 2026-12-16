// VāgVis — itinéraires réels (bus, train, marche) via ResRobot / Trafiklab
// Appel : /api/trip?fromLat=..&fromLng=..&toLat=..&toLng=..
// La clé se range dans Netlify (variable d'environnement RESROBOT_KEY), jamais dans le code.

export const config = { path: '/api/trip' };

function parseIso(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/i);
  if (!m) return 0;
  return parseInt(m[1] || '0', 10) * 60 + parseInt(m[2] || '0', 10) + Math.round(parseInt(m[3] || '0', 10) / 60);
}

function toMs(date, time) {
  if (!date || !time) return NaN;
  return new Date(`${date}T${time}`).getTime();
}

// Si le « nom » du lieu n'est que des coordonnées (ex. 55.6095, 13.0007), on met un mot lisible
function nomLieu(n, defaut) {
  const t = String(n || '').trim();
  return /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(t) ? defaut : t;
}

// ----- Tracé et arrêts d'un tronçon (ResRobot : poly=1 et passlist=1) -----
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

// Accepte plusieurs formes : [lon,lat,lon,lat,…] · [{x,y}] · [{lat,lon}] · [[lon,lat],…] · { crd: … }
export function parsePolyline(poly) {
  if (!poly) return [];
  let crd = poly.crd || poly.coordinates || poly.coords || poly;
  if (!Array.isArray(crd)) return [];
  const pts = [];
  if (crd.length && typeof crd[0] === 'number') {
    for (let i = 0; i + 1 < crd.length; i += 2) pts.push([crd[i], crd[i + 1]]);
  } else {
    for (const c of crd) {
      if (Array.isArray(c)) pts.push([num(c[0]), num(c[1])]);
      else if (c && typeof c === 'object') {
        const a = num(c.x !== undefined ? c.x : (c.lon !== undefined ? c.lon : c.lng));
        const b = num(c.y !== undefined ? c.y : c.lat);
        pts.push([a, b]);
      }
    }
  }
  let ok = pts.filter((q) => q[0] !== null && q[1] !== null);
  if (!ok.length) return [];
  // Certaines API donnent des micro-degrés (ex. 13023690) : on remet des degrés
  if (Math.max(...ok.slice(0, 20).map((q) => Math.abs(q[0]))) > 1000) ok = ok.map((q) => [q[0] / 1e6, q[1] / 1e6]);
  // Suède : latitude > 40, longitude < 40 → on remet toujours [latitude, longitude]
  const latFirst = Math.abs(ok[0][0]) > 40;
  let out = ok.map((q) => (latFirst ? [q[0], q[1]] : [q[1], q[0]]));
  // On garde au plus ~150 points par tronçon pour rester léger
  if (out.length > 150) {
    const step = Math.ceil(out.length / 150);
    out = out.filter((_, i) => i % step === 0 || i === out.length - 1);
  }
  return out;
}

function parseStops(leg) {
  const raw = leg.Stops && (leg.Stops.Stop || leg.Stops);
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.slice(0, 60).map((s) => ({
    name: s.name || '',
    lat: num(s.lat),
    lng: num(s.lon !== undefined ? s.lon : s.lng),
    dep: hhmm(s.depTime || s.dep || s.time || ''),
    arr: hhmm(s.arrTime || s.arr || s.time || '')
  })).filter((s) => s.name);
}

function hhmm(t) {
  return typeof t === 'string' ? t.slice(0, 5) : '';
}

function product(leg) {
  const p = leg.Product;
  if (Array.isArray(p)) return p[0] || {};
  return p || {};
}

function legKind(leg) {
  const t = String(leg.type || '').toUpperCase();
  if (t !== 'JNY') return 'walk'; // WALK, TRSF (changement à pied), etc.
  const p = product(leg);
  const txt = `${leg.name || ''} ${p.name || ''} ${p.catOutL || ''} ${p.catOut || ''}`.toLowerCase();
  if (/tåg|tag\b|train|pendel|öresund|oresund|pågatåg|pagatag|jnt/.test(txt)) return 'train';
  return 'bus';
}

function legLabel(leg, kind) {
  const p = product(leg);
  let name = String(leg.name || p.name || '').trim();
  name = name.replace(/^.*? - /, '');                    // « Länstrafik - Buss 8 » -> « Buss 8 »
  name = name.replace(/^(Länstrafik|Regional)\s+/i, '');  // « Länstrafik buss 2 » -> « buss 2 »
  name = name.replace(/^buss\b/i, 'Bus').replace(/^tåg\b/i, 'Tåg').trim();
  if (!name) name = kind === 'train' ? 'Train' : 'Bus';
  return name.slice(0, 28);
}

export function mapTrips(data) {
  const raw = data.Trip || data.trip || [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.slice(0, 6).map((trip, idx) => {
    const legRaw = (trip.LegList && trip.LegList.Leg) || [];
    const legs = Array.isArray(legRaw) ? legRaw : [legRaw];
    let walking = 0;
    const modes = new Set();
    const pills = [];
    const steps = [];
    const outLegs = [];
    legs.forEach((leg) => {
      const kind = legKind(leg);
      modes.add(kind);
      const o = { ...(leg.Origin || {}) };
      const d = { ...(leg.Destination || {}) };
      o.name = nomLieu(o.name, 'Départ');
      d.name = nomLieu(d.name, 'Destination');
      let mins = parseIso(leg.duration);
      if (!mins) {
        const a = toMs(o.date, o.time), b = toMs(d.date || o.date, d.time);
        if (Number.isFinite(a) && Number.isFinite(b)) mins = Math.max(1, Math.round((b - a) / 60000));
      }
      if (!mins) mins = 1;
      const label = kind === 'walk' ? `${mins} min` : legLabel(leg, kind);
      if (kind === 'walk') {
        walking += mins;
        if (mins >= 2) pills.push({ type: 'walk', label });
      } else {
        pills.push({ type: kind, label });
      }
      steps.push({
        type: kind,
        instruction: kind === 'walk' ? `Marchez vers ${d.name || "l'arrêt"}` : `${label} → ${d.name || ''}`.trim(),
        duration: mins, time: hhmm(o.time), arrive: hhmm(d.time), from: o.name || '', to: d.name || ''
      });
      outLegs.push({
        type: kind, label, from: o.name || '', to: d.name || '',
        dep: hhmm(o.time), arr: hhmm(d.time), direction: leg.direction || '', minutes: mins,
        fromLat: num(o.lat), fromLng: num(o.lon !== undefined ? o.lon : o.lng),
        toLat: num(d.lat), toLng: num(d.lon !== undefined ? d.lon : d.lng),
        polyline: parsePolyline(leg.Polyline || leg.polyline),
        stops: kind === 'walk' ? [] : parseStops(leg)
      });
    });
    const first = (legs[0] && legs[0].Origin) || {};
    const last = (legs[legs.length - 1] && legs[legs.length - 1].Destination) || {};
    let duration = parseIso(trip.duration);
    if (!duration) {
      const a = toMs(first.date, first.time), b = toMs(last.date || first.date, last.time);
      duration = Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.round((b - a) / 60000)) : steps.reduce((s, x) => s + x.duration, 0);
    }
    const transit = outLegs.filter((l) => l.type !== 'walk');
    const hasTransit = transit.length > 0;
    return {
      id: idx + 1,
      source: 'resrobot',
      modes: [...modes],
      duration,
      price: hasTransit ? '25–34 kr' : 'Gratuit',
      walking,
      transfers: Math.max(0, transit.length - 1),
      pills: pills.length ? pills : [{ type: 'walk', label: 'Marche' }],
      steps,
      legs: outLegs,
      departure: hhmm(first.time),
      arrival: hhmm(last.time),
      firstTransit: hasTransit ? { from: transit[0].from, dep: transit[0].dep, label: transit[0].label, direction: transit[0].direction } : null
    };
  });
}

export default async (req) => {
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });

  // La clé peut avoir été rangée sous l'un de ces noms dans Netlify (variables d'environnement)
  const KEY_NAMES = ['RESROBOT_KEY', 'RESROBOT_API_KEY', 'TRAFIKLAB_RESROBOT_KEY', 'TRAFIKLAB_KEY'];
  let key = '';
  for (const name of KEY_NAMES) {
    try { key = (globalThis.Netlify && Netlify.env && Netlify.env.get(name)) || ''; } catch (_) {}
    if (!key && typeof process !== 'undefined' && process.env) key = process.env[name] || '';
    if (key) break;
  }
  if (!key) {
    return json({ ok: false, code: 'NO_KEY', error: 'Clé ResRobot absente', message: 'Variable RESROBOT_KEY non configurée sur Netlify (ou nom différent)', routes: [] }, 503);
  }

  const sp = new URL(req.url).searchParams;
  const [fromLat, fromLng, toLat, toLng] = ['fromLat', 'fromLng', 'toLat', 'toLng'].map((k) => Number(sp.get(k)));
  if (![fromLat, fromLng, toLat, toLng].every(Number.isFinite)) {
    return json({ ok: false, code: 'BAD_COORDS', error: 'Coordonnées invalides', message: 'fromLat, fromLng, toLat, toLng requis', routes: [] }, 400);
  }

  const q = new URLSearchParams({
    format: 'json',
    accessId: key,
    originCoordLat: String(fromLat),
    originCoordLong: String(fromLng),
    destCoordLat: String(toLat),
    destCoordLong: String(toLng),
    numF: '5',
    poly: '1',
    passlist: '1'
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(`https://api.resrobot.se/v2.1/trip?${q.toString()}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'VagVis/1.2' },
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (res.status === 401 || res.status === 403) {
      return json({ ok: false, code: 'AUTH', error: 'Clé refusée', message: 'Clé ResRobot invalide ou non autorisée', routes: [] }, 502);
    }
    if (res.status === 429) {
      return json({ ok: false, code: 'RATE_LIMIT', error: 'Quota dépassé', message: 'Quota Trafiklab dépassé, réessaie plus tard', routes: [] }, 429);
    }
    if (!res.ok) {
      return json({ ok: false, code: 'UPSTREAM', error: `HTTP ${res.status}`, message: 'ResRobot est indisponible', routes: [] }, 502);
    }
    const data = await res.json();
    if (data && data.errorCode) {
      return json({ ok: false, code: 'RESROBOT_' + data.errorCode, error: String(data.errorText || data.errorCode).split(key).join('***'), message: 'ResRobot a refusé la requête', routes: [] }, 502);
    }
    // Diagnostic : /api/trip?...&raw=1 montre la structure brute du 1er trajet (sans la clé)
    if (sp.get('raw') === '1') {
      const first = (data.Trip && (Array.isArray(data.Trip) ? data.Trip[0] : data.Trip)) || null;
      const txt = JSON.stringify(first, null, 1).split(key).join('***');
      return json({ ok: true, raw: true, cles: Object.keys(data || {}), apercu: txt.slice(0, 9000) });
    }
    const routes = mapTrips(data);
    if (!routes.length) {
      return json({ ok: false, code: 'NO_TRIPS', error: 'Aucun trajet', message: 'Aucun itinéraire trouvé', routes: [] }, 404);
    }
    return json({ ok: true, source: 'resrobot', count: routes.length, routes, attribution: 'Données : Trafiklab.se (ResRobot)' });
  } catch (e) {
    clearTimeout(timer);
    const aborted = e && e.name === 'AbortError';
    // Sécurité : on n'affiche jamais la clé, même si un message d'erreur la contenait
    const safeMsg = String((e && e.message) || e).split(key).join('***');
    return json({ ok: false, code: aborted ? 'TIMEOUT' : 'NETWORK', error: safeMsg, message: 'ResRobot ne répond pas', routes: [] }, 504);
  }
};
