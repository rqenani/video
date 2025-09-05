# html2video (Playwright + FFmpeg)

**Qëllimi:** Konverton çdo reklamë HTML (fragment ose faqe e plotë) në **MP4 (H.264)** pa probleme CORS.
- Render dinamik me **Chromium (Playwright)** → kap frame‑a → **FFmpeg** → MP4.
- Auto‑zbulon **#ad**; në mungesë përdor **body**.
- Auto‑mat **gjerësinë/lartësinë** + **kohën e animacioneve** (anim/transition) → zgjedh kohëzgjatjen nëse s'jepet.
- Parametra: `selector`, `fps`, `duration`, `width`, `height` (opsionale).

## 1) Lokal (pa Docker)
```bash
# Kërkon: Node 18+, ffmpeg sistemik
npm i
node server/index.js
# hap http://localhost:8080
```

## 2) Me Docker (rekomanduar / Cloud Run)
```bash
docker build -t html2video .
docker run --rm -p 8080:8080 html2video
# hap http://localhost:8080
```
Deploy te **Cloud Run**: kjo image punon out‑of‑the‑box (argumentet `--no-sandbox` janë të vendosura).

## 3) API
`POST /convert` (JSON ose `text/html`):
```jsonc
{
  "html": "<div id='ad'>...</div>", // ose "url": "https://example.com/ad.html"
  "selector": "#ad",                 // opsionale; default: #ad pastaj body
  "fps": 30,                         // 5..60 (default 30)
  "duration": 6,                     // sekonda; nëse s'jepet, auto nga animacionet
  "width": 1080, "height": 1920,     // opsionale; nëse mungojnë, maten nga DOM
  "deviceScaleFactor": 1             // 1..3 (retina)
}
```
**Përgjigja:** `video/mp4` (stream, me `Content-Disposition: attachment`).

## 4) Pse funksionon për "çdo" reklamë
- Nuk përdor `html2canvas` → nuk bllokohet nga **CORS** (Chromium e renderon nativisht).
- Pranon **faqe të plota** (me `<html>`/`<head>`/`<body>`) ose **fragmente**.
- Mat automatikisht `#ad` ose `body`, **FPS**, **duration** (nga CSS `animation`/`transition`), dhe bën **clip** të saktë.
- Encoder **libx264 yuv420p + faststart** → luhet kudo (iOS/Android/Windows/Web).

## 5) Këshilla
- Për stabilitet, përdor `selector: "#ad"` dhe vendos reklamën brenda një *container-i* me dimensione fikse.
- Nëse reklama varet nga fontet Google → Do të filtrohet automatikisht nga Chromium (s'ka nevojë për CORS). thjesht jepi kohë ngarkimit (p.sh. `duration` më të madhe ose shto `await document.fonts.ready` si është tashmë).
- Për audio, mund të shtosh një pistë `-c:a aac` nga një skedar `.mp3` ose `data:`.

## 6) TODO (opsionale)
- Mode "URL only" me **ad selector obligatoire** për faqet që kanë shumë përmbajtje.
- Ruajtje e përkohshme në GCS/S3, me URL publik.
- Presets 1:1, 9:16, 16:9 me *fit/cover*.
