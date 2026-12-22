import { MapplsMap } from '@mapplsworld/maps-gl';
import '@mapplsworld/maps-gl/style.css';
import './style.css';

const apiKey = import.meta.env.VITE_MAPPLS_KEY;
const apiBase = import.meta.env.VITE_MAPPLS_API || 'https://api.mappls.world';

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
// The user's own position, once read. Used to bias place-name searches toward their city.
let userLoc = null;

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
    <div class="helper-card">
      <strong>Helper to last known point</strong><br/>
      walk ${fmtTime(h.walk.durationS)} · ${fmtDistance(h.walk.distanceM)}${car}
    </div>`;
}

// ---------- Recommendations ----------
// Plain-language advice built from the results. Each item may link to a place's route.
function buildRecommendations(data) {
  const recs = [];
  const places = data.places;
  const walkSorted = (key) => places.filter((p) => p.groupKey === key && p.walkS != null).sort((a, b) => a.walkS - b.walkS);
  const priority = (k) => (k === 'civic.police' ? 0 : k.startsWith('transit') ? 1 : 2);

  // Nearest place in each category: police first, then transit, then the rest.
  const cats = [...data.stats].sort((a, b) => priority(a.key) - priority(b.key));
  for (const s of cats) {
    const nearest = walkSorted(s.key)[0];
    if (!nearest) continue;
    const slow = nearest.walkS > 900;
    recs.push({
      tone: slow ? 'warn' : 'good',
      title: `Closest ${s.title.toLowerCase()}: ${nearest.name}`,
      text: `${fmtTime(nearest.walkS)} on foot${nearest.carS != null ? `, ${fmtTime(nearest.carS)} by car` : ''}.${slow ? ' Over 15 minutes on foot; a car or taxi may be quicker.' : ''}`,
      placeId: nearest.id,
    });
  }

  for (const s of data.stats) {
    if (!s.gap) continue;
    recs.push({
      tone: 'warn',
      title: `No ${s.title.toLowerCase()} within a 15 min walk`,
      text: s.gap === 'none_in_radius' ? 'Nothing in the search area. Try a wider search or a car.' : 'Plan a car, taxi or transit trip for this.',
    });
  }

  for (const j of data.transit?.journeys || []) {
    if (!j.itinerary) continue;
    const it = j.itinerary;
    if (it.label === 'walk_faster') {
      recs.push({ tone: 'good', title: `Walk to ${j.target.name}`, text: 'Walking is faster than public transport from here.', placeId: j.target.id });
    } else {
      recs.push({
        tone: 'info',
        title: `Transit to ${j.target.name}: ${fmtTime(it.durationS)}`,
        text: `Depart ${it.departAt || '-'}, ${it.changes} change${it.changes === 1 ? '' : 's'}.`,
        placeId: j.target.id,
      });
    }
  }

  const board = (data.transit?.boards || []).find((b) => b.departures.length);
  if (board) {
    const d = board.departures[0];
    recs.push({
      tone: 'info',
      title: `Next from ${board.stop.name}: ${d.line || 'service'}${d.inMin != null ? ` in ${d.inMin} min` : ''}`,
      text: `${d.headsign ? `To ${d.headsign}. ` : ''}${d.live ? 'Live time.' : d.estimated ? 'Estimated time.' : 'Scheduled time.'}`,
    });
  }

  const h = data.helperRoute;
  if (h?.walk) {
    if (h.walk.durationS > 1800) {
      recs.push({
        tone: 'warn',
        title: 'Helper is far away on foot',
        text: `${fmtTime(h.walk.durationS)} walk${h.carSummary ? `, ${fmtTime(h.carSummary.durationS)} by car` : ''}. Consider a car or taxi.`,
      });
    } else {
      recs.push({ tone: 'good', title: 'Helper can walk there', text: `About ${fmtTime(h.walk.durationS)} on foot.` });
    }
  }

  if (data.mode === 'food') {
    const within10 = places.filter((p) => p.walkS != null && p.walkS <= 600).length;
    if (!places.length) {
      recs.push({ tone: 'warn', title: 'Nothing found nearby', text: openNowEl.checked ? 'Try turning off "Open now only", or a larger area.' : 'Try a different point.' });
    } else if (within10 === 0) {
      recs.push({ tone: 'warn', title: 'Nothing within a 10 min walk', text: 'Options are further away. Consider a car or taxi.' });
    } else {
      recs.push({ tone: 'good', title: `${within10} option${within10 === 1 ? '' : 's'} within a 10 min walk`, text: 'Sorted by walk time in the list below.' });
    }
  }

  return recs.slice(0, 7);
}

function renderRecommendations(data) {
  const recs = buildRecommendations(data);
  if (!recs.length) return '';
  return `
    <section class="recs">
      <h3>Recommendations</h3>
      ${recs
        .map(
          (r) => `
        <div class="rec ${r.tone}">
          <div class="rec-title">${esc(r.title)}</div>
          <div class="rec-text">${esc(r.text)}</div>
          ${r.placeId ? `<button type="button" class="link-btn" data-route="${esc(r.placeId)}">Show route</button>` : ''}
        </div>`,
        )
        .join('')}
    </section>`;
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

function renderBoards(boards) {
  if (!boards.length) return '';
  return `
    <h4>Next departures at nearby stops</h4>
    ${boards
      .map((b) => {
        const s = b.stop;
        const lines = (s.lines || []).map((l) => esc(l.name)).join(', ');
        const deps = b.departures.length
          ? b.departures
              .map((d) => {
                const tag = d.live ? 'live' : d.estimated ? 'estimated' : d.status || 'scheduled';
                const when = d.inMin != null ? `in ${d.inMin} min` : d.departsAt ? esc(d.departsAt) : '';
                return `<div class="dep"><span class="dep-line">${esc(d.line || '')}</span> ${esc(d.headsign || '')} <span class="dep-when">${when}</span> <span class="tag ${tag}">${esc(tag)}</span></div>`;
              })
              .join('')
          : '<div class="muted">No departures listed right now.</div>';
        return `
          <div class="stop">
            <div><strong>${esc(s.name)}</strong> <span class="muted">${fmtDistance(s.distanceM)}</span></div>
            <div class="meta">${lines}</div>
            ${deps}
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

function exportBar(data) {
  const hasTransit = (data.transit?.boards?.length || data.transit?.journeys?.length) > 0;
  return `
    <div class="export">
      <span class="muted">Export</span>
      <button type="button" class="link-btn" data-export="places" ${data.places.length ? '' : 'disabled'}>Places (CSV)</button>
      <button type="button" class="link-btn" data-export="transit" ${hasTransit ? '' : 'disabled'}>Transit (CSV)</button>
    </div>`;
}

// ---------- Route rendering and animation ----------
// Draw each segment in turn, growing it point by point, with a dot moving along the front.
function animateSegments(segments, { segmentMs = 900 } = {}) {
  const token = ++animToken;
  map.clearShapes('route-anim');
  map.clearMarkers('walk-head');
  const all = segments.flatMap((s) => s.points);
  if (all.length < 2) return;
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
  animToken++;
  map.clearShapes('route-anim');
  map.clearMarkers('walk-head');
  highlightCard(null);
  setRouteInfo('');
}

async function showRouteTo(placeId) {
  const p = current?.places.find((x) => x.id === placeId);
  if (!p) return;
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
      <button type="button" class="link-btn" data-clear-route="1">Clear route</button>
    </div>`);
  setStatus(`${p.name}: ${fmtDistance(distanceM)}, about ${fmtTime(durationS)} on foot.`);
}

function showJourney(targetId) {
  const j = current?.transit?.journeys?.find((x) => x.target.id === targetId);
  if (!j?.itinerary) return;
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

// ---------- Results panel ----------
function renderResults(data, area) {
  const where = [area?.place, area?.road, area?.locality, area?.city].filter(Boolean).join(', ');
  const errors = Object.keys(data.errors || {}).length;

  resultsEl.innerHTML = `
    <div class="origin"><strong>Last known point:</strong> ${esc(where || `${data.point.lat.toFixed(5)}, ${data.point.lng.toFixed(5)}`)}</div>
    <div id="route-info"></div>
    ${renderHelper(data)}
    ${data.places.length || data.transit?.journeys?.length ? renderRecommendations(data) : ''}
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
      ${exportBar(data)}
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
  const exp = e.target.closest('[data-export]');
  if (exp) {
    if (!current) return;
    const stamp = stampForFile();
    if (exp.dataset.export === 'places') downloadCsv(`nearby-${current.mode}-places-${stamp}.csv`, placesCsv(current));
    else downloadCsv(`nearby-${current.mode}-transit-${stamp}.csv`, transitCsv(current));
    return;
  }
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
  for (const prefix of ['reach-', 'route-', 'transit-']) map.clearShapes(prefix);
  for (const prefix of ['nearby-', 'origin', 'helper', 'journey-', 'walk-head']) map.clearMarkers(prefix);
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

// ---------- Main flow ----------
const GEO_ERRORS = {
  1: 'Location permission was denied. Allow location for this site in your browser settings, or type your location instead.',
  2: 'Your location could not be determined. Type your location instead.',
  3: 'Reading your location timed out. Try again, or type your location instead.',
};

useLocBtn.addEventListener('click', () => {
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
      try {
        const { area } = await post('/api/resolve', { input: helperEl.value });
        const where = [area?.road, area?.locality, area?.city].filter(Boolean).join(', ');
        setStatus(`Your location: ${where || helperEl.value}. Press Find.`);
      } catch {
        setStatus('Your location is set. Press Find.');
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
  inputEl.value = '';
  helperEl.value = '';
  openNowEl.checked = false;
  userLoc = null;
  clearMapLayers();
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
    renderResults(current, area);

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
