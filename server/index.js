import express from "express";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { chromium } from "playwright";
import tmp from "tmp";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "20mb" })); // accept large HTML
app.use(express.text({ type: "text/html", limit: "20mb" })); // also accept raw HTML

// Health
app.get("/ping", (_req, res) => res.json({ ok: true }));

function parseTimeToSec(str) {
  // "0.2s, 150ms, 2s" -> seconds (max of all)
  if (!str) return 0;
  const parts = (""+str).split(",").map(s => s.trim()).filter(Boolean);
  let max = 0;
  for (const p of parts) {
    if (p.endsWith("ms")) {
      const v = parseFloat(p.slice(0, -2)) / 1000;
      if (!Number.isNaN(v)) max = Math.max(max, v);
    } else if (p.endsWith("s")) {
      const v = parseFloat(p.slice(0, -1));
      if (!Number.isNaN(v)) max = Math.max(max, v);
    } else {
      const v = parseFloat(p);
      if (!Number.isNaN(v)) max = Math.max(max, v);
    }
  }
  return max;
}

async function autoMeasure(page, selector) {
  return await page.evaluate((sel) => {
    const parseTimeToSec = (str) => {
      if (!str) return 0;
      const parts = (""+str).split(",").map(s => s.trim()).filter(Boolean);
      let max = 0;
      for (const p of parts) {
        if (p.endsWith("ms")) {
          const v = parseFloat(p.slice(0, -2)) / 1000;
          if (!Number.isNaN(v)) max = Math.max(max, v);
        } else if (p.endsWith("s")) {
          const v = parseFloat(p.slice(0, -1));
          if (!Number.isNaN(v)) max = Math.max(max, v);
        } else {
          const v = parseFloat(p);
          if (!Number.isNaN(v)) max = Math.max(max, v);
        }
      }
      return max;
    };

    const target = document.querySelector(sel) || document.querySelector("#ad") || document.body;
    const rect = target.getBoundingClientRect();
    const W = Math.ceil(Math.max(rect.width, target.scrollWidth || 0, 64));
    const H = Math.ceil(Math.max(rect.height, target.scrollHeight || 0, 64));

    // Compute max animation/transition total time
    let maxAnim = 0;
    const all = document.querySelectorAll("*");
    for (const el of all) {
      const cs = getComputedStyle(el);
      const ad = parseTimeToSec(cs.animationDuration);
      const al = parseTimeToSec(cs.animationDelay);
      if (ad + al > maxAnim) maxAnim = ad + al;

      const td = parseTimeToSec(cs.transitionDuration);
      const tl = parseTimeToSec(cs.transitionDelay);
      if (td + tl > maxAnim) maxAnim = td + tl;
    }

    // Scroll target into view (top-left)
    try { target.scrollIntoView({ block: "start", inline: "start", behavior: "instant" }); } catch {}

    const br = target.getBoundingClientRect();
    const clip = { x: Math.max(0, Math.floor(br.left)), y: Math.max(0, Math.floor(br.top)), width: Math.max(1, Math.floor(br.width)), height: Math.max(1, Math.floor(br.height)) };

    return { width: W, height: H, clip, usedSelector: target.id ? "#"+target.id : target.tagName.toLowerCase(), maxAnim };
  }, selector || null);
}

async function encodeMp4FromFrames(framesDir, fps, outFile) {
  return new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-framerate", String(fps),
      "-i", path.join(framesDir, "frame-%05d.png"),
      "-movflags", "+faststart",
      "-pix_fmt", "yuv420p",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-an",
      outFile
    ];
    const ff = spawn("ffmpeg", args);
    let stderr = "";
    ff.stderr.on("data", d => { stderr += d.toString(); });
    ff.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error("ffmpeg failed: " + code + "\n" + stderr));
    });
  });
}

app.post("/convert", async (req, res) => {
  const isJson = req.is("application/json");
  const isHtml = req.is("text/html");
  const payload = isJson ? req.body : (isHtml ? { html: req.body } : req.body);

  let { html, url, selector, width, height, fps, duration, deviceScaleFactor } = payload || {};
  fps = Math.min(60, Math.max(5, Number(fps) || 30));
  duration = Math.min(120, Math.max(1, Number(duration) || 6));
  deviceScaleFactor = Math.min(3, Math.max(1, Number(deviceScaleFactor) || 1));

  if (!html && !url) {
    return res.status(400).json({ error: "Provide 'html' (string) or 'url'." });
  }

  const browser = await chromium.launch({
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    headless: true
  });
  const context = await browser.newContext({ deviceScaleFactor, viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  try {
    if (url) {
      await page.goto(url, { waitUntil: "networkidle" });
    } else {
      // Full document vs fragment — setContent handles both
      await page.setContent(html, { waitUntil: "networkidle" });
    }

    // Wait for fonts
    try { await page.evaluate(() => (document as any).fonts && (document as any).fonts.ready); } catch {}

    // Auto-measure
    const m = await autoMeasure(page, selector);
    const W = Math.floor(width || m.width);
    const H = Math.floor(height || m.height);

    // Resize viewport to match capture size (plus offsets if clip isn't at 0/0)
    await page.setViewportSize({ width: Math.max(W, m.clip.x + W), height: Math.max(H, m.clip.y + H) });

    // Auto duration from animations
    const autoDur = Math.max(duration, Math.ceil(m.maxAnim + 0.5));
    const totalFrames = Math.floor(fps * autoDur);

    // Temp dir for frames
    const framesDir = await fsp.mkdtemp(path.join(os.tmpdir(), "html2video-frames-"));
    const pad = (n) => String(n).padStart(5, "0");

    // Capture loop
    for (let i = 0; i < totalFrames; i++) {
      const file = path.join(framesDir, `frame-${pad(i)}.png`);
      await page.screenshot({ path: file, clip: m.clip, type: "png" });
      await page.waitForTimeout(1000 / fps);
    }

    // Encode MP4
    const outFile = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), "html2video-out-")), "out.mp4");
    await encodeMp4FromFrames(framesDir, fps, outFile);

    // Send
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="ad.mp4"');
    const stream = fs.createReadStream(outFile);
    stream.pipe(res);
    stream.on("close", async () => {
      try { await fsp.rm(framesDir, { recursive: true, force: true }); } catch {}
      try { await fsp.rm(path.dirname(outFile), { recursive: true, force: true }); } catch {}
      await browser.close();
    });

  } catch (err) {
    console.error(err);
    await browser.close();
    res.status(500).json({ error: String(err) });
  }
});

// Simple static demo client
app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<meta charset="utf-8"/>
<title>HTML→Video demo</title>
<style>body{font:14px system-ui;margin:20px}textarea{width:100%;height:180px}</style>
<h3>HTML→Video (server‑side, Playwright+FFmpeg)</h3>
<p>Ngjit HTML ose vendos URL; zgjidh FPS/durim; klik “Convert”. Target default: <code>#ad</code> (else <code>body</code>).</p>
<label>HTML</label>
<textarea id="html"><div id="ad" style="width:300px;height:250px;display:grid;place-items:center;background:#fde68a;border-radius:12px;font:bold 24px system-ui">Hi 👋</div></textarea>
<div style="display:flex;gap:8px;margin-top:6px">
  <input id="url" placeholder="ose URL (opsionale)" style="flex:1;padding:8px"/>
  <input id="selector" placeholder="selector p.sh. #ad (ops.)" style="width:220px;padding:8px"/>
  <input id="fps" type="number" min="5" max="60" value="30" style="width:90px;padding:8px"/>
  <input id="dur" type="number" min="1" max="60" value="6" style="width:90px;padding:8px"/>
  <button id="go">Convert → MP4</button>
</div>
<script>
  document.getElementById('go').onclick = async () => {
    const body = {
      html: document.getElementById('html').value || undefined,
      url: document.getElementById('url').value || undefined,
      selector: document.getElementById('selector').value || undefined,
      fps: parseInt(document.getElementById('fps').value)||30,
      duration: parseInt(document.getElementById('dur').value)||6
    };
    const res = await fetch('/convert', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    if (!res.ok) { alert('Server error '+res.status); return; }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ad.mp4';
    a.click();
  };
</script>`);
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log("Listening on http://localhost:"+PORT));
