// Locked deterministic Chrome CDP benchmark + Audio Fidelity Gate for Kokoro Reader.
// Measures: Cold/Idle Reload TTFA, Warm TTFA, Steady-State RTF, Stutter Count, Heavy-DOM Extraction, and Audio Fidelity.
// Usage:
//   node test/bench.mjs [--split train|val|all] [--backend wasm|webgpu|both] [--dtype <dtype>] [--save-ref] [--json]
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdir, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const PROFILE = path.join(ROOT, "test", ".chrome-profile");
const OUT = path.join(ROOT, "test", "out");
const REF_PATH = path.join(ROOT, "test", ".bench-ref", "fp32-ref.json");
const PAGE_DIR = path.join(ROOT, "test", "page");

const args = process.argv.slice(2);
const argVal = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const SPLIT = argVal("--split", "all"); // train | val | all
const BACKEND = argVal("--backend", "both"); // wasm | webgpu | both
const DTYPE_OVERRIDE = argVal("--dtype", null);
const SAVE_REF = args.includes("--save-ref");
const JSON_OUT = args.includes("--json");
const CDP_PORT = Number(argVal("--port", "9233"));

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
];
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!CHROME) throw new Error("Chrome executable not found");

await mkdir(OUT, { recursive: true });
await mkdir(path.dirname(REF_PATH), { recursive: true });

// Fixed fidelity & RTF sentences (disjoint from train/val article opening sentences)
const FIDELITY_CHUNKS = [
  { text: "The quick brown fox jumps over the lazy dog near the quiet riverbank." },
  { text: "In 2026, local neural speech synthesis runs right inside your browser without any cloud servers." },
  { text: "Dr. Patel checked the $12.50 invoice at 9:30 a.m. and confirmed every single figure." },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Locked Composite Score (0-100, higher is better, strictly monotonic) ----------
// S(x, ref) = 100 / (1 + x / ref)
function scoreMetric(val, ref) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return 100 / (1 + val / ref);
}

function computeBackendScore(m, backend) {
  const refs =
    backend === "wasm"
      ? { warmTtfa: 2000, coldTtfa: 4000, rtf: 0.8, extract: 100 }
      : { warmTtfa: 1000, coldTtfa: 3000, rtf: 0.3, extract: 100 };
  const sWarm = scoreMetric(m.warm_ttfa_ms, refs.warmTtfa);
  const sCold = scoreMetric(m.cold_ttfa_ms, refs.coldTtfa);
  const sRtf = scoreMetric(m.rtf, refs.rtf);
  const sExt = scoreMetric(m.extract_ms, refs.extract);
  const total = 0.4 * sWarm + 0.3 * sCold + 0.2 * sRtf + 0.1 * sExt;
  return { total, sWarm, sCold, sRtf, sExt };
}

// ---------- Pure-JS Audio Fidelity Analysis (16-bit PCM WAV → RMS, peak, duration, 128-bin log spectrum) ----------
function decodeWavPcm16(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const sampleRate = view.getUint32(24, true);
  // Find "data" chunk
  let off = 12;
  let dataOff = 44;
  let dataLen = buf.byteLength - 44;
  while (off + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
    const sz = view.getUint32(off + 4, true);
    if (id === "data") {
      dataOff = off + 8;
      dataLen = sz;
      break;
    }
    off += 8 + sz;
  }
  const n = Math.floor(dataLen / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = view.getInt16(dataOff + i * 2, true) / 32768;
  return { samples, sampleRate, duration: n / sampleRate };
}

// Radix-2 Cooley-Tukey FFT (N must be power of 2)
function fftMag(re) {
  const N = re.length;
  const im = new Float32Array(N);
  // Bit reversal
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const t = re[i];
      re[i] = re[j];
      re[j] = t;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
  const mag = new Float32Array(N >> 1);
  for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(re[i], im[i]);
  return mag;
}

function analyzeAudio(wavBuf) {
  const { samples, sampleRate, duration } = decodeWavPcm16(wavBuf);
  let sumSq = 0;
  let peak = 0;
  let clipped = 0;
  let nans = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) { nans++; continue; }
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (a >= 0.999) clipped++;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  const clipRatio = clipped / Math.max(1, samples.length);

  // Average 256-point Hann-windowed log-magnitude spectrum (128 bins)
  const N = 256;
  const hop = 256;
  const bins = new Float64Array(N >> 1);
  let frames = 0;
  const hann = new Float32Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
  for (let off = 0; off + N <= samples.length; off += hop) {
    const frame = new Float32Array(N);
    let e = 0;
    for (let i = 0; i < N; i++) {
      frame[i] = samples[off + i] * hann[i];
      e += frame[i] * frame[i];
    }
    if (e < 1e-6) continue; // skip silence frames
    const mag = fftMag(frame);
    for (let b = 0; b < bins.length; b++) bins[b] += Math.log1p(mag[b]);
    frames++;
  }
  const spec = Array.from(bins, (v) => (frames ? v / frames : 0));
  return { duration, sampleRate, rms, peak, clipRatio, nans, frames, spec };
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function checkFidelity(stats, ref) {
  const issues = [];
  if (stats.nans > 0) issues.push(`nans=${stats.nans}`);
  if (stats.rms < 0.01) issues.push(`rms too low (${stats.rms.toFixed(4)})`);
  if (stats.clipRatio > 0.02) issues.push(`clipping ${(stats.clipRatio * 100).toFixed(2)}%`);
  let durRatio = 1;
  let specSim = 1;
  if (ref) {
    durRatio = stats.duration / ref.duration;
    specSim = cosineSim(stats.spec, ref.spec);
    if (durRatio < 0.85 || durRatio > 1.15) issues.push(`durRatio=${durRatio.toFixed(3)}`);
    if (specSim < 0.92) issues.push(`specSim=${specSim.toFixed(4)}`);
  }
  return { pass: issues.length === 0, durRatio, specSim, rms: stats.rms, duration: stats.duration, issues };
}

// ---------- Local static HTTP server ----------
const server = http.createServer(async (req, res) => {
  const name = (req.url || "/").split("?")[0].replace(/^\/+/, "") || "train.html";
  const fp = path.join(PAGE_DIR, name);
  try {
    const data = await readFile(fp);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const HTTP_PORT = server.address().port;
const BASE_URL = `http://127.0.0.1:${HTTP_PORT}`;

// ---------- Launch Chrome ----------
let chromeProc = null;
let ws = null;
function cleanup() {
  try { ws?.close(); } catch {}
  try { server.close(); } catch {}
  if (chromeProc && !chromeProc.killed) {
    try {
      execSync(`taskkill /F /T /PID ${chromeProc.pid}`, { stdio: "ignore" });
    } catch {
      try { chromeProc.kill("SIGKILL"); } catch {}
    }
  }
}
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

try {
  chromeProc = spawn(
    CHROME,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
      "--enable-unsafe-extension-debugging",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--window-position=-2400,-2400",
      "--window-size=1280,800",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let ver = null;
  for (let i = 0; i < 60; i++) {
    try {
      ver = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
      break;
    } catch {}
    await sleep(250);
  }
  if (!ver) throw new Error("Chrome CDP did not start in time");

  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let msgId = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} ${m.error.data || ""}`));
      else resolve(m.result);
    } else if (m.method) {
      for (const l of listeners) l(m);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const attach = async (targetId) => {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Runtime.enable", {}, sessionId);
    return sessionId;
  };
  const evaluate = async (sessionId, expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) {
      throw new Error(`eval failed: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ""}`);
    }
    return r.result.value;
  };

  await send("Target.setDiscoverTargets", { discover: true });
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: OUT, eventsEnabled: true });

  // Load Kokoro Reader unpacked extension via CDP Extensions.loadUnpacked
  const loadedExt = await send("Extensions.loadUnpacked", { path: DIST });
  const extId = loadedExt?.id;
  if (!extId) throw new Error("Failed to load Kokoro Reader extension");
  await sleep(600);

  let sw = null;
  async function ensureSW() {
    if (sw) return sw;
    for (let i = 0; i < 30; i++) {
      const { targetInfos } = await send("Target.getTargets");
      const t = targetInfos.find((x) => x.type === "service_worker" && x.url.includes(extId));
      if (t) {
        sw = await attach(t.targetId);
        return sw;
      }
      if (i === 2) {
        // Wake dormant MV3 service worker by briefly opening extension popup
        const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${extId}/popup/popup.html` });
        await sleep(500);
        await send("Target.closeTarget", { targetId }).catch(() => {});
      }
      await sleep(200);
    }
    throw new Error("Service worker unavailable");
  }
  const inSW = async (expr) => {
    try {
      return await evaluate(await ensureSW(), expr);
    } catch (e) {
      if (/Session with given id not found|Target closed/i.test(e.message)) {
        sw = null;
        return evaluate(await ensureSW(), expr);
      }
      throw e;
    }
  };

  const toOffscreen = (msg) => inSW(`chrome.runtime.sendMessage({target:'offscreen', ...${JSON.stringify(msg)}})`);
  const getState = async () => {
    const has = await inSW(`chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}).then(c=>c.length)`);
    if (!has) return null;
    try { return (await toOffscreen({ type: "getState" }))?.result; } catch { return null; }
  };

  async function openPage(name) {
    const url = `${BASE_URL}/${name}`;
    const { targetId } = await send("Target.createTarget", { url });
    const pageSess = await attach(targetId);
    await send("Page.enable", {}, pageSess);
    await sleep(600);
    const tabId = await inSW(`chrome.tabs.query({url: ${JSON.stringify(url)}}).then(t => t.at(-1)?.id)`);
    if (!tabId) throw new Error(`Tab not found for ${url}`);
    return { targetId, tabId, pageSess };
  }

  async function measureExtract(tabId) {
    const times = [];
    let count = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await inSW(`chrome.tabs.sendMessage(${tabId}, {type:'cs:getChunks', mode:'smart'})`);
      times.push(performance.now() - t0);
      count = res?.chunks?.length || 0;
    }
    times.sort((a, b) => a - b);
    return { ms: times[1], chunks: count };
  }

  async function unloadAll() {
    const has = await inSW(`chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}).then(c=>c.length)`);
    if (has) {
      try { await toOffscreen({ type: "stop" }); } catch {}
      try { await toOffscreen({ type: "unload" }); } catch {}
      await inSW(`chrome.offscreen.closeDocument().catch(()=>{})`);
    }
    for (let i = 0; i < 20; i++) {
      const n = await inSW(`chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}).then(c=>c.length)`);
      if (n === 0) break;
      await sleep(100);
    }
  }

  async function ensureModelCached(device, dtype) {
    await unloadAll();
    await inSW(`chrome.storage.local.set({settings: {device: ${JSON.stringify(device)}, dtype: ${JSON.stringify(dtype)}, idleUnload: 30}})`);
    await inSW(`(async()=>{
      const ctxs = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
      if (!ctxs.length) await chrome.offscreen.createDocument({url:'offscreen/offscreen.html', reasons:['WORKERS','BLOBS'], justification:'bench'});
      const s = (await chrome.storage.local.get('settings')).settings || {};
      await chrome.runtime.sendMessage({target:'offscreen', type:'preload', settings: s});
    })()`);
    const t0 = Date.now();
    let lastPct = -1;
    while (Date.now() - t0 < 10 * 60 * 1000) {
      const st = await getState();
      if (st?.model?.status === "loading" && st.model.progress?.pct !== lastPct) {
        lastPct = st.model.progress.pct;
        if (!JSON_OUT) console.log(`  [${device}/${dtype}] caching model ${lastPct}% (${((st.model.progress.loaded || 0) / 1048576).toFixed(0)} MB)`);
      }
      if (st?.model?.status === "ready" && st?.model?.device === device) return st.model;
      if (st?.model?.status === "error") throw new Error(`Model load error (${device}/${dtype}): ${st.model.error}`);
      await sleep(300);
    }
    throw new Error(`Timeout caching model ${device}/${dtype}`);
  }

  async function measureColdAndStutter(tabId) {
    await unloadAll();
    const t0 = performance.now();
    let tOffscreen = null;
    let tModelReady = null;
    let tPlaying = null;
    // Fire readPage without awaiting full completion if it resolves early, just measure!
    const playPromise = inSW(`chrome.tabs.sendMessage(${tabId}, {type:'cs:readPage'})`);
    let st = null;
    while (performance.now() - t0 < 180000) {
      const has = await inSW(`chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}).then(c=>c.length)`);
      if (has && tOffscreen === null) tOffscreen = performance.now() - t0;
      if (has) {
        st = await getState();
        if (st?.model?.status === "error") throw new Error(`Cold read error: ${st.model.error}`);
        if (st?.model?.status === "ready" && tModelReady === null) tModelReady = performance.now() - t0;
        if (st?.session?.status === "playing") {
          tPlaying = performance.now() - t0;
          break;
        }
      }
      await sleep(25);
    }
    await playPromise;
    if (tPlaying === null) throw new Error("Timed out waiting for cold playback");

    // Watch first 3 sentence transitions for any mid-playback buffering stutter
    let stutters = 0;
    const tWatch = performance.now();
    let maxIdx = st?.session?.index ?? 0;
    while (performance.now() - tWatch < 25000) {
      await sleep(60);
      const s2 = await getState();
      if (!s2?.session) break;
      if (s2.session.index > maxIdx) maxIdx = s2.session.index;
      if (s2.session.status === "buffering" && s2.session.index > 0) stutters++;
      if (maxIdx >= 2) break;
    }
    await toOffscreen({ type: "stop" });
    await sleep(150);
    return {
      cold_ttfa_ms: Math.round(tPlaying),
      t_offscreen_ms: Math.round(tOffscreen ?? 0),
      t_model_ready_ms: Math.round(tModelReady ?? tPlaying),
      t_first_audio_after_ready_ms: Math.round(tPlaying - (tModelReady ?? tPlaying)),
      stutters,
      actualDevice: st?.model?.device,
      actualDtype: st?.model?.dtype,
      threads: st?.model?.threads,
    };
  }

  async function measureWarmTtfa(tabId, runs = 1) {
    const vals = [];
    for (let r = 0; r < runs; r++) {
      await toOffscreen({ type: "stop" }).catch(() => {});
      await sleep(300);
      const t0 = performance.now();
      const playPromise = inSW(`chrome.tabs.sendMessage(${tabId}, {type:'cs:readPage'})`);
      let tPlaying = null;
      let lastSt = null;
      while (performance.now() - t0 < 180000) {
        const st = await getState();
        lastSt = st;
        if (st?.session?.status === "playing") {
          tPlaying = performance.now() - t0;
          break;
        }
        await sleep(30);
      }
      const playRes = await playPromise;
      if (tPlaying === null) throw new Error(`Timed out waiting for warm playback (playRes=${JSON.stringify(playRes)}, session=${JSON.stringify(lastSt?.session)}, model=${JSON.stringify(lastSt?.model)})`);
      vals.push(tPlaying);
      await toOffscreen({ type: "stop" });
      await sleep(200);
    }
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    return { warm_ttfa_ms: Math.round(avg), runs: vals.map((v) => Math.round(v)) };
  }

  async function measureRtfAndFidelity(tag) {
    const startedAt = Date.now() - 1000;
    const t0 = performance.now();
    const res = await toOffscreen({
      type: "exportWav",
      chunks: FIDELITY_CHUNKS,
      filename: `bench-${tag}.wav`,
      saveAs: false,
    });
    const elapsedMs = performance.now() - t0;
    if (!res?.ok) throw new Error(`exportWav failed: ${JSON.stringify(res)}`);
    const audioSec = res.result.seconds;
    const rtf = elapsedMs / (audioSec * 1000);

    // Locate downloaded WAV file
    let dlItem = null;
    for (let i = 0; i < 40; i++) {
      const items = await inSW(
        `chrome.downloads.search({orderBy: ['-startTime'], limit: 5}).then(d => d.map(x => ({state: x.state, filename: x.filename, url: x.url.slice(0, 20), start: x.startTime})))`,
      );
      dlItem = (items || []).find((x) => x.url.startsWith("blob:") && new Date(x.start).getTime() > startedAt && x.state === "complete");
      if (dlItem) break;
      await sleep(150);
    }
    if (!dlItem?.filename || !existsSync(dlItem.filename)) throw new Error("Downloaded WAV not found");
    const wavBuf = await readFile(dlItem.filename);
    const stats = analyzeAudio(wavBuf);
    try { await unlink(dlItem.filename); } catch {}
    return { rtf: Number(rtf.toFixed(4)), gen_ms: Math.round(elapsedMs), audio_sec: Number(audioSec.toFixed(2)), stats };
  }

  // Open heavy-dom once for extraction benchmark
  const heavyPage = await openPage("heavy-dom.html");
  const extractRes = await measureExtract(heavyPage.tabId);
  await send("Target.closeTarget", { targetId: heavyPage.targetId });

  let ref = existsSync(REF_PATH) ? JSON.parse(await readFile(REF_PATH, "utf8")) : null;

  const backendsToRun = BACKEND === "both" ? ["wasm", "webgpu"] : [BACKEND];
  const splitsToRun = SPLIT === "all" ? ["train", "val"] : [SPLIT];

  const report = {
    timestamp: new Date().toISOString(),
    extract_ms: Number(extractRes.ms.toFixed(1)),
    extract_chunks: extractRes.chunks,
    splits: {},
  };

  // Pre-open split pages
  const pages = {};
  for (const sp of splitsToRun) pages[sp] = await openPage(`${sp}.html`);

  // Save fp32 reference if requested
  if (SAVE_REF) {
    if (!JSON_OUT) console.log("Capturing fp32 audio fidelity reference (webgpu/fp32)...");
    await ensureModelCached("webgpu", "fp32");
    const r = await measureRtfAndFidelity("ref-fp32");
    ref = r.stats;
    await writeFile(REF_PATH, JSON.stringify(ref, null, 2));
    if (!JSON_OUT) console.log(`Saved fp32 reference: duration=${ref.duration.toFixed(2)}s, rms=${ref.rms.toFixed(4)}`);
  }

  // Measure each backend across splits
  const backendResults = {};
  for (const b of backendsToRun) {
    const dtype = DTYPE_OVERRIDE || "auto";
    if (!JSON_OUT) console.log(`\n=== Benchmarking ${b.toUpperCase()} (dtype=${dtype}) ===`);
    await ensureModelCached(b, dtype);

    const rtfRes = await measureRtfAndFidelity(`${b}-${dtype}`);
    const fidelity = checkFidelity(rtfRes.stats, ref);
    if (!JSON_OUT) console.log(`  [${b}] RTF=${rtfRes.rtf} (${rtfRes.gen_ms}ms / ${rtfRes.audio_sec}s), fidelity=${fidelity.pass ? "PASS" : "FAIL"} (sim=${fidelity.specSim.toFixed(3)})`);

    backendResults[b] = { rtfRes, fidelity, bySplit: {} };
    for (const sp of splitsToRun) {
      const cold = await measureColdAndStutter(pages[sp].tabId);
      if (!JSON_OUT) console.log(`  [${b}/${sp}] ColdTTFA=${cold.cold_ttfa_ms}ms (off=${cold.t_offscreen_ms}ms, ready=${cold.t_model_ready_ms}ms, audio=${cold.t_first_audio_after_ready_ms}ms, stutters=${cold.stutters})`);
      const warm = await measureWarmTtfa(pages[sp].tabId, 1);
      if (!JSON_OUT) console.log(`  [${b}/${sp}] WarmTTFA=${warm.warm_ttfa_ms}ms (runs=${warm.runs.join(",")})`);
      const metrics = {
        device: cold.actualDevice,
        dtype: cold.actualDtype,
        threads: cold.threads,
        cold_ttfa_ms: cold.cold_ttfa_ms,
        t_offscreen_ms: cold.t_offscreen_ms,
        t_model_ready_ms: cold.t_model_ready_ms,
        t_first_audio_after_ready_ms: cold.t_first_audio_after_ready_ms,
        warm_ttfa_ms: warm.warm_ttfa_ms,
        warm_runs_ms: warm.runs,
        rtf: rtfRes.rtf,
        rtf_gen_ms: rtfRes.gen_ms,
        rtf_audio_sec: rtfRes.audio_sec,
        stutters: cold.stutters,
        extract_ms: report.extract_ms,
        fidelity,
      };
      metrics.score = computeBackendScore(metrics, b);
      backendResults[b].bySplit[sp] = metrics;
    }
  }

  for (const sp of splitsToRun) {
    const entry = {};
    for (const b of backendsToRun) entry[b] = backendResults[b].bySplit[sp];
    let composite = 0;
    if (entry.wasm && entry.webgpu) {
      composite = 0.65 * entry.wasm.score.total + 0.35 * entry.webgpu.score.total;
    } else if (entry.wasm) {
      composite = entry.wasm.score.total;
    } else if (entry.webgpu) {
      composite = entry.webgpu.score.total;
    }
    entry.composite = Number(composite.toFixed(2));
    report.splits[sp] = entry;
  }

  for (const sp of splitsToRun) await send("Target.closeTarget", { targetId: pages[sp].targetId });

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("\n================ BENCHMARK SUMMARY ================");
    console.log(`Heavy-DOM extract: ${report.extract_ms} ms (${report.extract_chunks} chunks)`);
    for (const sp of splitsToRun) {
      const s = report.splits[sp];
      console.log(`\n--- Split: ${sp.toUpperCase()} | Composite: ${s.composite.toFixed(2)} / 100 ---`);
      for (const b of backendsToRun) {
        const m = s[b];
        const f = m.fidelity;
        console.log(
          `  ${b.toUpperCase().padEnd(6)} (${m.device}/${m.dtype}, thr=${m.threads}): ` +
            `Score=${m.score.total.toFixed(2)} | WarmTTFA=${m.warm_ttfa_ms}ms | ColdTTFA=${m.cold_ttfa_ms}ms ` +
            `(off=${m.t_offscreen_ms}ms, ready=${m.t_model_ready_ms}ms, audio=${m.t_first_audio_after_ready_ms}ms) | ` +
            `RTF=${m.rtf} (${m.rtf_gen_ms}ms/${m.rtf_audio_sec}s) | Stutters=${m.stutters} | ` +
            `Fidelity=${f.pass ? "PASS" : "FAIL"} (sim=${f.specSim.toFixed(3)}, dur=${f.durRatio.toFixed(2)}, rms=${f.rms.toFixed(3)})`,
        );
      }
    }
  }
} finally {
  cleanup();
}
