# Pathfinding visualizer

A static site that races **Dijkstra, bidirectional Dijkstra, A\*, and CCH** on the
same street network and shows how many nodes each visits. The real `cch-core`
engine runs in the browser via WebAssembly (`pkg/`), so the fastest/shortest
toggle performs genuine CCH customization on the fly.

## Run locally

ES modules + WebAssembly + `fetch` need to be served over HTTP (not `file://`):

```bash
cd web
python3 -m http.server 8080
# open http://localhost:8080
```

Requires a recent Chrome/Edge/Firefox (uses `DecompressionStream`).

## Use the Natal data

The site ships with a small sample network so it works out of the box. To build
the real Natal/RN blob:

```bash
cargo build --release
./scripts/make-natal-viz.sh        # downloads Nordeste, clips to Natal, exports
# writes web/data/street-data.json.gz
```

The clip box is in `scripts/make-natal-viz.sh` (`-5.95,-35.30,-5.70,-35.13`).

## Controls

- Click any panel to set the start (green) and destination (red); they sync across
  all four panels and the race runs automatically.
- `fastest` / `shortest` re-customizes the metric (CCH customization in WASM) and
  re-runs.
- Presets pick long, car-routable trips. Timeline: play/pause, step, scrub.

## Deploy

It's fully static — copy the `web/` folder to Netlify, Vercel, GitHub Pages, or
any static host. Ensure `.wasm` is served as `application/wasm` and the
`.json.gz` as gzip (most hosts do this automatically).

## How it works

`index.html` + `app.js` (canvas rendering, timeline) load `pkg/cch_wasm.js`
(built from `crates/cch-wasm` with `wasm-pack build --target web`). On load the
page fetches `data/street-data.json.gz`, decompresses it, and hands the JSON to
the WASM `Engine`, which holds the metric-independent graph + CCH and runs the
four instrumented algorithms, returning event traces the timeline replays.
