import '@mapplsworld/maps-gl/style.css';
import { MapplsMap } from '@mapplsworld/maps-gl';
import { isSupported, ImmersiveView } from '@mapplsworld/immersive';

// Field of view the immersive engine uses by default; used to convert zoom levels
// and bounding boxes into a camera distance.
const FOV_DEG = 50;
// A gentle tilt (degrees below the horizon; -90 is straight down) used when the map
// frames a set of points, so the 3D buildings are visible by default.
const TILT_PITCH = -55;

// Encoded polyline -> [{lat, lng}]. Mappls geometry is usually precision 6; fall back
// to 5 if the first point is not plausible for India.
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

// Accepts an encoded polyline string, an array of {lat, lng}, or an array of [lng, lat]
// and returns [[lng, lat], ...] for the immersive engine.
function lineCoords(geom) {
  if (typeof geom === 'string') geom = decodePolyline(geom);
  if (!Array.isArray(geom)) return [];
  return geom.map((p) => (Array.isArray(p) ? p : [p.lng, p.lat]));
}

function polygonRings(feature) {
  const geom = feature?.geometry || feature;
  const rings = [];
  const type = geom?.type;
  if (type === 'Polygon') rings.push(...geom.coordinates);
  else if (type === 'MultiPolygon') for (const poly of geom.coordinates) rings.push(...poly);
  return rings;
}

// Convert a MapLibre-style zoom level to a camera distance (m) above the ground for the
// immersive look-at camera, given the view height in CSS pixels.
function zoomToDistance(zoom, lat, heightPx) {
  const h = heightPx || 700;
  const res = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  return (res * (h / 2)) / Math.tan(((FOV_DEG / 2) * Math.PI) / 180);
}

function createImmersive(containerId, { apiKey, apiBase, center, zoom }) {
  const container = document.getElementById(containerId);
  const heightPx = () => container.clientHeight || 700;

  const view = new ImmersiveView(containerId, {
    apiKey,
    baseUrl: apiBase,
    camera: {
      lookAt: { lng: center.lng, lat: center.lat },
      distanceM: zoomToDistance(zoom, center.lat, heightPx()),
      heading: 0,
      pitch: TILT_PITCH,
    },
    controls: 'orbit',
  });

  const markers = new Map(); // id -> MarkerHandle, for moveMarker
  const figures = new Map(); // id -> Figure, for the simulated walker
  if (typeof window !== 'undefined') window.__IMMERSIVE__ = view;

  const currentLookAt = () => view.getLookAt();

  // Apply a maps-gl-style camera description. Maps-gl pitch is 0 (top-down) .. 60 (tilted);
  // immersive pitch is -90 (top-down) .. 0 (horizon), so subtract 90.
  const applyCamera = (opts, animate) => {
    const cur = currentLookAt();
    const fallback = { lng: center.lng, lat: center.lat };
    const lookAt = opts.center ? { lng: opts.center.lng, lat: opts.center.lat } : cur ? cur.lookAt : fallback;
    const distanceM = opts.zoom != null ? zoomToDistance(opts.zoom, lookAt.lat, heightPx()) : cur ? cur.distanceM : zoomToDistance(zoom, lookAt.lat, heightPx());
    const pitch = opts.pitch != null ? opts.pitch - 90 : cur ? cur.pitch : TILT_PITCH;
    const heading = opts.bearing != null ? opts.bearing : cur ? cur.heading : 0;
    view.setCamera(
      { lookAt, distanceM, heading, pitch },
      animate ? { animate: true, durationMs: opts.duration ?? 600 } : undefined,
    );
  };

  return {
    engine: '3d',
    ready: () =>
      new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        // `firstpicture` fires as soon as the ground is drawn, long before the full
        // first view (`load`), so the rest of the app can wire up without waiting on
        // tiles or shaders. `load` and a timeout cover the remaining cases.
        view.once('firstpicture', finish);
        view.once('load', finish);
        setTimeout(finish, 4000);
      }),
    addMarker(opts) {
      const handle = view.addMarker({
        id: opts.id,
        position: [opts.location.lng, opts.location.lat],
        kind: opts.kind,
        color: opts.colour,
        label: opts.label,
        title: opts.title,
      });
      markers.set(opts.id, handle);
      return handle;
    },
    moveMarker(id, location) {
      const handle = markers.get(id);
      if (handle) handle.setPosition([location.lng, location.lat]);
    },
    clearMarkers(prefix) {
      view.clearMarkers(prefix);
      if (prefix == null) markers.clear();
      else for (const key of [...markers.keys()]) if (key.startsWith(prefix)) markers.delete(key);
    },
    drawLine(id, geom, opts = {}) {
      view.addLine(id, lineCoords(geom), {
        color: opts.colour,
        widthPx: opts.width,
        dashed: Boolean(opts.dashed || opts.dotted),
        casing: opts.casing || false,
        opacity: opts.opacity,
        onTop: opts.above,
      });
    },
    drawPolygon(id, feature, opts = {}) {
      const rings = polygonRings(feature);
      rings.forEach((ring, i) => {
        view.addLine(`${id}-${i}`, ring.map((c) => [c[0], c[1]]), {
          color: opts.stroke || opts.fill || '#1565c0',
          widthPx: opts.strokeWidth || 1.5,
          opacity: opts.fillOpacity ?? 0.4,
        });
      });
    },
    clearShapes(prefix) {
      view.clearLines(prefix);
    },
    clearRoutes() {
      view.setRoute(null);
    },
    fitBounds(points, { padding = 0 } = {}) {
      if (!points.length) return;
      const lats = points.map((p) => p.lat);
      const lngs = points.map((p) => p.lng);
      const minLat = Math.min(...lats);
      const maxLat = Math.max(...lats);
      const minLng = Math.min(...lngs);
      const maxLng = Math.max(...lngs);
      const midLat = (minLat + maxLat) / 2;
      const latSpanM = (maxLat - minLat) * 111320;
      const lngSpanM = (maxLng - minLng) * 111320 * Math.cos((midLat * Math.PI) / 180);
      const diagM = Math.hypot(latSpanM, lngSpanM);
      const tan = Math.tan(((FOV_DEG / 2) * Math.PI) / 180);
      let distanceM = diagM > 0 ? (diagM / (2 * tan)) * 1.6 : zoomToDistance(15, midLat, heightPx());
      if (padding > 0) distanceM += padding * 2;
      view.setCamera(
        { lookAt: { lng: (minLng + maxLng) / 2, lat: midLat }, distanceM, heading: 0, pitch: TILT_PITCH },
        { animate: true, durationMs: 600 },
      );
    },
    flyTo({ center, zoom: z }) {
      view.flyTo(
        {
          lookAt: { lng: center.lng, lat: center.lat },
          distanceM: zoomToDistance(z ?? 14, center.lat, heightPx()),
          heading: 0,
          pitch: TILT_PITCH,
        },
        { durationMs: 700 },
      );
    },
    easeTo(opts = {}) {
      applyCamera(opts, true);
    },
    jumpTo(opts = {}) {
      applyCamera(opts, false);
    },
    setTerrain() {
      /* terrain is always on in the 3D world */
    },
    on(event, cb) {
      if (event === 'marker-click') {
        view.on('click', ({ pick }) => {
          if (pick && pick.kind === 'marker' && pick.id) cb({ id: pick.id });
        });
        return;
      }
      view.on(event, cb);
    },
    resize() {
      view.resize();
    },
    setWalker(position, heading) {
      figures.set('walker', {
        id: 'walker',
        kind: 'person',
        position: { lng: position.lng, lat: position.lat },
        heading: Number.isFinite(heading) ? heading : 0,
      });
      view.setFigures([...figures.values()]);
    },
    clearWalker() {
      figures.delete('walker');
      view.setFigures(figures.size ? [...figures.values()] : null);
    },
    destroy() {
      if (view.destroy) view.destroy();
    },
  };
}

export async function createMap(id, opts) {
  const force2d = typeof location !== 'undefined' && new URLSearchParams(location.search).has('2d');
  const supported = !force2d && isSupported();
  if (typeof window !== 'undefined') {
    window.__MAP_SUPPORTED__ = supported;
    window.__MAP_ENGINE__ = supported ? '3d' : '2d';
  }
  if (!supported) {
    const map = new MapplsMap(id, {
      apiKey: opts.apiKey,
      apiBase: opts.apiBase,
      center: opts.center,
      zoom: opts.zoom,
    });
    await map.ready();
    return { engine: '2d', map };
  }
  const map = createImmersive(id, opts);
  await map.ready();
  return { engine: '3d', map };
}
