import { MapplsMap } from '@mapplsworld/maps-gl';
import '@mapplsworld/maps-gl/style.css';
import './style.css';
import { localPost } from './localApi.js';

const apiKey = import.meta.env.VITE_MAPPLS_KEY;
const apiBase = import.meta.env.VITE_MAPPLS_API || 'https://api.mappls.world';
const staticApi = import.meta.env.VITE_STATIC_API === 'true';

const form = document.getElementById('find-form');
const inputEl = document.getElementById('input');
const helperEl = document.getElementById('helper');
const openNowEl = document.getElementById('open-now');
const useLocBtn = document.getElementById('use-my-location');
const statusEl = document.getElementById('status');
const resultsEl = document.getElementById('results');
const findBtn = document.getElementById('find-btn');
const clearBtn = document.getElementById('clear-btn');
const helpEl = document.getElementById('help');

const setStatus = (msg, isError = false) => {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
};

const setBusy = (busy, label = 'Find') => {
  findBtn.disabled = busy;
  findBtn.textContent = label;
  form.classList.toggle('busy', busy);
};

const map = new MapplsMap('map', {
  apiKey,
  apiBase,
  center: { lat: 28.6139, lng: 77.209 }, // New Delhi until a point is found
  zoom: 13,
});
await map.ready();

let runId = 0;
let current = null; // last analysis result
let sortBy = 'walk';
let animToken = 0; // bumped to cancel a running route animation
let camToken = 0; // bumped to cancel a running walk-through
let lastRoute = []; // points of the route currently drawn, for the walk-through
let boardTimer = null; // live departures refresh
let watchId = null; // live location follow
let followCalc = null; // last helper-route recalculation: { at, loc }
// The user's own position, once read. Used to bias place-name searches toward their city.
let userLoc = null;
let sim = null; // active or finished demo walk
let simToken = 0; // bumped to cancel an async demo start or its animation
let liveReq = 0; // latest onLiveFix request; older responses are ignored

// ---------- Help dialog ----------
const HELP_SEEN_KEY = 'nearbyHelper.helpSeen';
document.getElementById('open-help').addEventListener('click', () => helpEl.showModal());
document.getElementById('close-help').addEventListener('click', () => helpEl.close());
document.getElementById('help-done').addEventListener('click', () => helpEl.close());
helpEl.addEventListener('close', () => {
  try {
    localStorage.setItem(HELP_SEEN_KEY, '1');
  } catch {
    /* storage may be blocked; the guide will simply show again */
  }
});
helpEl.addEventListener('click', (e) => {
  if (e.target === helpEl) helpEl.close();
});

// ---------- Helpers ----------
async function post(path, body) {
  if (staticApi) return localPost(path, body);
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fmtDistance(m) {
  if (m == null) return '-';
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

function fmtTime(s) {
  if (s == null) return '-';
  const mins = Math.round(s / 60);
  if (mins < 1) return '<1 min';
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

const isWalkLeg = (mode) => /walk/i.test(String(mode || ''));

// Encoded polyline -> [{lat, lng}]. Mappls geometry is usually precision 6; fall back to 5 if
// the first point is not plausible for India.
function decodePolyline(str) {
  if (typeof str !== 'string' || !str) return [];
  const decode = (precision) => {
    const f = 10 ** precision;
    const out = [];
    let i = 0;
    let lat = 0;
    let lng = 0;
    while (i < str.length) {
      for (const isLng of [false, true]) {
        let shift = 0;
        let result = 0;
        let b;
        do {
          b = str.charCodeAt(i++) - 63;
          result |= (b & 0x1f) << shift;
          shift += 5;
        } while (b >= 0x20 && i < str.length);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (isLng) lng += d;
        else lat += d;
      }
      out.push({ lat: lat / f, lng: lng / f });
    }
    return out;
  };
  const six = decode(6);
  const plausible = six.length && six[0].lat > 5 && six[0].lat < 40 && six[0].lng > 60 && six[0].lng < 100;
  return plausible ? six : decode(5);
}

// ---------- Helper route ----------
const GAP_TEXT = {
  none_in_radius: 'None within the search area',
  none_within_15_min_walk: 'None within a 15 min walk',
};

function renderHelper(data) {
  const h = data.helperRoute;
  if (!h) return '';
  if (!h.walk) {
    return `<div class="helper-card muted">Helper route unavailable${h.error ? `: ${esc(h.error)}` : ''}.</div>`;
  }
  const car = h.carSummary ? ` · car ${fmtTime(h.carSummary.durationS)}` : '';
  return `
    <div class="helper-card" id="helper-card">
      <strong>Helper to last known point</strong><br/>
      <span id="helper-card-text">walk ${fmtTime(h.walk.durationS)} · ${fmtDistance(h.walk.distanceM)}${car}</span>
    </div>`;
}

// ---------- Charts ----------
const BUCKET_S = [300, 600, 900, 1800]; // 5, 10, 15, 30 minutes
const BUCKET_LABELS = ['0-5 min', '5-10 min', '10-15 min', '15-30 min', '30+ min'];
const bucketIndex = (s) => {
  const i = BUCKET_S.findIndex((b) => s < b);
  return i === -1 ? BUCKET_S.length : i;
};

// Stacked by category, so you can see which kinds of place are close.
function renderStackedHistogram(data) {
  const groups = data.stats.filter((s) => s.count > 0);
  const buckets = BUCKET_LABELS.map(() => ({}));
  for (const p of data.places) {
    if (p.walkS == null) continue;
    const b = buckets[bucketIndex(p.walkS)];
    b[p.groupKey] = (b[p.groupKey] || 0) + 1;
  }
  const totals = buckets.map((b) => Object.values(b).reduce((a, c) => a + c, 0));
  const max = Math.max(1, ...totals);
  return `
    <h4>Places by walking time</h4>
    <div class="hist">
      ${BUCKET_LABELS.map(
        (label, i) => `
        <div class="hist-col" title="${totals[i]} place${totals[i] === 1 ? '' : 's'}, ${label}">
          <div class="hist-count">${totals[i] || ''}</div>
          <div class="hist-bar-wrap">
            <div class="hist-stack" style="height:${(totals[i] / max) * 100}%">
              ${groups
                .filter((g) => buckets[i][g.key])
                .map((g) => `<div class="seg" style="flex:${buckets[i][g.key]};background:${esc(g.colour)}" title="${esc(g.title)}: ${buckets[i][g.key]}"></div>`)
                .join('')}
            </div>
          </div>
          <div class="hist-label">${label}</div>
        </div>`,
      ).join('')}
    </div>
    <div class="legend-row">
      ${groups.map((g) => `<span><span class="dot" style="background:${esc(g.colour)}"></span>${esc(g.title)}</span>`).join('')}
    </div>`;
}

function renderCategoryCards(stats) {
  const live = stats.filter((s) => s.count > 0 || s.gap);
  if (!live.length) return '';
  return `
    <h4>By category</h4>
    <div class="cat-grid">
      ${live
        .map(
          (s) => `
        <div class="cat" style="border-left-color:${esc(s.colour)}">
          <div class="cat-title">${esc(s.title)}</div>
          <div class="cat-count">${s.count}<span> found</span></div>
          <div class="cat-sub">${s.nearestWalkS != null ? `nearest ${fmtTime(s.nearestWalkS)} walk` : 'none nearby'}</div>
          <div class="cat-sub">${s.within10MinWalk} within 10 min</div>
        </div>`,
        )
        .join('')}
    </div>`;
}

function renderWalkVsCar(places) {
  const rows = [...places]
    .filter((p) => p.walkS != null && p.carS != null)
    .sort((a, b) => a.walkS - b.walkS)
    .slice(0, 8);
  if (!rows.length) return '';
  const max = Math.max(...rows.map((p) => Math.max(p.walkS, p.carS)));
  return `
    <h4>Walk vs car (nearest 8)</h4>
    ${rows
      .map(
        (p) => `
      <div class="wc-row" data-route="${esc(p.id)}" title="Show route">
        <div class="wc-name" title="${esc(p.name)}">${esc(p.name)}</div>
        <div class="wc-bars">
          <div class="wc-bar walk" style="width:${(p.walkS / max) * 100}%"></div>
          <div class="wc-bar car" style="width:${(p.carS / max) * 100}%"></div>
        </div>
        <div class="wc-val">${fmtTime(p.walkS)} / ${fmtTime(p.carS)}</div>
      </div>`,
      )
      .join('')}
    <p class="legend"><span class="swatch walk"></span>walk <span class="swatch car"></span>car (car times are estimates from coordinates)</p>`;
}

function renderGaps(stats) {
  const gaps = stats.filter((s) => s.gap);
  if (!gaps.length) return '';
  return `
    <div class="gaps">
      <h4>Gaps</h4>
      ${gaps.map((s) => `<div class="gap"><span class="dot" style="background:${esc(s.colour)}"></span><strong>${esc(s.title)}:</strong> ${esc(GAP_TEXT[s.gap] || s.gap)}</div>`).join('')}
    </div>`;
}

function renderAnalytics(data) {
  const stats = data.stats;
  const total = stats.reduce((n, s) => n + s.count, 0);
  const walkable = stats.reduce((n, s) => n + s.within10MinWalk, 0);
  const nearestAll = stats.map((s) => s.nearestWalkS).filter((v) => v != null);
  const nearest = nearestAll.length ? Math.min(...nearestAll) : null;
  return `
    <section class="analytics">
      <h3>Overview</h3>
      <div class="cards">
        <div class="stat"><div class="stat-value">${total}</div><div class="stat-label">places found</div></div>
        <div class="stat"><div class="stat-value">${nearest != null ? fmtTime(nearest) : '-'}</div><div class="stat-label">nearest, on foot</div></div>
        <div class="stat"><div class="stat-value">${walkable}</div><div class="stat-label">within 10 min walk</div></div>
      </div>
      ${renderGaps(stats)}
      ${renderStackedHistogram(data)}
      ${renderCategoryCards(stats)}
      ${renderWalkVsCar(data.places)}
      <p class="legend"><span class="swatch iso"></span>Shaded areas: reachable on foot in 5, 10 and 15 minutes (typical roads).</p>
    </section>`;
}

// ---------- Transit ----------
function legChip(leg) {
  const cls = isWalkLeg(leg.mode) ? 'walk' : 'transit';
  const what = leg.instruction || `${leg.mode || 'leg'}${leg.to ? ` to ${leg.to}` : ''}`;
  return `<div class="leg ${cls}"><span class="leg-mode">${esc(leg.mode || '')}</span> ${esc(what)} ${leg.durationS ? `<span class="muted">(${fmtTime(leg.durationS)})</span>` : ''}</div>`;
}

function renderJourneys(journeys) {
  if (!journeys.length) return '';
  return `
    <h4>Journeys from the last known point</h4>
    ${journeys
      .map((j) => {
        const name = esc(j.target.name || 'Unnamed');
        if (!j.itinerary) {
          return `<div class="journey"><strong>${name}</strong><div class="muted">${esc(j.reason || 'No journey found.')}</div></div>`;
        }
        const it = j.itinerary;
        const walkNote = it.label === 'walk_faster' ? '<div class="note">Walking is faster than public transport here.</div>' : '';
        return `
          <div class="journey" data-journey="${esc(j.target.id)}" title="Click to animate this journey on the map">
            <strong>${name}</strong>
            <div class="meta">${esc(it.label.replace(/_/g, ' '))} · ${fmtTime(it.durationS)} · ${it.changes} change${it.changes === 1 ? '' : 's'}${it.estimated ? ' · estimated' : ''}</div>
            <div class="meta">Depart ${esc(it.departAt || '-')} → arrive ${esc(it.arriveAt || '-')}</div>
            ${walkNote}
            ${it.legs.map(legChip).join('')}
          </div>`;
      })
      .join('')}`;
}

function depsHtml(departures) {
  if (!departures || !departures.length) return '<div class="muted">No departures listed right now.</div>';
  return departures
    .map((d) => {
      const tag = d.live ? 'live' : d.estimated ? 'estimated' : d.status || 'scheduled';
      const when = d.inMin != null ? `in ${d.inMin} min` : d.departsAt ? esc(d.departsAt) : '';
      return `<div class="dep"><span class="dep-line">${esc(d.line || '')}</span> ${esc(d.headsign || '')} <span class="dep-when">${when}</span> <span class="tag ${tag}">${esc(tag)}</span></div>`;
    })
    .join('');
}

function renderBoards(boards) {
  if (!boards.length) return '';
  return `
    <h4>Next departures at nearby stops <span id="boards-updated" class="muted"></span></h4>
    ${boards
      .map((b) => {
        const s = b.stop;
        const lines = (s.lines || []).map((l) => esc(l.name)).join(', ');
        return `
          <div class="stop" data-stop="${esc(s.id)}">
            <div><strong>${esc(s.name)}</strong> <span class="muted">${fmtDistance(s.distanceM)}</span></div>
            <div class="meta">${lines}</div>
            <div class="dep-list">${depsHtml(b.departures)}</div>
          </div>`;
      })
      .join('')}`;
}

// ---------- Place list ----------
function sortedPlaces(places) {
  const key = sortBy === 'walk' ? 'walkS' : 'distanceM';
  return [...places].sort((a, b) => (a[key] ?? Infinity) - (b[key] ?? Infinity));
}

function renderList(data) {
  const places = sortedPlaces(data.places);
  if (!places.length) return '<p class="muted">No places in the list.</p>';

  return places
    .map(
      (p) => `
      <div class="card" data-id="${esc(p.id)}">
        <div class="name"><span class="dot" style="background:${esc(p.colour)}"></span>${esc(p.name || 'Unnamed')}</div>
        <div class="meta">${esc(p.categoryLabel || p.group)}</div>
        <div class="times">
          <span title="${p.timeSource === 'route' ? 'Exact walking route' : 'Estimate'}">walk ${fmtTime(p.walkS)}${p.timeSource === 'matrix' ? '*' : ''}</span>
          <span title="Driving estimate">car ${fmtTime(p.carS)}</span>
          <span>${fmtDistance(p.walkM ?? p.distanceM)}</span>
        </div>
        <div class="addr">${esc(p.address || '')}</div>
      </div>`,
    )
    .join('');
}

// ---------- CSV export ----------
// Cells starting with = + - @ are prefixed so spreadsheets do not run them as formulas.
function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'object') v = JSON.stringify(v);
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(headers.map((h) => csvCell(r[h])).join(','));
  return lines.join('\r\n') + '\r\n';
}

function downloadCsv(filename, text) {
  const blob = new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }); // BOM so Excel reads UTF-8
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const stampForFile = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const minutes = (s) => (s == null ? null : Math.round((s / 60) * 10) / 10);
const rounded = (m) => (m == null ? null : Math.round(m));

function placesCsv(data) {
  const origin = data.point;
  const exportedAt = new Date().toISOString();
  const rows = [...data.places]
    .sort((a, b) => (a.walkS ?? Infinity) - (b.walkS ?? Infinity))
    .map((p) => ({
      exported_at: exportedAt,
      origin_lat: origin.lat,
      origin_lng: origin.lng,
      mode: data.mode,
      group: p.group,
      category: p.categoryLabel,
      name: p.name,
      address: p.address,
      lat: p.location?.lat,
      lng: p.location?.lng,
      walk_min: minutes(p.walkS),
      walk_m: rounded(p.walkM),
      walk_time_source: p.timeSource,
      car_min: minutes(p.carS),
      straight_line_m: rounded(p.distanceM),
      pin: p.pin,
      digipin: p.digipin,
    }));
  const headers = ['exported_at', 'origin_lat', 'origin_lng', 'mode', 'group', 'category', 'name', 'address', 'lat', 'lng', 'walk_min', 'walk_m', 'walk_time_source', 'car_min', 'straight_line_m', 'pin', 'digipin'];
  return toCsv(headers, rows);
}

function transitCsv(data) {
  const rows = [];
  for (const b of data.transit?.boards || []) {
    rows.push({
      kind: 'stop',
      place: b.stop.name,
      detail: (b.stop.lines || []).map((l) => l.name).join('; '),
      distance_m: rounded(b.stop.distanceM),
    });
    for (const d of b.departures) {
      rows.push({
        kind: 'departure',
        place: b.stop.name,
        detail: d.line,
        headsign: d.headsign,
        departs_at: d.departsAt,
        in_min: d.inMin,
        status: d.status,
        live: d.live ? 'yes' : 'no',
        delay_s: d.delayS,
        crowding: d.crowding,
      });
    }
  }
  for (const j of data.transit?.journeys || []) {
    if (!j.itinerary) {
      rows.push({ kind: 'journey', place: j.target.name, status: j.reason || 'no journey found' });
      continue;
    }
    const it = j.itinerary;
    rows.push({
      kind: 'journey',
      place: j.target.name,
      detail: it.label,
      departs_at: it.departAt,
      arrive_at: it.arriveAt,
      duration_min: minutes(it.durationS),
      changes: it.changes,
      estimated: it.estimated ? 'yes' : 'no',
      status: it.legs.map((l) => `${l.mode}${l.instruction ? `: ${l.instruction}` : ''}${l.durationS ? ` (${minutes(l.durationS)} min)` : ''}`).join(' | '),
    });
  }
  const headers = ['kind', 'place', 'detail', 'headsign', 'departs_at', 'in_min', 'arrive_at', 'duration_min', 'changes', 'status', 'live', 'estimated', 'delay_s', 'crowding', 'distance_m'];
  return toCsv(headers, rows);
}

// ---------- Route rendering and animation ----------
// Draw each segment in turn, growing it point by point, with a dot moving along the front.
function animateSegments(segments, { segmentMs = 900 } = {}) {
  const token = ++animToken;
  map.clearShapes('route-anim');
  map.clearMarkers('walk-head');
  const all = segments.flatMap((s) => s.points);
  if (all.length < 2) return;
  lastRoute = all;
  map.fitBounds(all, { padding: 80 });
  map.addMarker({ id: 'walk-head', kind: 'dot', location: all[0], colour: segments[0].colour, title: 'Route' });

  let segIdx = 0;
  let segStart = performance.now();
  const frame = (now) => {
    if (token !== animToken) return; // cancelled by a newer route or Clear
    const seg = segments[segIdx];
    const t = Math.min(1, (now - segStart) / segmentMs);
    const eased = 1 - (1 - t) ** 3;
    const n = Math.max(1, Math.round(eased * (seg.points.length - 1)));
    map.drawLine(`route-anim-${segIdx}`, seg.points.slice(0, n + 1), {
      colour: seg.colour,
      width: seg.width ?? 6,
      opacity: 0.95,
      dotted: Boolean(seg.dotted),
      dashed: Boolean(seg.dashed),
      casing: '#ffffff',
      above: true,
    });
    map.moveMarker('walk-head', seg.points[n]);

    if (t < 1) return requestAnimationFrame(frame);
    if (segIdx < segments.length - 1) {
      segIdx++;
      segStart = performance.now();
    } else {
      map.clearMarkers('walk-head');
      return;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function setRouteInfo(html) {
  const el = document.getElementById('route-info');
  if (el) el.innerHTML = html;
}

function highlightCard(placeId) {
  resultsEl.querySelectorAll('.card').forEach((c) => c.classList.toggle('active', c.dataset.id === placeId));
}

function clearRoute() {
  if (sim) stopSimulation({ quiet: true });
  animToken++;
  camToken++; // stop any walk-through
  map.clearShapes('route-anim');
  map.clearMarkers('walk-head');
  highlightCard(null);
  setRouteInfo('');
}

async function showRouteTo(placeId) {
  const p = current?.places.find((x) => x.id === placeId);
  if (!p) return;
  if (sim) stopSimulation({ quiet: true });
  highlightCard(placeId);

  let geometry = p.walkGeometry;
  let distanceM = p.walkM;
  let durationS = p.walkS;
  if (!geometry) {
    setStatus(`Getting a walking route to ${p.name}...`);
    try {
      const { routes } = await post('/api/route', {
        origin: current.point,
        destination: { ...p.location, placeId: p.id },
        profile: 'walk',
      });
      if (!routes.length) {
        setStatus(`No walking route to ${p.name}.`, true);
        return;
      }
      geometry = routes[0].geometry;
      distanceM = routes[0].distanceM;
      durationS = routes[0].durationS;
    } catch (e) {
      setStatus(`Route failed: ${e.message}`, true);
      return;
    }
  }

  const points = decodePolyline(geometry);
  if (points.length < 2) {
    setStatus(`No walking route to ${p.name}.`, true);
    return;
  }
  animateSegments([{ points, colour: p.colour, width: 6, dotted: true }]);
  setRouteInfo(`
    <div class="route-card">
      <div><strong>Walking to ${esc(p.name)}</strong></div>
      <div class="meta">${fmtDistance(distanceM)} · about ${fmtTime(durationS)} on foot${p.carS != null ? ` · car ${fmtTime(p.carS)}` : ''}</div>
      <button type="button" class="link-btn" data-flythrough="1">Walk-through (3D)</button>
      <button type="button" class="link-btn" data-clear-route="1">Clear route</button>
    </div>`);
  setStatus(`${p.name}: ${fmtDistance(distanceM)}, about ${fmtTime(durationS)} on foot.`);
}

function showJourney(targetId) {
  const j = current?.transit?.journeys?.find((x) => x.target.id === targetId);
  if (!j?.itinerary) return;
  if (sim) stopSimulation({ quiet: true });
  const segments = j.itinerary.legs
    .filter((l) => l.geometry)
    .map((l) => {
      const walk = isWalkLeg(l.mode);
      return { points: decodePolyline(l.geometry), colour: walk ? '#757575' : '#6a1b9a', width: walk ? 4 : 6, dotted: walk, dashed: !walk };
    })
    .filter((s) => s.points.length > 1);
  if (!segments.length) {
    setStatus(`No drawable route for the journey to ${j.target.name}.`, true);
    return;
  }
  animateSegments(segments);
  setRouteInfo(`
    <div class="route-card">
      <div><strong>Journey to ${esc(j.target.name)}</strong></div>
      <div class="meta">${esc(j.itinerary.label.replace(/_/g, ' '))} · ${fmtTime(j.itinerary.durationS)} · ${j.itinerary.changes} change${j.itinerary.changes === 1 ? '' : 's'}</div>
      <div class="meta">Depart ${esc(j.itinerary.departAt || '-')} → arrive ${esc(j.itinerary.arriveAt || '-')}</div>
      <button type="button" class="link-btn" data-flythrough="1">Walk-through (3D)</button>
      <button type="button" class="link-btn" data-clear-route="1">Clear route</button>
    </div>`);
  setStatus(`Journey to ${j.target.name} drawn on the map.`);
}

// Clicking a marker on the map: a place shows its walking route, a journey shows its legs.
map.on('marker-click', ({ id }) => {
  if (!current) return;
  if (id.startsWith('nearby-')) showRouteTo(id.slice('nearby-'.length));
  else if (id.startsWith('journey-')) {
    const idx = Number(id.slice('journey-'.length));
    const j = current.transit?.journeys?.[idx];
    if (j) showJourney(j.target.id);
  }
});

// ---------- Simulated walk (demo) ----------
function renderSimPanel(data) {
  if (!data.places.length) return '';
  const places = [...data.places].sort((a, b) => (a.walkS ?? Infinity) - (b.walkS ?? Infinity));
  const defaultId = places[0]?.id;
  const groups = data.stats.filter((s) => s.count > 0);
  const options = groups
    .map((g) => {
      const items = places.filter((p) => p.groupKey === g.key);
      if (!items.length) return '';
      return `<optgroup label="${esc(g.title)}">${items
        .map((p) => `<option value="${esc(p.id)}"${p.id === defaultId ? ' selected' : ''}>${esc(p.name || 'Unnamed')} - ${fmtTime(p.walkS)} walk${p.timeSource === 'matrix' ? '*' : ''}</option>`)
        .join('')}</optgroup>`;
    })
    .join('');
  return `
    <section class="sim-panel" id="sim-panel" aria-label="Simulated walk demo">
      <div class="sim-head">
        <strong>Demo: simulated walk</strong>
        <span class="sim-badge">Simulated</span>
      </div>
      <p class="sim-note">Moves a demo marker from the last known point to a place along a walking route. Not a real person or live GPS.</p>
      <label class="sim-field">Destination
        <select id="sim-dest">${options}</select>
      </label>
      <div class="sim-row">
        <label class="sim-field">Speed
          <select id="sim-speed">
            <option value="1">1x (real time)</option>
            <option value="5">5x</option>
            <option value="20" selected>20x</option>
            <option value="60">60x</option>
          </select>
        </label>
        <div class="sim-buttons">
          <button type="button" id="sim-start" class="sim-btn primary" data-sim-start="1">Start</button>
          <button type="button" id="sim-pause" class="sim-btn" data-sim-pause="1" hidden>Pause</button>
          <button type="button" id="sim-stop" class="sim-btn" data-sim-stop="1" hidden>Stop</button>
        </div>
      </div>
      <div id="sim-status" class="sim-status" role="status">Ready. Pick a destination and press Start.</div>
    </section>`;
}

// ---------- Results panel ----------
function renderResults(data, area) {
  const where = [area?.place, area?.road, area?.locality, area?.city].filter(Boolean).join(', ');
  const errors = Object.keys(data.errors || {}).length;

  resultsEl.innerHTML = `
    <div class="origin"><strong>Last known point:</strong> ${esc(where || `${data.point.lat.toFixed(5)}, ${data.point.lng.toFixed(5)}`)}</div>
    <div id="route-info"></div>
    ${renderHelper(data)}
    ${renderSimPanel(data)}
    ${data.places.length ? renderAnalytics(data) : ''}
    ${renderJourneys(data.transit?.journeys || [])}
    ${renderBoards(data.transit?.boards || [])}
    <section>
      <div class="list-head">
        <h3>Places</h3>
        <select id="sort-by">
          <option value="walk" ${sortBy === 'walk' ? 'selected' : ''}>Sort by walk time</option>
          <option value="distance" ${sortBy === 'distance' ? 'selected' : ''}>Sort by distance</option>
        </select>
      </div>
      <div id="place-list">${renderList(data)}</div>
      <p class="legend">* walk time estimated from coordinates; others come from exact walking routes. Click a place or a marker on the map to see its route.</p>
    </section>
    ${errors ? `<p class="error-note">Some data could not be loaded (${errors} item${errors === 1 ? '' : 's'}).</p>` : ''}
    <footer class="credit">
      <p>Information only. Check opening hours and routes with the place or local authorities before you travel. This app does not send alerts to anyone, and it does not replace emergency services.</p>
      <p>Map data &copy; <a href="https://mappls.world" target="_blank" rel="noopener">MAPPLS</a></p>
    </footer>`;

  document.getElementById('sort-by').addEventListener('change', (e) => {
    sortBy = e.target.value;
    document.getElementById('place-list').innerHTML = renderList(current);
  });
}

// One delegated listener for everything clickable in the results panel.
resultsEl.addEventListener('click', (e) => {
  if (e.target.closest('[data-sim-start]')) return startSimulation();
  if (e.target.closest('[data-sim-pause]')) return toggleSimPause();
  if (e.target.closest('[data-sim-stop]')) return stopSimulation();
  if (e.target.closest('[data-flythrough]')) return flyThrough(lastRoute);
  if (e.target.closest('[data-clear-route]')) return clearRoute();
  const routeBtn = e.target.closest('[data-route]');
  if (routeBtn) return showRouteTo(routeBtn.dataset.route);
  const journey = e.target.closest('[data-journey]');
  if (journey) return showJourney(journey.dataset.journey);
  const card = e.target.closest('.card');
  if (card) showRouteTo(card.dataset.id);
});

// ---------- Map ----------
function clearMapLayers() {
  animToken++;
  for (const prefix of ['reach-', 'route-', 'transit-', 'sim-']) map.clearShapes(prefix);
  for (const prefix of ['nearby-', 'origin', 'helper', 'journey-', 'walk-head', 'sim-']) map.clearMarkers(prefix);
  map.clearRoutes();
}

function drawMap(data) {
  clearMapLayers();
  map.addMarker({ id: 'origin', kind: 'origin', location: data.point, label: 'You' });

  // Walking routes to the nearest place in each category, in the category colour.
  for (const p of data.places) {
    map.addMarker({
      id: `nearby-${p.id}`,
      kind: 'destination',
      location: p.location,
      colour: p.colour,
      title: `${p.name} (walk ${fmtTime(p.walkS)}) - click for route`,
    });
    if (p.walkGeometry) {
      map.drawLine(`route-${p.id}`, p.walkGeometry, { colour: p.colour, width: 4, opacity: 0.85 });
    }
  }

  // Walkable areas.
  if (data.isochrone?.features?.length) {
    const fills = { 5: '#2e7d32', 10: '#f9a825', 15: '#c62828' };
    for (const f of data.isochrone.features) {
      const min = f.properties?.minutes;
      map.drawPolygon(`reach-${min}`, f, {
        fill: fills[min] || '#1565c0',
        fillOpacity: 0.12,
        stroke: fills[min] || '#1565c0',
        strokeWidth: 1.5,
      });
    }
  }

  // Transit journeys: transit legs dashed purple, walking legs dotted grey.
  (data.transit?.journeys || []).forEach((j, ji) => {
    if (!j.itinerary) return;
    map.addMarker({ id: `journey-${ji}`, kind: 'destination', location: j.target.location, colour: '#6a1b9a', title: `${j.target.name} by transit - click to animate` });
    j.itinerary.legs.forEach((leg, li) => {
      if (!leg.geometry) return;
      const walk = isWalkLeg(leg.mode);
      map.drawLine(`transit-${ji}-${li}`, leg.geometry, {
        colour: walk ? '#757575' : '#6a1b9a',
        width: walk ? 3 : 5,
        dotted: walk,
        dashed: !walk,
        opacity: 0.9,
      });
    });
  });

  // Helper's route to the last known point.
  if (data.helperRoute?.walk) {
    map.addMarker({ id: 'helper', kind: 'origin', location: data.helperRoute.origin, title: 'Helper location' });
    if (data.helperRoute.walk.geometry && typeof data.helperRoute.walk.geometry === 'string') {
      map.drawLine('route-helper', data.helperRoute.walk.geometry, { colour: '#1e88e5', width: 5, dashed: true, opacity: 0.9 });
    }
  }

  const pts = [data.point, ...data.places.map((p) => p.location)];
  if (data.helperRoute?.origin) pts.push(data.helperRoute.origin);
  if (pts.length > 1) map.fitBounds(pts, { padding: 60 });
  else map.flyTo({ center: data.point, zoom: 15 });
}

// ---------- 3D view and walk-through ----------
const tiltBtn = document.getElementById('tilt-btn');
const northBtn = document.getElementById('north-btn');
let tilted = false;

function syncTiltButton(on) {
  tilted = on;
  tiltBtn.setAttribute('aria-pressed', String(on));
  tiltBtn.textContent = on ? '2D view' : '3D view';
}

function setTilt(on) {
  syncTiltButton(on);
  map.easeTo({ pitch: on ? 60 : 0, duration: 600 });
  try {
    map.setTerrain(on, 1.5); // elevation, where the map supports it
  } catch {
    /* terrain not available: tilt still works */
  }
}

tiltBtn.addEventListener('click', () => setTilt(!tilted));
northBtn.addEventListener('click', () => map.easeTo({ bearing: 0, duration: 500 }));

// Compass bearing from a to b, degrees clockwise from north.
function bearingDeg(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dx = (b.lng - a.lng) * Math.cos(rad(a.lat));
  const dy = b.lat - a.lat;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

// Camera follows the route from the start, looking ahead along it, tilted.
function flyThrough(points) {
  if (!points || points.length < 2) return setStatus('Draw a route first, then start the walk-through.', true);
  const token = ++camToken;
  const DURATION_MS = 12000;
  const LOOK_AHEAD = 3;
  syncTiltButton(true);
  map.easeTo({ center: points[0], pitch: 60, zoom: 17, duration: 700 });
  setStatus('Walk-through: press Clear route to stop.');
  setTimeout(() => {
    const start = performance.now();
    const step = (now) => {
      if (token !== camToken) return; // stopped or replaced
      const t = Math.min(1, (now - start) / DURATION_MS);
      const idx = Math.min(points.length - 2, Math.floor(t * (points.length - 1)));
      const a = points[idx];
      const b = points[Math.min(points.length - 1, idx + LOOK_AHEAD)];
      map.jumpTo({ center: a, bearing: bearingDeg(a, b), pitch: 60, zoom: 17 });
      if (t < 1) requestAnimationFrame(step);
      else setStatus('Walk-through finished.');
    };
    requestAnimationFrame(step);
  }, 750);
}

// ---------- Live departures ----------
const BOARD_REFRESH_MS = 45000;

function stopBoardRefresh() {
  if (boardTimer) clearInterval(boardTimer);
  boardTimer = null;
}

function startBoardRefresh() {
  stopBoardRefresh();
  const boards = current?.transit?.boards || [];
  if (!boards.length) return;
  const snapshot = current;
  const ids = boards.map((b) => b.stop.id);
  const stamp = document.getElementById('boards-updated');
  if (stamp) stamp.textContent = 'refreshes every 45 s';
  boardTimer = setInterval(() => refreshBoards(snapshot, ids), BOARD_REFRESH_MS);
}

async function refreshBoards(snapshot, ids) {
  if (snapshot !== current) return stopBoardRefresh(); // a newer search replaced these results
  if (document.hidden) return; // skip while the tab is in the background
  try {
    const { boards, updatedAt } = await post('/api/departures', { stopIds: ids });
    if (snapshot !== current) return;
    for (const b of boards) {
      if (!b.departures) continue; // keep the last times if this stop failed
      const list = resultsEl.querySelector(`.stop[data-stop="${CSS.escape(b.stopId)}"] .dep-list`);
      if (list) list.innerHTML = depsHtml(b.departures);
    }
    const stamp = document.getElementById('boards-updated');
    if (stamp) stamp.textContent = `updated ${new Date(updatedAt).toLocaleTimeString()}`;
  } catch {
    /* keep the last times on screen; the next refresh tries again */
  }
}

// ---------- Live location (the person using the app) ----------
const FOLLOW_MIN_MOVE_M = 25;
const FOLLOW_MIN_GAP_MS = 20000;
const SIM_FOLLOW_MIN_GAP_MS = 4000; // demo walker re-plans more often so the live route is visible

// Good enough for a few hundred metres.
function metresBetween(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const x = (b.lng - a.lng) * Math.cos(rad((a.lat + b.lat) / 2));
  const y = b.lat - a.lat;
  return Math.hypot(x, y) * 111320;
}

function startFollowing() {
  if (!navigator.geolocation || watchId != null) return;
  watchId = navigator.geolocation.watchPosition(
    onLiveFix,
    (err) => {
      stopFollowing();
      setStatus(GEO_ERRORS[err.code] || `Live location stopped: ${err.message}`, true);
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
  );
}

function stopFollowing() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  followCalc = null;
  liveReq++;
}

async function onLiveFix(pos) {
  const req = ++liveReq;
  const simulated = Boolean(sim);
  const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude };
  const moved = userLoc ? metresBetween(userLoc, loc) : Infinity;
  userLoc = loc;
  helperEl.value = `${loc.lat.toFixed(6)},${loc.lng.toFixed(6)}`;
  map.clearMarkers('me');
  map.addMarker({
    id: 'me',
    kind: 'origin',
    location: loc,
    label: simulated ? 'Demo' : undefined,
    title: simulated ? 'Simulated location (demo)' : 'Your location (live)',
  });

  // Re-plan the helper's walk to the last known point, but not on every tiny GPS jitter.
  if (!current) return;
  const now = Date.now();
  const minGap = simulated ? SIM_FOLLOW_MIN_GAP_MS : FOLLOW_MIN_GAP_MS;
  const due = !followCalc || (moved >= FOLLOW_MIN_MOVE_M && now - followCalc.at >= minGap);
  if (!due) return;
  followCalc = { at: now };
  try {
    const { routes } = await post('/api/route', { origin: loc, destination: current.point, profile: 'walk' });
    if (req !== liveReq) return; // stopped, replaced, or a newer fix arrived
    const r = routes[0];
    if (!r) return;
    if (typeof r.geometry === 'string') {
      map.drawLine('route-helper', r.geometry, { colour: '#1e88e5', width: 5, dashed: true, opacity: 0.9 });
    }
    const txt = document.getElementById('helper-card-text');
    if (txt) txt.textContent = `walk ${fmtTime(r.durationS)} · ${fmtDistance(r.distanceM)} (${simulated ? 'simulated' : 'live'})`;
  } catch {
    /* keep the last route on screen */
  }
}

// ---------- Simulated walk (demo) ----------
const SIM_ROUTE_COLOUR = '#00897b';

function setSimStatus(msg, isError = false) {
  const el = document.getElementById('sim-status');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

function pathMetrics(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + metresBetween(points[i - 1], points[i]));
  return { cum, total: cum[cum.length - 1] };
}

function pointAtDistance(points, cum, dist) {
  if (!points.length) return null;
  if (dist <= 0) return points[0];
  const total = cum[cum.length - 1];
  if (dist >= total) return points[points.length - 1];
  let i = 1;
  while (i < cum.length && cum[i] < dist) i++;
  const a = points[i - 1];
  const b = points[i];
  const segLen = cum[i] - cum[i - 1];
  const t = segLen > 0 ? (dist - cum[i - 1]) / segLen : 0;
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

function pathUntil(points, cum, dist, pos) {
  const out = [];
  let i = 0;
  while (i < points.length && cum[i] < dist) {
    out.push(points[i]);
    i++;
  }
  if (pos && (!out.length || metresBetween(out[out.length - 1], pos) > 0.5)) out.push(pos);
  return out;
}

function drawSimProgress(s, dist, pos) {
  map.clearShapes('sim-progress');
  if (dist <= 0) return;
  const pts = pathUntil(s.points, s.cum, dist, pos);
  if (pts.length >= 2) {
    map.drawLine('sim-progress', pts, { colour: SIM_ROUTE_COLOUR, width: 6, opacity: 0.95, casing: '#ffffff', above: true });
  }
}

function simProgressText(s, dist) {
  const frac = s.total > 0 ? Math.min(1, Math.max(0, dist / s.total)) : 0;
  const remaining = Math.max(0, s.total - dist);
  const etaS = Math.max(0, s.durationS * (1 - frac));
  return `${Math.round(frac * 100)}% - ${fmtDistance(remaining)} to go - about ${fmtTime(etaS)} left (simulated)`;
}

function updateSimStatus(s, dist) {
  setSimStatus(simProgressText(s, dist));
}

function updateSimButtons() {
  const start = document.getElementById('sim-start');
  const pause = document.getElementById('sim-pause');
  const stop = document.getElementById('sim-stop');
  if (!start || !pause || !stop) return;
  if (!sim) {
    start.hidden = false;
    start.disabled = false;
    start.textContent = 'Start';
    pause.hidden = true;
    stop.hidden = true;
    return;
  }
  if (sim.finished) {
    start.hidden = false;
    start.disabled = false;
    start.textContent = 'Start again';
    pause.hidden = true;
    stop.hidden = false;
    stop.textContent = 'Stop';
    return;
  }
  start.hidden = true;
  start.disabled = false;
  pause.hidden = false;
  pause.textContent = sim.running ? 'Pause' : 'Resume';
  stop.hidden = false;
  stop.textContent = 'Stop';
}

function resetSimStartButton() {
  const start = document.getElementById('sim-start');
  if (start) {
    start.disabled = false;
    start.textContent = 'Start';
  }
}

function restoreSimInputs(s) {
  if (!s) return;
  if (s.prevHelper !== undefined) helperEl.value = s.prevHelper;
  userLoc = s.prevUserLoc ?? null;
  followCalc = null;
}

function restoreHelperVisuals() {
  map.clearShapes('route-helper');
  if (!current) return;
  const h = current.helperRoute;
  if (h?.walk?.geometry && typeof h.walk.geometry === 'string') {
    map.drawLine('route-helper', h.walk.geometry, { colour: '#1e88e5', width: 5, dashed: true, opacity: 0.9 });
  }
  const card = document.getElementById('helper-card');
  if (card) {
    const html = renderHelper(current);
    if (html) card.outerHTML = html;
  }
}

function emitSimFix(s, dist) {
  const pos = pointAtDistance(s.points, s.cum, dist);
  if (!pos) return;
  s.lastDist = dist;
  s.lastFixAt = performance.now();
  drawSimProgress(s, dist, pos);
  onLiveFix({ coords: { latitude: pos.lat, longitude: pos.lng } });
}

function simFrame(now) {
  const s = sim;
  if (!s || s.finished) return;
  const speedEl = document.getElementById('sim-speed');
  const speed = Math.max(1, Number(speedEl?.value) || 20);
  const dt = Math.min(0.5, Math.max(0, (now - s.lastTs) / 1000));
  s.lastTs = now;
  s.simS = Math.min(s.durationS, s.simS + dt * speed);
  const frac = s.durationS > 0 ? s.simS / s.durationS : 1;
  const dist = frac * s.total;
  if (now - s.lastFixAt >= 400 || frac >= 1) {
    emitSimFix(s, dist);
    updateSimStatus(s, dist);
  }
  if (frac >= 1) {
    finishSimulation(s);
    return;
  }
  s.rafId = requestAnimationFrame(simFrame);
}

function finishSimulation(s) {
  if (sim !== s) return;
  s.running = false;
  s.finished = true;
  s.simS = s.durationS;
  if (s.rafId) cancelAnimationFrame(s.rafId);
  s.rafId = null;
  updateSimButtons();
  setSimStatus(`Arrived at ${s.dest.name} (simulated). Press Start again to replay, or Stop to clear.`);
  setStatus(`Simulated walk finished at ${s.dest.name} (demo only, not a real location).`);
}

async function startSimulation() {
  if (!current) return;
  const destId = document.getElementById('sim-dest')?.value;
  const p = current.places.find((x) => x.id === destId);
  if (!p) return;

  stopSimulation({ quiet: true });
  const token = ++simToken;
  const startBtn = document.getElementById('sim-start');
  if (startBtn) {
    startBtn.disabled = true;
    startBtn.textContent = 'Getting route...';
  }
  setSimStatus(`Getting a walking route to ${p.name}...`);

  let geometry = p.walkGeometry;
  let durationS = p.walkS;
  if (!geometry) {
    try {
      const { routes } = await post('/api/route', {
        origin: current.point,
        destination: { ...p.location, placeId: p.id },
        profile: 'walk',
      });
      if (token !== simToken) return;
      const r = routes[0];
      if (!r) {
        resetSimStartButton();
        setSimStatus(`No walking route to ${p.name}.`, true);
        return;
      }
      geometry = r.geometry;
      durationS = r.durationS;
    } catch (e) {
      if (token !== simToken) return;
      resetSimStartButton();
      setSimStatus(`Could not get a walking route: ${e.message}`, true);
      return;
    }
  }
  if (token !== simToken) return;

  const points = decodePolyline(geometry);
  if (points.length < 2) {
    resetSimStartButton();
    setSimStatus(`No walking route to ${p.name}.`, true);
    return;
  }
  const { cum, total } = pathMetrics(points);
  if (!(total > 0)) {
    resetSimStartButton();
    setSimStatus(`The walking route to ${p.name} is too short to simulate.`, true);
    return;
  }

  stopFollowing(); // real GPS must not fight the demo marker
  sim = {
    token,
    dest: p,
    points,
    cum,
    total,
    durationS: Number(durationS) > 0 ? Number(durationS) : total / 1.4,
    simS: 0,
    lastTs: performance.now(),
    lastFixAt: -Infinity,
    lastDist: 0,
    running: true,
    finished: false,
    rafId: null,
    prevHelper: helperEl.value,
    prevUserLoc: userLoc,
  };
  followCalc = { at: Date.now() }; // no helper re-plan for the very first fix at the origin

  map.clearShapes('sim-');
  map.drawLine('sim-route', points, { colour: SIM_ROUTE_COLOUR, width: 5, dotted: true, opacity: 0.9, casing: '#ffffff', above: true });
  map.fitBounds(points, { padding: 80 });
  updateSimButtons();
  emitSimFix(sim, 0);
  updateSimStatus(sim, 0);
  sim.rafId = requestAnimationFrame(simFrame);
  setStatus(`Simulated walk to ${p.name} running (demo only, not a real location).`);
}

function toggleSimPause() {
  const s = sim;
  if (!s || s.finished) return;
  if (s.running) {
    s.running = false;
    if (s.rafId) cancelAnimationFrame(s.rafId);
    s.rafId = null;
    updateSimButtons();
    setSimStatus(`Paused - ${simProgressText(s, s.lastDist)}`);
    setStatus('Simulated walk paused (demo only).');
  } else {
    s.running = true;
    s.lastTs = performance.now();
    updateSimButtons();
    s.rafId = requestAnimationFrame(simFrame);
    setStatus(`Simulated walk to ${s.dest.name} running (demo only, not a real location).`);
  }
}

function stopSimulation({ quiet = false } = {}) {
  const s = sim;
  sim = null;
  simToken++;
  liveReq++;
  map.clearShapes('sim-');
  if (s) {
    if (s.rafId) cancelAnimationFrame(s.rafId);
    map.clearMarkers('me');
    restoreSimInputs(s);
    if (s.prevUserLoc) {
      map.addMarker({ id: 'me', kind: 'origin', location: s.prevUserLoc, title: 'Your location' });
    }
    restoreHelperVisuals();
  }
  const start = document.getElementById('sim-start');
  const pause = document.getElementById('sim-pause');
  const stop = document.getElementById('sim-stop');
  if (start) {
    start.hidden = false;
    start.disabled = false;
    start.textContent = 'Start';
  }
  if (pause) {
    pause.hidden = true;
    pause.textContent = 'Pause';
  }
  if (stop) stop.hidden = true;
  if (!quiet) setSimStatus('Simulation stopped. The demo marker was removed.');
}

// ---------- Map legend ----------
// Same colours as the map layers: walking-time zones in drawMap, categories from the results.
const legendEl = document.getElementById('map-legend');
const ZONE_COLOURS = [
  { minutes: 5, colour: '#2e7d32' },
  { minutes: 10, colour: '#f9a825' },
  { minutes: 15, colour: '#c62828' },
];

function renderMapLegend(data) {
  const cats = data.stats.filter((s) => s.count > 0);
  const hasTransit = (data.transit?.journeys || []).some((j) => j.itinerary);
  const hasHelper = Boolean(data.helperRoute?.walk);
  const line = (colour, style) => `<span class="lg-line" style="border-top-color:${colour};border-top-style:${style}"></span>`;

  legendEl.innerHTML = `
    <details open>
      <summary>Map key</summary>
      <div class="lg-head">Places (colour)</div>
      ${cats.length ? cats.map((s) => `<div class="lg-row"><span class="dot" style="background:${esc(s.colour)}"></span>${esc(s.title)} (${s.count})</div>`).join('') : '<div class="muted">None found</div>'}
      <div class="lg-head">Shaded areas: walk time from you</div>
      ${ZONE_COLOURS.map((z) => `<div class="lg-row"><span class="lg-fill" style="background:${z.colour};opacity:0.35;border:1px solid ${z.colour}"></span>Within ${z.minutes} min on foot</div>`).join('')}
      <div class="lg-head">Routes</div>
      <div class="lg-row">${line('#9e9e9e', 'dotted')}Walking, animated route</div>
      <div class="lg-row">Walking route to a place, in that place's colour</div>
      ${hasTransit ? `<div class="lg-row">${line('#6a1b9a', 'dashed')}Public transport leg</div>` : ''}
      ${hasHelper ? `<div class="lg-row">${line('#1e88e5', 'dashed')}Helper's walk to last known point</div>` : ''}
      <div class="lg-head">Markers</div>
      <div class="lg-row">Pin: you / last known point. Click any place pin for its route.</div>
    </details>`;
  legendEl.hidden = false;
}

// ---------- Main flow ----------
const GEO_ERRORS = {
  1: 'Location permission was denied. Allow location for this site in your browser settings, or type your location instead.',
  2: 'Your location could not be determined. Type your location instead.',
  3: 'Reading your location timed out. Try again, or type your location instead.',
};

useLocBtn.addEventListener('click', () => {
  if (sim) stopSimulation({ quiet: true });
  if (!navigator.geolocation) return setStatus('This browser cannot read your location. Type it instead.', true);
  setStatus('Reading your location...');
  useLocBtn.disabled = true;
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      useLocBtn.disabled = false;
      userLoc = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      helperEl.value = `${userLoc.lat.toFixed(6)},${userLoc.lng.toFixed(6)}`;
      map.clearMarkers('me');
      map.addMarker({ id: 'me', kind: 'origin', location: userLoc, title: 'Your location' });
      map.flyTo({ center: userLoc, zoom: 14 });
      startFollowing();
      try {
        const { area } = await post('/api/resolve', { input: helperEl.value });
        const where = [area?.road, area?.locality, area?.city].filter(Boolean).join(', ');
        setStatus(`Your location: ${where || helperEl.value}. Following live. Press Find.`);
      } catch {
        setStatus('Your location is set and followed live. Press Find.');
      }
    },
    (err) => {
      useLocBtn.disabled = false;
      setStatus(GEO_ERRORS[err.code] || `Could not read your location: ${err.message}`, true);
    },
    { enableHighAccuracy: true, timeout: 10000 },
  );
});

clearBtn.addEventListener('click', () => {
  runId++; // cancel any search still in progress
  current = null;
  if (sim) stopSimulation({ quiet: true });
  stopFollowing();
  stopBoardRefresh();
  inputEl.value = '';
  helperEl.value = '';
  openNowEl.checked = false;
  userLoc = null;
  clearMapLayers();
  legendEl.hidden = true;
  map.clearMarkers('me');
  setBusy(false);
  setStatus('');
  showEmptyState();
  inputEl.focus();
});

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = inputEl.value.trim();
  const mode = form.querySelector('input[name="mode"]:checked').value;
  const openNow = openNowEl.checked;
  if (!input) {
    inputEl.focus();
    return setStatus('Enter a location first. Coordinates, a Google Maps link or an address all work.', true);
  }

  const id = ++runId;
  stopSimulation({ quiet: true });
  stopBoardRefresh();
  followCalc = null;
  resultsEl.innerHTML = '';
  setBusy(true, 'Finding...');
  setStatus('Finding the location...');

  try {
    // Bias name searches toward the helper's or the user's own city.
    let helper = null;
    const helperInput = helperEl.value.trim();
    if (helperInput) {
      const h = await post('/api/resolve', { input: helperInput, near: userLoc });
      helper = h.point;
      if (id !== runId) return;
    }

    const { point, area, warning } = await post('/api/resolve', { input, near: helper || userLoc });
    if (id !== runId) return;

    setStatus('Checking places, routes and transit (this can take a few seconds)...');
    const data = await post('/api/analyze', { lat: point.lat, lng: point.lng, mode, openNow, helper });
    if (id !== runId) return;

    current = { ...data, point, area };
    drawMap(current);
    renderMapLegend(current);
    renderResults(current, area);
    startBoardRefresh();

    const n = current.places.length;
    const summary = n
      ? `${n} places found within ${(data.radius / 1000).toFixed(1)} km. Click a place or a marker for its walking route.`
      : 'Nothing found nearby. Try a larger area.';
    setStatus(warning ? `${warning} ${summary}` : summary, Boolean(warning));
  } catch (e) {
    if (id === runId) setStatus(e.message, true);
  } finally {
    if (id === runId) setBusy(false);
  }
});

function showEmptyState() {
  resultsEl.innerHTML = `
    <div class="empty">
      <h3>Start here</h3>
      <ol>
        <li>Enter where to search from: coordinates, a Google Maps link, or an address.</li>
        <li>Pick <em>Help nearby</em> (stations, temples, police) or <em>Food and cafes</em>.</li>
        <li>Press <em>Find</em>, then click a place or a marker to see its walking route.</li>
      </ol>
      <p class="muted">Not sure what this does? Press <em>What can this do?</em> above.</p>
    </div>`;
}

// Initial state: guide on the right, and the help dialog on the first visit.
showEmptyState();
try {
  if (!localStorage.getItem(HELP_SEEN_KEY)) helpEl.showModal();
} catch {
  /* ignore */
}

// ---------- Resizable results panel ----------
const SPLIT_KEY = 'nearbyHelper.resultsWidth';
const DEFAULT_RESULTS_W = 340;
const MIN_RESULTS_W = 240;
const MIN_MAP_W = 240;
const splitter = document.getElementById('splitter');
const mainEl = document.querySelector('main');

// Clamp to the space available and apply. Returns the width used.
function setResultsWidth(px) {
  const max = Math.max(MIN_RESULTS_W, mainEl.clientWidth - MIN_MAP_W - splitter.offsetWidth);
  const w = Math.min(max, Math.max(MIN_RESULTS_W, Math.round(px)));
  document.documentElement.style.setProperty('--results-w', `${w}px`);
  map.resize();
  return w;
}

function resetResultsWidth() {
  document.documentElement.style.removeProperty('--results-w');
  try {
    localStorage.removeItem(SPLIT_KEY);
  } catch {
    /* ignore */
  }
  map.resize();
}

try {
  const saved = Number(localStorage.getItem(SPLIT_KEY));
  if (saved) setResultsWidth(saved);
} catch {
  /* ignore */
}

splitter.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add('dragging');
  document.body.classList.add('resizing');
  const right = mainEl.getBoundingClientRect().right;
  let last = null;
  const move = (ev) => {
    last = setResultsWidth(right - ev.clientX - splitter.offsetWidth / 2);
  };
  const up = () => {
    splitter.removeEventListener('pointermove', move);
    splitter.removeEventListener('pointerup', up);
    splitter.removeEventListener('pointercancel', up);
    splitter.classList.remove('dragging');
    document.body.classList.remove('resizing');
    if (last != null) {
      try {
        localStorage.setItem(SPLIT_KEY, String(last));
      } catch {
        /* ignore */
      }
    }
  };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', up);
  splitter.addEventListener('pointercancel', up);
});

splitter.addEventListener('dblclick', resetResultsWidth);
window.addEventListener('resize', () => {
  const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--results-w'), 10);
  setResultsWidth(Number.isFinite(current) ? current : DEFAULT_RESULTS_W);
});
