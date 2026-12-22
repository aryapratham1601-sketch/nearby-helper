import 'dotenv/config';
import express from 'express';

const API = process.env.MAPPLS_API || 'https://api.mappls.world';
const KEY = process.env.MAPPLS_KEY || process.env.VITE_MAPPLS_KEY;
const PORT = Number(process.env.PORT || 3001);

if (!KEY || KEY === 'YOUR_KEY') {
  console.warn('[warn] No MAPPLS_KEY (or VITE_MAPPLS_KEY) set in .env. API calls will fail.');
}

// Categories per mode. Keys come from GET /v1/categories.
const MODES = {
  lost: {
    label: 'Lost? Help nearby',
    groups: [
      { key: 'transit.rail', title: 'Railway stations', colour: '#1565c0' },
      { key: 'transit.metro', title: 'Metro stations', colour: '#6a1b9a' },
      { key: 'transit.bus_station', title: 'Bus stations', colour: '#2e7d32' },
      { key: 'worship.temple', title: 'Temples', colour: '#ef6c00' },
      { key: 'civic.police', title: 'Police stations', colour: '#c62828' },
    ],
    radius: 5000,
    primaryProfile: 'walk',
    isochroneMinutes: [5, 10, 15],
    // Targets for public-transport journeys from the last known point.
    transitTargets: ['transit.rail', 'transit.metro', 'civic.police', 'worship.temple'],
  },
  food: {
    label: 'Food and cafes',
    groups: [
      { key: 'food.restaurant', title: 'Restaurants', colour: '#d84315' },
      { key: 'food.cafe', title: 'Cafes', colour: '#6d4c41' },
      { key: 'food.fast_food', title: 'Fast food', colour: '#f9a825' },
      { key: 'food.sweets', title: 'Sweets and bakery', colour: '#ad1457' },
      { key: 'food.bar', title: 'Bars and pubs', colour: '#37474f' },
    ],
    radius: 2000,
    primaryProfile: 'walk',
    isochroneMinutes: [5, 10, 15],
    transitTargets: [],
  },
};

const LIMIT_PER_GROUP = 5;
const MAX_ANALYSIS_PLACES = 25;
const WALK_ROUTE_PER_GROUP = 2; // exact walking routes for the nearest places of each group
const GAP_WALK_S = 15 * 60; // a category with nothing this close on foot is flagged
const TRANSIT_STOP_RADIUS = 2000;
const TRANSIT_STOPS_TO_CHECK = 2;

// Walking-time buckets for the histogram (seconds).
const WALK_BUCKETS = [
  { label: '0-5 min', max: 5 * 60 },
  { label: '5-10 min', max: 10 * 60 },
  { label: '10-15 min', max: 15 * 60 },
  { label: '15-30 min', max: 30 * 60 },
  { label: '30+ min', max: Infinity },
];

// ---------- Mappls API helpers ----------
async function mapplsRequest(method, path, { params = {}, body } = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const headers = { 'X-Mappls-Key': KEY, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `Mappls API ${res.status}`);
    err.status = res.status;
    err.code = data?.error?.code || data?.code;
    throw err;
  }
  return data;
}
const mapplsGet = (path, params) => mapplsRequest('GET', path, { params });
const mapplsPost = (path, body) => mapplsRequest('POST', path, { body });

// Run a call; on failure return the fallback and remember why, so one failing feature never breaks the page.
async function safe(fn, fallback, errors, key) {
  try {
    return await fn();
  } catch (e) {
    if (errors && key) errors[key] = e.message;
    return fallback;
  }
}

// ---------- Input parsing ----------
const COORD_RE = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const GOOGLE_HOSTS = ['google.com', 'google.co.in', 'goo.gl', 'maps.app.goo.gl', 'maps.google.com'];

function validCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function isGoogleHost(hostname) {
  return GOOGLE_HOSTS.some((h) => hostname === h || hostname.endsWith('.' + h));
}

// Follow redirects for Google short links. Only Google hosts are followed.
async function expandShortLink(urlStr) {
  let current = urlStr;
  for (let i = 0; i < 6; i++) {
    const u = new URL(current);
    if (!isGoogleHost(u.hostname)) throw badRequest('Only Google Maps links are accepted.');
    const res = await fetch(current, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }
    return current;
  }
  throw badRequest('Too many redirects while opening the link.');
}

// Pull coordinates and a name out of a Google Maps URL.
function parseGoogleUrl(urlStr) {
  const u = new URL(urlStr);
  const decoded = decodeURIComponent(u.pathname + u.search);
  let lat = null;
  let lng = null;
  let name = null;

  // /place/Name/@lat,lng,zoom  or  /@lat,lng,zoom
  const m = decoded.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m) {
    lat = parseFloat(m[1]);
    lng = parseFloat(m[2]);
  }

  // data=...!3d<lat>!4d<lng>  (exact place pin)
  const pin = urlStr.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (pin) {
    lat = parseFloat(pin[1]);
    lng = parseFloat(pin[2]);
  }

  // ?q=lat,lng  or  ?ll=lat,lng
  if (lat === null) {
    const q = u.searchParams.get('q') || u.searchParams.get('ll') || u.searchParams.get('query');
    const qm = q && q.match(/^\s*(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)\s*$/);
    if (qm) {
      lat = parseFloat(qm[1]);
      lng = parseFloat(qm[2]);
    }
  }

  const pl = decoded.match(/\/place\/([^/@]+)/);
  if (pl) name = pl[1].replace(/\+/g, ' ').trim();
  if (!name && u.searchParams.get('q') && lat === null) name = u.searchParams.get('q');

  return { lat, lng, name };
}

async function geocodeText(q, near) {
  const data = await mapplsGet('/v1/geocode', { q, near: near ? `${near.lat},${near.lng}` : undefined, limit: 1 });
  const hit = data.items?.[0];
  if (!hit) return null;
  return { lat: hit.location.lat, lng: hit.location.lng, label: hit.name || q };
}

// Turn whatever the user pasted into a point. `near` biases name searches toward where the user is.
async function resolveInput(raw, near) {
  const input = (raw || '').trim();
  if (!input) throw badRequest('Paste a latitude/longitude, a Google Maps link, or an address.');

  // 1. Plain "lat,lng"
  const c = input.match(COORD_RE);
  if (c) {
    const lat = parseFloat(c[1]);
    const lng = parseFloat(c[2]);
    if (validCoord(lat, lng)) return { lat, lng, source: 'coordinates', label: `${lat.toFixed(5)}, ${lng.toFixed(5)}` };
    throw badRequest('Those coordinates are out of range.');
  }

  // 2. URL
  if (/^https?:\/\//i.test(input)) {
    let u;
    try {
      u = new URL(input);
    } catch {
      throw badRequest('That link is not valid.');
    }
    if (!isGoogleHost(u.hostname)) throw badRequest('Only Google Maps links are supported.');

    const finalUrl = /goo\.gl$/i.test(u.hostname) ? await expandShortLink(input) : input;

    const parsed = parseGoogleUrl(finalUrl);
    if (parsed.lat !== null && validCoord(parsed.lat, parsed.lng)) {
      return {
        lat: parsed.lat,
        lng: parsed.lng,
        source: 'google-link',
        label: parsed.name || `${parsed.lat.toFixed(5)}, ${parsed.lng.toFixed(5)}`,
      };
    }
    if (parsed.name) {
      const g = await geocodeText(parsed.name, near);
      if (g) return { ...g, source: 'google-link-name' };
    }
    throw badRequest('Could not find a location in that link. Try pasting the coordinates instead.');
  }

  // 3. Plain address or place name
  const g = await geocodeText(input, near);
  if (g) return { ...g, source: 'address' };
  throw badRequest('No place found for that address.');
}

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

// ---------- Nearby search ----------
function summarise(p, group) {
  return {
    id: p.id,
    name: p.name,
    category: p.category,
    categoryLabel: p.categoryLabel,
    groupKey: group.key,
    group: group.title,
    colour: group.colour,
    location: p.location,
    distanceM: p.distanceM ?? null,
    address: p.address?.formatted || [p.address?.line, p.address?.locality, p.address?.city].filter(Boolean).join(', '),
    pin: p.pin || null,
    digipin: p.digipin || null,
  };
}

async function nearbyForMode(point, mode, openNow) {
  const cfg = MODES[mode];
  const near = `${point.lat},${point.lng}`;

  return Promise.all(
    cfg.groups.map(async (g) => {
      try {
        const data = await mapplsGet('/v1/search/nearby', {
          near,
          category: g.key,
          radius: cfg.radius,
          limit: LIMIT_PER_GROUP,
          openNow: openNow ? 'true' : undefined,
        });
        return {
          key: g.key,
          title: g.title,
          colour: g.colour,
          items: (data.items || []).map((p) => summarise(p, g)),
        };
      } catch (e) {
        return { key: g.key, title: g.title, colour: g.colour, items: [], error: e.message };
      }
    }),
  );
}

// ---------- Travel times ----------
function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// One matrix call: one origin, all destinations. Uses coordinates, so it is an estimate for walking.
async function matrixTimes(origin, destinations, profile) {
  if (!destinations.length) return { durationsS: [], distancesM: [] };
  const data = await mapplsPost('/v1/matrix', {
    origins: [origin],
    destinations: destinations.map((d) => d.location),
    profile,
  });
  return { durationsS: data.durationsS?.[0] || [], distancesM: data.distancesM?.[0] || [] };
}

// Walking route to a place by its Mappls ID: uses the place's own entrance, so it is more accurate than the matrix.
async function walkRouteToPlace(origin, place) {
  const data = await mapplsPost('/v1/routes', {
    origin,
    destination: { lat: place.location.lat, lng: place.location.lng, placeId: place.id },
    profile: 'walk',
  });
  const r = data.routes?.[0];
  if (!r) return null;
  return { durationS: r.durationS, distanceM: r.distanceM, geometry: typeof r.geometry === 'string' ? r.geometry : null };
}

// ---------- Helper's route to the last known point ----------
async function helperRouteTo(helper, point) {
  if (!helper || !validCoord(Number(helper.lat), Number(helper.lng))) return null;
  const origin = { lat: Number(helper.lat), lng: Number(helper.lng) };
  const destination = { lat: point.lat, lng: point.lng };
  try {
    const [walk, car] = await Promise.all([
      mapplsPost('/v1/routes', { origin, destination, profile: 'walk' }),
      mapplsPost('/v1/routes', { origin, destination, profile: 'car' }).catch(() => null),
    ]);
    const walkRoute = walk.routes?.[0] || null;
    const carRoute = car?.routes?.[0] || null;
    return {
      origin,
      walk: walkRoute,
      carSummary: carRoute ? { distanceM: carRoute.distanceM, durationS: carRoute.durationS } : null,
    };
  } catch (e) {
    return { origin, walk: null, carSummary: null, error: e.message };
  }
}

// ---------- Transit ----------
function summariseDeparture(d) {
  return {
    line: typeof d.line === 'string' ? d.line : d.line?.name ?? null,
    lineColour: d.line?.colour ?? null,
    headsign: d.headsign ?? null,
    platform: d.platform ?? null,
    departsAt: d.departsAt ?? null,
    inMin: d.inMin ?? null,
    status: d.status ?? null,
    live: Boolean(d.live),
    estimated: Boolean(d.estimated),
    delayS: d.delayS ?? null,
    crowding: d.crowding ?? null,
  };
}

async function transitStopsNear(point) {
  const data = await mapplsGet('/v1/transit/stops/nearby', {
    near: `${point.lat},${point.lng}`,
    radius: TRANSIT_STOP_RADIUS,
    limit: 8,
  });
  return (data.items || []).map((s) => ({
    id: s.id,
    name: s.name,
    location: s.location,
    distanceM: s.distanceM ?? null,
    modes: s.modes || [],
    lines: (s.lines || []).map((l) => ({ name: l.name, colour: l.colour, mode: l.mode })),
    stepFree: s.stepFree ?? null,
  }));
}

async function departuresFrom(stopId) {
  const data = await mapplsGet(`/v1/transit/stops/${encodeURIComponent(stopId)}/departures`, { limit: 6 });
  return (data.items || []).map(summariseDeparture);
}

// The fastest journey from the last known point to a target, with its legs.
async function journeyTo(origin, target) {
  const data = await mapplsPost('/v1/transit/plan', {
    origin,
    destination: { lat: target.location.lat, lng: target.location.lng },
  });
  const its = data.itineraries || [];
  if (!its.length) return { target, itinerary: null, reason: data.reason || 'No public transport journey found.' };
  const fastest = its.find((i) => i.label === 'fastest') || [...its].sort((a, b) => a.durationS - b.durationS)[0];
  return {
    target,
    itinerary: {
      label: fastest.label,
      departAt: fastest.departClock?.localTime ?? fastest.departAt,
      arriveAt: fastest.arriveClock?.localTime ?? fastest.arriveAt,
      durationS: fastest.durationS,
      walkM: fastest.walkM ?? null,
      changes: fastest.changes ?? 0,
      estimated: Boolean(fastest.estimated),
      legs: (fastest.legs || []).map((l) => ({
        mode: l.mode,
        instruction: l.instruction || null,
        durationS: l.durationS ?? null,
        distanceM: l.distanceM ?? null,
        from: l.from?.name ?? null,
        to: l.to?.name ?? null,
        geometry: typeof l.geometry === 'string' ? l.geometry : null,
      })),
    },
    alternatives: its.length,
  };
}

// ---------- Stats ----------
function buildStats(groups, places) {
  return groups.map((g) => {
    const mine = places.filter((p) => p.groupKey === g.key);
    const walks = mine.map((p) => p.walkS).filter((v) => v != null);
    const nearestWalkS = walks.length ? Math.min(...walks) : null;
    const within15 = walks.filter((v) => v <= GAP_WALK_S).length;
    let gap = null;
    if (!g.error) {
      if (mine.length === 0) gap = 'none_in_radius';
      else if (within15 === 0) gap = 'none_within_15_min_walk';
    }
    return {
      key: g.key,
      title: g.title,
      colour: g.colour,
      count: mine.length,
      nearestWalkS,
      medianWalkS: median(walks),
      within10MinWalk: walks.filter((v) => v <= 600).length,
      within15MinWalk: within15,
      gap,
      error: g.error || null,
    };
  });
}

function walkHistogram(places) {
  const walks = places.map((p) => p.walkS).filter((v) => v != null);
  let lower = 0;
  return WALK_BUCKETS.map((b) => {
    const count = walks.filter((v) => v >= lower && v < b.max).length;
    lower = b.max;
    return { label: b.label, count };
  });
}

// ---------- Full analysis ----------
async function analyze(point, mode, openNow, helper) {
  const cfg = MODES[mode];
  const errors = {};
  const groups = await nearbyForMode(point, mode, openNow);

  // Flatten and de-duplicate; nearest first, capped for the matrix call.
  const seen = new Set();
  const all = groups
    .flatMap((g) => g.items)
    .filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)))
    .sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity))
    .slice(0, MAX_ANALYSIS_PLACES);

  // 1. Matrix estimates for every place (walk and car).
  const [matrixWalk, matrixCar] = await Promise.all([
    safe(() => matrixTimes(point, all, 'walk'), { durationsS: [], distancesM: [] }, errors, 'matrixWalk'),
    safe(() => matrixTimes(point, all, 'car'), { durationsS: [], distancesM: [] }, errors, 'matrixCar'),
  ]);

  // 2. Exact walking routes for the nearest places in each group.
  const nearestIds = new Set();
  for (const g of groups) {
    g.items
      .map((p) => all.find((a) => a.id === p.id))
      .filter(Boolean)
      .slice(0, WALK_ROUTE_PER_GROUP)
      .forEach((p) => nearestIds.add(p.id));
  }
  const detailed = new Map();
  await Promise.all(
    all
      .filter((p) => nearestIds.has(p.id))
      .map(async (p) => {
        const r = await safe(() => walkRouteToPlace(point, p), null, errors, `route:${p.id}`);
        if (r) detailed.set(p.id, r);
      }),
  );

  const places = all.map((p, j) => {
    const exact = detailed.get(p.id);
    return {
      ...p,
      walkS: exact?.durationS ?? matrixWalk.durationsS[j] ?? null,
      walkM: exact?.distanceM ?? matrixWalk.distancesM[j] ?? null,
      walkGeometry: exact?.geometry ?? null,
      timeSource: exact ? 'route' : matrixWalk.durationsS[j] != null ? 'matrix' : null,
      carS: matrixCar.durationsS[j] ?? null,
      carM: matrixCar.distancesM[j] ?? null,
    };
  });

  // 3. Reach areas (walkable within 5, 10, 15 minutes).
  const isochrone = await safe(
    () => mapplsPost('/v1/isochrone', { origin: point, minutes: cfg.isochroneMinutes, profile: cfg.primaryProfile }),
    null,
    errors,
    'isochrone',
  );

  // 4. Helper's route to the last known point.
  const helperRoute = await helperRouteTo(helper, point);

  // 5. Transit: nearby stops with their next departures, and journeys to the nearest targets.
  const stops = await safe(() => transitStopsNear(point), [], errors, 'transitStops');
  const nearestStops = stops.slice(0, TRANSIT_STOPS_TO_CHECK);
  const boards = await Promise.all(
    nearestStops.map(async (s) => ({
      stop: s,
      departures: await safe(() => departuresFrom(s.id), [], errors, `departures:${s.id}`),
    })),
  );

  const journeyTargets = cfg.transitTargets
    .map((key) => places.filter((p) => p.groupKey === key).sort((a, b) => (a.walkS ?? a.distanceM ?? Infinity) - (b.walkS ?? b.distanceM ?? Infinity))[0])
    .filter(Boolean);
  const journeys = await Promise.all(
    journeyTargets.map((t) => safe(() => journeyTo(point, t), { target: t, itinerary: null, reason: 'Could not plan a journey.' }, errors, `journey:${t.id}`)),
  );

  return {
    mode,
    point,
    radius: cfg.radius,
    groups: groups.map((g) => ({ key: g.key, title: g.title, colour: g.colour, count: g.items.length, error: g.error || null })),
    stats: buildStats(groups, places),
    histogram: walkHistogram(places),
    places,
    isochrone,
    helperRoute,
    transit: { boards, journeys },
    errors,
  };
}

// ---------- Express app ----------
const app = express();
app.use(express.json());

app.get('/api/modes', (_req, res) => {
  res.json(Object.entries(MODES).map(([id, m]) => ({ id, label: m.label, groups: m.groups })));
});

// Great-circle distance in km.
function distanceKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

app.post('/api/resolve', async (req, res, next) => {
  try {
    const nearRaw = req.body?.near;
    const near = nearRaw && validCoord(Number(nearRaw.lat), Number(nearRaw.lng)) ? { lat: Number(nearRaw.lat), lng: Number(nearRaw.lng) } : null;
    const point = await resolveInput(req.body?.input, near);
    let warning = null;
    if (near) {
      const km = distanceKm(near, point);
      if (km > 50) {
        warning = `This result is ${Math.round(km)} km from your location. Check it is the right place, or paste its coordinates or a Google Maps link.`;
      }
    }
    let area = null;
    try {
      const r = await mapplsGet('/v1/reverse', { lat: point.lat, lng: point.lng });
      area = {
        place: r.place?.name || null,
        road: r.road?.name || null,
        locality: r.locality || null,
        city: r.city || null,
        state: r.state || null,
        pincode: r.pincode || null,
      };
    } catch {
      // Reverse lookup is optional; the point still works without it.
    }
    res.json({ point, area, warning });
  } catch (e) {
    next(e);
  }
});

app.post('/api/analyze', async (req, res, next) => {
  try {
    const { lat, lng, mode, openNow, helper } = req.body || {};
    if (!MODES[mode]) throw badRequest('Mode must be "lost" or "food".');
    if (!validCoord(Number(lat), Number(lng))) throw badRequest('Invalid coordinates.');
    const point = { lat: Number(lat), lng: Number(lng) };
    res.json(await analyze(point, mode, Boolean(openNow), helper));
  } catch (e) {
    next(e);
  }
});

// A route from the point to one chosen place, for drawing on the map.
app.post('/api/route', async (req, res, next) => {
  try {
    const { origin, destination, profile } = req.body || {};
    if (!validCoord(Number(origin?.lat), Number(origin?.lng))) throw badRequest('Invalid origin.');
    if (!validCoord(Number(destination?.lat), Number(destination?.lng))) throw badRequest('Invalid destination.');
    const allowed = ['walk', 'car'];
    const data = await mapplsPost('/v1/routes', {
      origin: { lat: Number(origin.lat), lng: Number(origin.lng) },
      destination: {
        lat: Number(destination.lat),
        lng: Number(destination.lng),
        ...(destination.placeId ? { placeId: destination.placeId } : {}),
      },
      profile: allowed.includes(profile) ? profile : 'walk',
    });
    res.json({ routes: data.routes || [] });
  } catch (e) {
    next(e);
  }
});

// Live refresh: next departures for stops already shown in a search (no full re-analysis).
app.post('/api/departures', async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.stopIds)
      ? req.body.stopIds.filter((id) => typeof id === 'string' && id.length > 0 && id.length < 200).slice(0, 8)
      : [];
    const boards = await Promise.all(
      ids.map(async (stopId) => ({
        stopId,
        departures: await departuresFrom(stopId).catch(() => null),
      })),
    );
    res.json({ updatedAt: new Date().toISOString(), boards });
  } catch (e) {
    next(e);
  }
});

// Error handler: always JSON.
app.use((err, _req, res, _next) => {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Something went wrong.', code: err.code || null });
});

app.listen(PORT, () => {
  console.log(`API server on http://localhost:${PORT}`);
});
