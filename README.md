# Nearby Helper

Find nearby help, food, and walking routes around a last known point, using Mappls map data.

**Live app:** https://aryapratham1601-sketch.github.io/nearby-helper/

> Information only. This app does not contact, alert, dispatch or track anyone, and it does not replace emergency services. In an emergency, call your local emergency number. Map data © MAPPLS.

## What it does

- **Search from a point:** paste coordinates, a Google Maps link, or an address.
- **Help nearby:** railway, metro and bus stations, temples and police stations within 5 km.
- **Food and cafes:** restaurants, cafes, fast food, sweets and bakeries, bars and pubs within 2 km.
- **Walking and driving times:** exact walking routes for the nearest places and estimated times for the rest.
- **Reachability:** 5, 10 and 15 minute walking areas drawn on the map, plus a histogram of walking times and category gaps.
- **Helper route:** optional route from your location to the last known point.
- **3D World map:** the map is drawn by Mappls' immersive 3D engine — terrain, buildings, trees and water, with orbit and tilt controls. Where WebGL2 is not available it falls back to the flat map automatically (add `?2d` to force the flat map).
- **Map tools:** 3D view toggle, reset north, walking route animation, and a 3D walk-through along a route.
- **Live features:** after "Use my location" the device's own position is followed and the helper route is re-planned as it moves. Only the device using the app is tracked.
- **Demo: simulated walk:** a 3D person figure walks a real walking route at 1x, 5x, 20x or 60x speed. It is synthetic and not a real person or live GPS.
- **Face view (CCTV):** when a route is selected, the places whose front likely faced the walker are listed, so their front cameras could be checked. Estimate only — camera positions are not known.

## Tech stack

- [Vite](https://vite.dev/) + vanilla JavaScript frontend
- [Mappls Maps GL](https://www.mappls.com/) for the flat-map fallback
- [`@mapplsworld/immersive`](https://developers.mappls.world/docs/sdk/immersive) for the 3D World
- Mappls REST APIs for geocoding, places, routes, matrix and isochrones
- Express API server for local development
- Browser-side API module for the static GitHub Pages build

## Run locally

Requires Node.js 18 or newer and a Mappls key.

```powershell
npm install
```

Create `.env` from `.env.example` and set your key:

```env
VITE_MAPPLS_KEY=mpk_your_key_here
```

Start the API server in one terminal:

```powershell
npm run server
```

Start the frontend in another terminal:

```powershell
npm run dev
```

Open the URL Vite prints, usually http://localhost:5173. The dev server proxies `/api` calls to http://localhost:3001.

### Production build

```powershell
npm run build
npm run preview
```

The preview serves the frontend only; keep `npm run server` running for API calls.

## How to use

1. Enter where to search from: coordinates (`12.9716,77.5946`), a Google Maps link, or an address with the city.
2. Optionally enter your own location or press **Use my location** to see a walking route from you.
3. Pick **Help nearby** or **Food and cafes**, optionally **Open now only**, and press **Find**.
4. Click any place card or map marker to draw its walking route. Use **Walk-through (3D)** to follow it.
5. Use the **Demo: simulated walk** panel to watch a synthetic walker move along a real route.

## Hosting and deployment

### GitHub Pages (static build)

The included workflow at `.github/workflows/deploy-pages.yml` builds and deploys the app to GitHub Pages on every push to `main`.

- Repository secret required: `VITE_MAPPLS_KEY`.
- The workflow builds with `VITE_STATIC_API=true` and `VITE_BASE=/nearby-helper/`.
- In static mode the browser calls Mappls REST APIs directly instead of the Express server. The Mappls key is already part of the client map bundle, so this does not add a server secret to the browser.
- Short Google Maps links (`goo.gl`, `maps.app.goo.gl`) cannot be expanded from the static browser build because of browser cross-origin rules. Paste the full Google Maps link, an address, or coordinates instead.
- GitHub Pages must be enabled with **Source: GitHub Actions** in the repository settings.

To reproduce the static build locally:

```powershell
$env:VITE_STATIC_API = 'true'
$env:VITE_BASE = '/'
npm run build
npm run preview
```

### Full-stack hosting

For a host that runs Node (Render, Railway, Fly.io, a VPS, etc.), use:

- Build command: `npm install && npm run build`
- Start command: `npm run server`
- Environment variables: `VITE_MAPPLS_KEY` at build time, and `MAPPLS_KEY` plus `PORT` at runtime
- Serve the built `dist/` folder from the same host and proxy `/api` to the API server.

The local Express server in this repository only exposes `/api/*`; add static file serving for `dist/` if you deploy the full stack.

## API endpoints (local server)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/resolve` | Turn coordinates, a Google Maps link or an address into a point, with reverse-geocoded area and a far-away warning |
| POST | `/api/analyze` | Nearby places, walking/driving times, routes, isochrones, transit boards and journeys |
| POST | `/api/route` | Walking or driving route between two points |
| POST | `/api/departures` | Refresh departures for up to 8 stops |

## Notes and limitations

- Mappls API usage is subject to your key's plan and rate limits. A single analysis can make many requests, so repeated searches quickly can return rate-limit errors and show partial data.
- Live traffic and live flood endpoints are intentionally not used.
- The app does not expose phone numbers or contact anyone; place data comes from Mappls.
- The simulated walk is a demo only and is clearly labelled as simulated in the UI.
- Opening hours, routes and departures may be out of date; check with the place or local authorities before travelling.
- This project is not affiliated with Mappls.

## Project structure

```text
index.html                 page shell, help dialog, disclaimer
src/main.js                UI, map, routes, live features, simulated walk
src/localApi.js            browser-side API for the static GitHub Pages build
src/style.css              layout, charts, map overlays, demo panel
server/index.js            Express API server for local development
vite.config.js             Vite config and /api proxy
.github/workflows/         GitHub Pages deployment workflow
```
