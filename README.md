# Speed HUD — minimal speed-test PWA (iOS)

Sirf ek kaam: internet ki download speed. Ek dark HUD screen par bada gauge, ek **Speed Test** button, **Total data used**, aur **Share** button. Baaki koi feature nahi — no tabs, no history, no settings, no accounts, no tracking.

**Live:** https://pandyaherry11.github.io/speed-hud/

## Kya hai
- **Big gauge** — auto-scaling (KB/s, MB/s), test ke dauran live reading aur result.
- **Speed Test** — ek tap par download speed test. Max ~3 second transfer, max **20 MB** data. "Test rok dein" se turant cancel.
- **Total data used** — sirf is app ke speed tests me use hua data, phone me save rehta hai (localStorage).
- **Share** — iOS share sheet (`navigator.share`) se current speed + app link share karein; share sheet na ho to clipboard par copy.
- **Home Screen par add karein** — alag button (aur upar chhota tip) jo step-by-step guide sheet kholta hai. Guide aapka browser pehchanta hai: iPhone Safari (Share → Add to Home Screen), iPhone Chrome/Instagram/WhatsApp (Safari me kholein + Link copy), Android Chrome, ya Desktop. Home Screen app me khulne par ye option apne aap chhup jata hai.
- **PWA** — manifest, apple-touch-icon, service worker (offline app shell), safe-area aware.

## Data rules
- App kholne par / idle me **zero** network requests — na speed probe, na meta, na koi external font/CDN.
- Data sirf tab use hota hai jab aap khud **Speed Test** dabayein.
- Test ke baad kuch nahi chalta — no live mode, no auto refresh, no background loop.
- Test ke dauran app background me jaye, phone offline ho, ya **Test rok dein** dabayein → turant band. Baad me khud shuru nahi hota.
- App shell (HTML/CSS/JS ~25 KB) sirf pehli visit par download hota hai; uske baad service worker cache-first se deta hai, isliye repeat opens par app ke liye ~0 data lagta hai (browser bas `sw.js` update check karta hai).

## Measurement
- Endpoint: `GET https://speed.cloudflare.com/__down?bytes=20000000` (Cloudflare public speed endpoint, CORS enabled).
- Speed = received bytes ÷ time (response headers milne ke baad se); TTFB count nahi hota.
- Test window: max 3 s transfer **ya** 20 MB — jo pehle aaye. Fast net par 20 MB par jaldi khatam, slow net par 3 s tak.
- Units: decimal — 1 MB = 1,000,000 bytes.

## Limitations (honest)
- Sirf **download** speed — upload/ping is version me nahi (data bachane ke liye).
- "Total data used" sirf Speed HUD ke tests ka data hai; iPhone ki device-wide data usage kisi web app ko nahi milti.
- 20 MB cap ki wajah se bahut fast connections (> ~50 MB/s) par reading thodi kam aa sakti hai.

## iPhone par install
1. **Safari** me https://pandyaherry11.github.io/speed-hud/ kholein.
2. Neeche **Share** (⬆️) → **Add to Home Screen** → **Add**.
   - Option na mile to app me **Home Screen par add karein** button dabayein — poore steps + **Link copy karein** wahin mil jayenge.
3. Home Screen se **Speed HUD** kholein — full-screen app jaisa chalega.

## Local run
```bash
python3 -m http.server 8123 --bind 127.0.0.1
# http://127.0.0.1:8123/
```

## Tuning (`app.js` me `CFG`)
| Key | Default | Matlab |
| --- | --- | --- |
| `TEST_MS` | 3000 | Ek test ka max transfer time |
| `TEST_MAX_BYTES` | 20e6 | Per-test data cap (~20 MB) |
| `CONNECT_TIMEOUT_MS` | 12000 | Connect fail hone ka timeout |
