# Speed HUD — Live Internet Speed (PWA)

iOS-friendly PWA version of the **Speed HUD** macOS app: a dark network HUD that shows live download / upload speed, ping, jitter, a 60-second traffic graph and data-usage stats on one screen.

**Live app:** https://pandyaherry11.github.io/speed-hud/

## Features

- **Live tab** — live download speed on a gauge (auto-scaling, green = download, yellow = upload, cyan = ping), upload tile, ping / jitter / peak, 60 s traffic graph, Session / Today / Month data strip, Start / Pause button. **Live never starts by itself** — opening the app makes **zero** external requests (no speed probes, no meta lookup) until you tap **Start Live**. Going to the background pauses Live immediately and it does **not** auto-resume; you tap **Resume Live**.
- **Test tab** — one-tap speed test (latency ×5, download ~4 s, upload ~2.5 s) with live progress, result card (Download, Upload, Ping, Jitter + verdict) and the last 12 tests saved on-device.
- **Data tab** — Today, This Month, This Session, last-14-days bar chart + day rows, month history, reset.
- **Settings** — MB/s ↔ Mbps units, keep screen awake while measuring (Wake Lock), optional "auto-start Live on open" (off by default), iOS install steps.
- **PWA** — installable manifest, service worker app-shell cache (opens offline; measurements obviously need internet), iOS safe-area aware, standalone display, apple-touch-icon.

## Install on iPhone / iPad

1. Open the URL in **Safari** (Chrome/Firefox on iOS cannot add PWAs).
2. Tap **Share** → **Add to Home Screen**.
3. Launch **Speed HUD** from the Home Screen — it runs full-screen like a native app.

## How it measures

All probes go to Cloudflare's public speed endpoints (CORS-enabled):

- Download: `GET https://speed.cloudflare.com/__down?bytes=N` (streamed, counted while reading)
- Upload: `POST https://speed.cloudflare.com/__up` (random payload)
- Connection info: `GET https://speed.cloudflare.com/meta` (ISP, city, edge colo)
- Latency: round-trip time of zero-byte requests / time-to-first-byte; jitter = consistency between samples

Live mode alternates an adaptive download probe (~950 ms) and an upload probe (~650 ms) with a short breather, so one probe always lasts roughly the same time regardless of link speed. Test mode adds the measured bytes to the same usage counters.

## Honest limitations

- **Data usage counts only Speed HUD's own test traffic.** iOS does not expose device-wide network counters to web apps, so Today / Month / Session are not your phone's total data usage (the macOS app can read system counters; this PWA cannot).
- **Live mode uses real data while it runs** — roughly throughput × probing time (about 0.8 s download + 0.5 s upload per cycle, then a ~1.4 s breather; faster connection = more MB per probe, e.g. 100+ MB/min on fast Wi-Fi). That is why Live is opt-in (tap **Start Live**), pausing stops all probes immediately (paused/backgrounded = zero probes), and the Session / Today / Month strip is always on screen. ISP/edge info (`/meta`, ~1 KB) is also fetched only when you start Live or a Test.
- **A full Test uses about 10–45 MB** depending on connection speed.
- Speed numbers depend on Wi-Fi/cellular conditions and the Cloudflare edge you hit; run the test 2–3 times for a stable picture.
- Everything (settings, usage history, test results) is stored only in this browser's `localStorage` — no account, no analytics, no tracking.

## Run locally

```bash
cd speed-hud-pwa
python3 -m http.server 8123
# open http://localhost:8123
```

(Service workers need `localhost` or HTTPS.)

## Deploy (GitHub Pages)

The site is static and uses relative URLs, so it works from any sub-path.

```bash
git init && git add . && git commit -m "Speed HUD PWA"
gh repo create pandyaherry11/speed-hud --public --source=. --push
gh api -X POST repos/pandyaherry11/speed-hud/pages \
  -f "source[branch]=main" -f "source[path]=/"
```

## Files

| File | Purpose |
| --- | --- |
| `index.html` | App shell markup (Live / Test / Data panels, settings + info sheets) |
| `styles.css` | Dark HUD theme, responsive + safe-area layout |
| `app.js` | Measurement engine, live loop, speed test, usage store, canvas gauge + graphs, settings, SW registration |
| `sw.js` | Service worker: app-shell precache, offline fallback, never intercepts Cloudflare probes |
| `manifest.webmanifest` | PWA manifest (standalone, portrait, icons) |
| `icons/` | App icons (SVG, PNG 192/512, maskable, apple-touch-icon 180, favicon) |
