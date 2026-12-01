// Offscreen document: hosts the inference worker, owns the AudioContext and the playback queue.
// It only has access to chrome.runtime, so everything else is routed through the service worker.
import { DEFAULT_SETTINGS, resolveModelConfig } from "../shared/settings.js";
import { VOICES } from "../shared/voices.js";
import { encodeWav, SAMPLE_RATE } from "../engine/audio.js";
import { toSpeechText } from "../shared/chunker.js";

const TARGET = "offscreen";
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

let settings = { ...DEFAULT_SETTINGS };
let webgpu = null; // null = unknown yet
let hwThreads = 1;

const model = {
  status: "unloaded", // unloaded | loading | ready | error
  device: null,
  dtype: null,
  error: null,
  note: null, // e.g. "WebGPU unavailable, using WASM"
  progress: { pct: 0, loaded: 0, total: 0, file: "" },
};
const fileProgress = new Map();

// ---------- idle tracking ----------
// The engine frees its memory when nothing has happened for `settings.idleUnload` minutes: the model is disposed and the
// service worker closes this whole document (worker, WASM heap, AudioContext). Everything is recreated on the next request.
let lastActivity = Date.now();
function touch() {
  lastActivity = Date.now();
}
setInterval(checkIdle, 15000);
async function checkIdle() {
  const minutes = Number(settings.idleUnload);
  if (!minutes || minutes <= 0) return; // "keep loaded"
  if (exportJob || loadPromise) return;
  const idleFor = Date.now() - lastActivity;
  if (idleFor < minutes * 60000) return;
  if (session && session.status !== "paused") return; // actively reading
  if (session) {
    // Paused for a long time: free the model but keep the session so "resume" continues where it left off.
    if (model.status === "ready") {
      await unloadModel("paused for a while");
    }
    return;
  }
  if (model.status === "ready") await unloadModel("idle");
  // Nothing to do here anymore → let the service worker close this document.
  chrome.runtime.sendMessage({ target: "background", type: "engineIdle" }).catch(() => {});
}
async function unloadModel(reason) {
  try {
    await call({ type: "dispose" });
  } catch {}
  cache.clear();
  model.status = "unloaded";
  model.device = null;
  model.dtype = null;
  model.note = null;
  console.info(`Kokoro Reader: model unloaded (${reason})`);
  emitState();
}

// ---------- worker RPC ----------
let nextId = 1;
const pending = new Map();
const CALL_TIMEOUT = { generate: 120000, probe: 15000, dispose: 15000 }; // ms; model loads have no timeout (downloads)
function call(msg, transfer) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const limit = CALL_TIMEOUT[msg.type];
    const timer = limit
      ? setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`${msg.type} timed out after ${limit / 1000}s`));
        }, limit)
      : null;
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === "progress") {
    onProgress(m.progress);
    return;
  }
  const p = pending.get(m.id);
  if (!p) return;
  if (m.type === "error") {
    pending.delete(m.id);
    p.reject(new Error(m.error));
  } else if (m.type === "cancelled") {
    pending.delete(m.id);
    p.reject(Object.assign(new Error("cancelled"), { cancelled: true }));
  } else {
    pending.delete(m.id);
    p.resolve(m);
  }
};
worker.onerror = (e) => {
  console.error("worker error", e);
  model.status = "error";
  model.error = e.message || "Worker crashed";
  for (const p of pending.values()) p.reject(new Error(model.error));
  pending.clear();
  emitState();
};

// Approximate sizes used when the CDN doesn't send content-length (so the progress bar still moves sensibly).
const APPROX_SIZES = [
  [/model_q4f16\.onnx/, 154e6],
  [/model_q4\.onnx/, 305e6],
  [/model_quantized\.onnx|model_q8/, 92.4e6],
  [/model_fp16\.onnx/, 163e6],
  [/model\.onnx/, 326e6],
];
function approxSize(file) {
  for (const [re, size] of APPROX_SIZES) if (re.test(file)) return size;
  return 0;
}
function onProgress(p) {
  if (!p || !p.file) return;
  if (p.status === "initiate" || p.status === "download" || p.status === "progress") {
    const cur = fileProgress.get(p.file) || { loaded: 0, total: 0, estimated: false, done: false };
    cur.loaded = Math.max(cur.loaded, p.loaded || 0);
    if (p.total) {
      cur.total = p.total;
      cur.estimated = false;
    } else if (!cur.total) {
      cur.total = Math.max(approxSize(p.file), cur.loaded);
      cur.estimated = cur.total > 0;
    }
    if (cur.estimated) cur.total = Math.max(cur.total, cur.loaded); // never show >100 %
    fileProgress.set(p.file, cur);
  } else if (p.status === "done") {
    const cur = fileProgress.get(p.file);
    if (cur) {
      cur.done = true;
      if (cur.estimated) cur.total = cur.loaded;
      else cur.loaded = cur.total || cur.loaded;
    }
  }
  let loaded = 0;
  let total = 0;
  let estimated = false;
  for (const f of fileProgress.values()) {
    loaded += f.loaded;
    total += f.total;
    estimated ||= f.estimated && !f.done;
  }
  const pct = total ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
  model.progress = { pct, loaded, total, estimated, file: p.file };
  throttledEmit();
}

// ---------- model lifecycle ----------
let loadPromise = null;
async function ensureModel({ warmup = false } = {}) {
  if (model.status === "ready") return;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    model.status = "loading";
    model.error = null;
    fileProgress.clear();
    emitState();
    if (webgpu === null) {
      const probe = await call({ type: "probe" });
      webgpu = !!probe.webgpu;
      hwThreads = probe.threads || 1;
    }
    let { device, dtype } = resolveModelConfig(settings, webgpu);
    model.note = settings.device === "webgpu" && !webgpu ? "WebGPU not available on this device — using WASM (CPU)." : null;
    try {
      const r = await call({ type: "load", device, dtype });
      model.device = r.device;
      model.dtype = r.dtype;
    } catch (err) {
      if (device === "webgpu") {
        // Fall back to CPU inference rather than failing outright.
        console.warn("WebGPU load failed, falling back to wasm:", err);
        model.note = `WebGPU failed (${trimErr(err)}) — using WASM (CPU).`;
        fileProgress.clear();
        emitState();
        const r = await call({ type: "load", device: "wasm", dtype: settings.dtype === "auto" ? "q8" : dtype });
        model.device = r.device;
        model.dtype = r.dtype;
        webgpu = false;
      } else {
        throw err;
      }
    }
    model.status = "ready";
    model.progress = { ...model.progress, pct: 100 };
    emitState();
    // Only run background warmup on idle preload; during active play(), chunk #0 itself warms shaders/JIT immediately.
    if (warmup && !session) {
      call({ type: "generate", epoch: -1, text: "Ready.", options: { voice: settings.voice, speed: 1 } }).catch(() => {});
    }
  })();
  try {
    await loadPromise;
  } catch (err) {
    model.status = "error";
    model.error = trimErr(err);
    emitState();
    throw err;
  } finally {
    loadPromise = null;
  }
}

async function reloadModel() {
  if (loadPromise) await loadPromise.catch(() => {});
  stopSession("stopped");
  try {
    await call({ type: "dispose" });
  } catch {}
  model.status = "unloaded";
  model.device = null;
  model.dtype = null;
  webgpu = null;
  await ensureModel();
}

function trimErr(err) {
  const s = String(err?.message || err);
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}

// ---------- audio ----------
let ctx = null;
let gain = null;
function audioContext() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    gain = ctx.createGain();
    gain.connect(ctx.destination);
  }
  gain.gain.value = settings.volume ?? 1;
  return ctx;
}

// ---------- playback session ----------
let session = null;
let epoch = 0;
let engineRtf = null; // rolling EMA of steady-state synthesis ms / audio ms
const cache = new Map(); // key -> Float32Array

function voiceKey() {
  const blend = settings.blendVoice && settings.blendVoice !== "none" ? `+${settings.blendVoice}:${settings.blendRatio}` : "";
  const cite = settings.skipCitations === false ? ":raw" : "";
  return `${settings.voice}${blend}@${settings.speed}${cite}`;
}

/** Split long opening sentences (>90 chars) at natural clause pauses while tracking exact charOffset in chunk text. */
function splitOpeningClauses(text) {
  if (text.length <= 90) return [{ text, charOffset: 0 }];
  const parts = [];
  let pos = 0;
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  while (text.length - pos > 90) {
    const rest = text.slice(pos);
    // Look for a natural clause boundary between char 35 and 95
    const win = rest.slice(0, 96);
    let cut = -1;
    for (const re of [/[;:—–]\s/g, /,\s/g]) {
      let m;
      while ((m = re.exec(win)) !== null) {
        if (m.index >= 35 && rest.length - (m.index + m[0].length) >= 25) {
          cut = m.index + m[0].length;
        }
      }
      if (cut > 0) break;
    }
    if (cut < 0) break;
    const rawPart = rest.slice(0, cut).trimEnd();
    if (rawPart) parts.push({ text: rawPart, charOffset: pos });
    pos += cut;
    while (pos < text.length && /\s/.test(text[pos])) pos++;
  }
  const tail = text.slice(pos).trimEnd();
  if (tail) parts.push({ text: tail, charOffset: pos });
  return parts.length ? parts : [{ text, charOffset: 0 }];
}

function buildItems(chunks, startIndex) {
  const items = [];
  for (let ci = startIndex; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const clauses = ci <= startIndex + 1 ? splitOpeningClauses(chunk.text) : [{ text: chunk.text, charOffset: 0 }];
    for (let si = 0; si < clauses.length; si++) {
      items.push({
        chunkIdx: ci,
        subIdx: si,
        text: clauses[si].text,
        charOffset: clauses[si].charOffset,
        isLastOfChunk: si === clauses.length - 1,
        kind: chunk.kind || "other",
        isBlockEnd: !!chunk.isBlockEnd,
      });
    }
  }
  return items;
}

function itemGapSec(item) {
  if (!item?.isLastOfChunk) return 0.03;
  const base = settings.sentenceGap ?? 0.16;
  if (item.kind === "heading") return Math.max(base, 0.36);
  if (item.isBlockEnd) return Math.max(base, 0.24);
  return base;
}

function updateMediaSession() {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    if (!session || session.status === "stopped" || session.status === "ended") {
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
      return;
    }
    navigator.mediaSession.playbackState = session.status === "paused" ? "paused" : "playing";
    const voiceName = VOICES[settings.voice]?.name || "Kokoro";
    navigator.mediaSession.metadata = new MediaMetadata({
      title: session.title || "Kokoro Reader",
      artist: `${voiceName} · ${session.index + 1} / ${session.chunks.length}`,
      album: "Kokoro Reader",
    });
  } catch {}
}

if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
  try {
    navigator.mediaSession.setActionHandler("play", () => resume());
    navigator.mediaSession.setActionHandler("pause", () => pause());
    navigator.mediaSession.setActionHandler("previoustrack", () => seek(-1));
    navigator.mediaSession.setActionHandler("nexttrack", () => seek(+1));
    navigator.mediaSession.setActionHandler("stop", () => stopSession("stopped"));
  } catch {}
}

function newSession({ tabId, chunks, startIndex, title }) {
  return {
    tabId,
    title: title || "",
    chunks, // [{text}]
    items: [], // [{chunkIdx, subIdx, text, isLastOfChunk}]
    itemPos: 0, // currently playing index in items
    index: Math.min(Math.max(0, startIndex || 0), chunks.length - 1),
    status: "buffering", // buffering | playing | paused | ended | stopped
    sources: new Map(), // itemIdx -> {src, startAt, duration, chunkIdx, isLastOfChunk}
    playhead: 0,
    generatedUpTo: -1, // highest itemIdx whose audio has been generated
    ready: [], // generated-but-not-yet-scheduled items (prebuffer phase)
    prebuffer: 1, // how many items to have ready before the first one starts playing
    started: false,
    failures: 0,
    pumping: false,
  };
}

async function play(payload) {
  touch();
  stopSession("stopped", true); // notifies the previous tab so it clears its highlight
  session = newSession(payload);
  session.status = "buffering";
  emitState();
  try {
    await ensureModel();
  } catch (err) {
    const tabId = session?.tabId;
    session = null;
    emitState({ endedSession: { tabId, status: "error" }, error: `Couldn't load the voice model: ${trimErr(err)}` });
    return;
  }
  if (!session) return;
  // Head start: synthesize chunk #0 first (grows automatically only if synthesis is slower than real-time).
  await startFrom(session.index, { prebuffer: Number(settings.headStart) || 1 });
}

async function startFrom(index, { prebuffer = 1 } = {}) {
  if (!session) return;
  touch();
  epoch++;
  worker.postMessage({ type: "cancel", epoch: epoch - 1 });
  stopSources();
  const c = audioContext();
  if (c.state === "suspended") await c.resume().catch(() => {});
  const s = session;
  s.index = index;
  s.items = buildItems(s.chunks, index);
  s.itemPos = 0;
  s.playhead = c.currentTime + 0.02;
  s.generatedUpTo = -1;
  s.ready = [];
  s.started = false;
  s.prebuffer = Math.max(1, Math.min(prebuffer, (settings.lookahead ?? 8) + 1, s.items.length));
  s.genStats = { genMs: 0, audioSec: 0 };
  s.status = "buffering";
  emitState();
  pump();
}

function stopSources() {
  if (!session) return;
  for (const { src } of session.sources.values()) {
    try {
      src.onended = null;
      src.stop();
    } catch {}
  }
  session.sources.clear();
}

function stopSession(status = "stopped", emit = true) {
  if (!session) return;
  touch();
  epoch++;
  worker.postMessage({ type: "cancel", epoch: epoch - 1 });
  stopSources();
  session.status = status;
  const s = session;
  session = null;
  cache.clear();
  if (emit) emitState({ endedSession: { tabId: s.tabId, status } });
}

async function ensureAudio(itemIdx, myEpoch) {
  const item = session.items[itemIdx];
  const key = `${item.chunkIdx}:${item.subIdx}|${voiceKey()}`;
  if (cache.has(key)) {
    const hit = cache.get(key);
    return { audio: hit.audio, words: hit.words, ms: 0 };
  }
  if (model.status !== "ready") await ensureModel(); // e.g. unloaded during a long pause
  const r = await call({
    type: "generate",
    epoch: myEpoch,
    text: item.text,
    options: {
      voice: settings.voice,
      speed: settings.speed,
      blendVoice: settings.blendVoice,
      blendRatio: settings.blendRatio,
      skipCitations: settings.skipCitations !== false,
    },
  });
  const entry = { audio: r.audio, words: r.words || [] };
  cache.set(key, entry);
  // Evict audio we've already played.
  if (session) {
    for (const k of cache.keys()) {
      const ci = Number(k.split(":")[0]);
      if (ci < session.index - 1) cache.delete(k);
    }
  }
  return { audio: entry.audio, words: entry.words, ms: r.ms || 0 };
}

async function pump() {
  if (!session || session.pumping) return;
  session.pumping = true;
  const myEpoch = epoch;
  const s = session;
  const flushReady = () => {
    for (const { idx, audio, words } of s.ready) scheduleItem(idx, audio, words);
    s.ready = [];
    s.started = true;
  };
  try {
    while (session === s && epoch === myEpoch) {
      const idx = s.generatedUpTo + 1;
      const bufferedAheadSec = s.started && ctx ? Math.max(0, s.playhead - ctx.currentTime) : 0;
      const lookaheadLimit = Math.max(1, Number(settings.lookahead) || 2);
      const maxBufferSec = lookaheadLimit <= 3 ? 10 : lookaheadLimit * 4;
      if (idx >= s.items.length || (s.started && (idx - s.itemPos > lookaheadLimit || bufferedAheadSec >= maxBufferSec))) {
        if (s.ready.length) flushReady(); // nothing more to generate right now → start whatever we have
        break;
      }
      let audio;
      let words = [];
      try {
        const res = await ensureAudio(idx, myEpoch);
        audio = res.audio;
        words = res.words || [];
        if (s.genStats && session === s && res.ms > 0) {
          const itemSec = audio.length / SAMPLE_RATE;
          s.genStats.genMs += res.ms;
          s.genStats.audioSec += itemSec;
          if (itemSec >= 1.5 && (s.started || idx > 0)) {
            const itemRtf = res.ms / 1000 / itemSec;
            engineRtf = engineRtf === null ? itemRtf : engineRtf * 0.65 + itemRtf * 0.35;
          }
        }
        s.failures = 0;
      } catch (err) {
        if (err?.cancelled || session !== s || epoch !== myEpoch) return;
        console.warn("generation failed for item", idx, err);
        s.failures = (s.failures || 0) + 1;
        if (s.failures >= 3) {
          // Something is wrong with the engine (GPU lost, worker crashed…) — stop instead of silently skipping everything.
          const tabId = s.tabId;
          stopSession("error", false);
          emitState({ endedSession: { tabId, status: "error" }, error: `Speech synthesis failed: ${trimErr(err)}. Try Settings → Reload model, or switch the compute device to CPU.` });
          return;
        }
        audio = new Float32Array(0); // skip this item but keep going
      }
      if (session !== s || epoch !== myEpoch) return;
      s.generatedUpTo = idx;
      s.ready.push({ idx, audio, words });
      if (!s.started && s.ready.length >= s.prebuffer && s.genStats && s.genStats.audioSec > 0) {
        // Time-budget zero-stutter check using steady-state engineRtf (avoiding false prebuffering
        // from a one-time cold JIT/shader compile spike on item #0).
        const nextItem = s.items[idx + 1];
        if (nextItem) {
          const curRatio = s.genStats.genMs / 1000 / s.genStats.audioSec;
          const baseRtf = engineRtf ?? (model.device === "webgpu" ? 0.3 : 0.45);
          const ratio = Math.min(2.5, Math.max(0.25, s.ready.length === 1 ? Math.min(curRatio, baseRtf * 1.15) : curRatio));
          const bufSec = s.ready.reduce((sum, item) => sum + item.audio.length / SAMPLE_RATE, 0);
          const nextAudioEstSec = Math.max(1.2, nextItem.text.length / 15.5);
          const margin = 1.15;
          const neededSec = nextAudioEstSec * ratio * margin;
          const maxPre = Math.min((settings.lookahead ?? 8) + 1, s.items.length);
          if (bufSec < neededSec && s.prebuffer < maxPre) {
            s.prebuffer = Math.min(maxPre, s.prebuffer + 1);
          }
        }
      }
      if (s.started || s.ready.length >= s.prebuffer) flushReady();
      else emitState(); // progress of the head start
    }
  } finally {
    if (session === s) {
      s.pumping = false;
      // Someone (seek / voice change) bumped the epoch while we were awaiting → run again for the new epoch.
      if (epoch !== myEpoch) pump();
    }
  }
}

function scheduleItem(itemIdx, audio, words = []) {
  const s = session;
  const item = s.items[itemIdx];
  const c = audioContext();
  const gap = itemGapSec(item);
  const len = Math.max(1, audio.length);
  const buffer = c.createBuffer(1, len, SAMPLE_RATE);
  if (audio.length) buffer.copyToChannel(audio, 0);
  const src = c.createBufferSource();
  src.buffer = buffer;
  src.connect(gain);
  const startAt = Math.max(s.playhead, c.currentTime + 0.005);
  const duration = buffer.duration;
  s.sources.set(itemIdx, { src, startAt, duration, chunkIdx: item.chunkIdx, isLastOfChunk: item.isLastOfChunk, item, words });
  s.playhead = startAt + duration + gap;
  src.onended = () => {
    if (session !== s || s.sources.get(itemIdx)?.src !== src) return;
    s.sources.delete(itemIdx);
    onItemEnded(itemIdx);
  };
  src.start(startAt);
  if (itemIdx === s.itemPos) {
    s.index = item.chunkIdx;
    s.status = c.state === "running" ? "playing" : "paused";
    emitState();
  }
}

function onItemEnded(itemIdx) {
  const s = session;
  if (!s) return;
  const next = itemIdx + 1;
  if (next >= s.items.length) {
    touch();
    s.status = "ended";
    const ended = s;
    session = null;
    cache.clear();
    emitState({ endedSession: { tabId: ended.tabId, status: "ended" } });
    return;
  }
  s.itemPos = next;
  s.index = s.items[next].chunkIdx;
  s.status = s.sources.has(next) ? (ctx?.state === "running" ? "playing" : "paused") : "buffering";
  emitState();
  pump();
}

async function pause() {
  if (!session || !ctx) return;
  touch();
  await ctx.suspend();
  session.status = "paused";
  emitState();
}

async function resume() {
  if (!session || !ctx) return;
  touch();
  await ctx.resume();
  session.status = session.sources.has(session.itemPos) ? "playing" : "buffering";
  emitState();
  pump();
}

async function toggle() {
  if (!session) return;
  if (session.status === "paused") return resume();
  return pause();
}

function seek(delta) {
  if (!session) return;
  const target = Math.min(session.chunks.length - 1, Math.max(0, session.index + delta));
  if (ctx?.state === "suspended") ctx.resume().catch(() => {});
  startFrom(target);
}

function seekTo(index) {
  if (!session) return;
  if (ctx?.state === "suspended") ctx.resume().catch(() => {});
  startFrom(Math.min(session.chunks.length - 1, Math.max(0, index)));
}

/** Voice/speed changed: keep the item currently playing, regenerate everything after it. */
function applyVoiceChange() {
  if (!session) return;
  const s = session;
  epoch++;
  worker.postMessage({ type: "cancel", epoch: epoch - 1 });
  const current = s.sources.get(s.itemPos);
  for (const [idx, entry] of [...s.sources]) {
    if (idx !== s.itemPos) {
      try {
        entry.src.onended = null;
        entry.src.stop();
      } catch {}
      s.sources.delete(idx);
    }
  }
  const c = audioContext();
  const gap = current ? itemGapSec(current.item) : (settings.sentenceGap ?? 0.16);
  s.playhead = current ? current.startAt + current.duration + gap : c.currentTime + 0.02;
  s.ready = [];
  s.started = true; // keep audio flowing; no new head start needed
  s.generatedUpTo = s.itemPos;
  if (!current) {
    // nothing is playing right now → restart the current item with the new voice
    s.generatedUpTo = s.itemPos - 1;
  }
  pump();
}

// ---------- preview ----------
let previewSrc = null;
async function preview({ voice, text }) {
  touch();
  await ensureModel();
  const sample = text || "Hi there! This is how I sound. I can read any web page for you, right here in your browser.";
  const r = await call({
    type: "generate",
    epoch: -1,
    text: sample,
    options: { voice: voice || settings.voice, speed: settings.speed, blendVoice: settings.blendVoice, blendRatio: settings.blendRatio },
  });
  const c = audioContext();
  if (c.state === "suspended") await c.resume().catch(() => {});
  if (previewSrc) {
    try {
      previewSrc.stop();
    } catch {}
  }
  // Don't talk over an active reading session: pause it and resume when the sample ends.
  const pausedSession = session && session.status !== "paused" ? session : null;
  if (pausedSession) await pause();
  // The main context may now be suspended → play the preview through its own short-lived context.
  const pctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const buffer = pctx.createBuffer(1, Math.max(1, r.audio.length), SAMPLE_RATE);
  if (r.audio.length) buffer.copyToChannel(r.audio, 0);
  const src = pctx.createBufferSource();
  src.buffer = buffer;
  const pg = pctx.createGain();
  pg.gain.value = settings.volume ?? 1;
  src.connect(pg).connect(pctx.destination);
  src.onended = () => {
    pctx.close().catch(() => {});
    if (pausedSession && session === pausedSession && session.status === "paused") resume();
  };
  src.start();
  previewSrc = src;
  return { ok: true, ms: r.ms };
}

// ---------- WAV export ----------
let exportJob = null;
async function exportWav({ chunks, filename, saveAs = true }) {
  if (exportJob) throw new Error("An export is already running");
  touch();
  exportJob = { index: 0, total: chunks.length, cancelled: false };
  emitState();
  try {
    await ensureModel();
    const parts = [];
    let totalLen = 0;
    const gap = new Float32Array(Math.round(SAMPLE_RATE * (settings.sentenceGap ?? 0.12)));
    for (let i = 0; i < chunks.length; i++) {
      if (exportJob.cancelled) throw new Error("Export cancelled");
      const r = await call({
        type: "generate",
        epoch: -1,
        text: toSpeechText(chunks[i].text),
        options: { voice: settings.voice, speed: settings.speed, blendVoice: settings.blendVoice, blendRatio: settings.blendRatio },
      });
      parts.push(r.audio, gap);
      totalLen += r.audio.length + gap.length;
      exportJob.index = i + 1;
      throttledEmit();
    }
    const all = new Float32Array(totalLen);
    let off = 0;
    for (const p of parts) {
      all.set(p, off);
      off += p.length;
    }
    const blob = new Blob([encodeWav(all)], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    await chrome.runtime.sendMessage({ target: "background", type: "download", url, filename, saveAs });
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return { ok: true, seconds: totalLen / SAMPLE_RATE };
  } finally {
    exportJob = null;
    touch();
    emitState();
  }
}

// ---------- cache management ----------
async function cacheInfo() {
  const out = { entries: 0, bytes: 0 };
  try {
    const c = await caches.open("transformers-cache");
    const keys = await c.keys();
    for (const req of keys) {
      const res = await c.match(req);
      if (!res) continue;
      out.entries++;
      const len = Number(res.headers.get("content-length"));
      if (len) out.bytes += len;
      else out.bytes += (await res.clone().arrayBuffer()).byteLength;
    }
  } catch (e) {
    out.error = String(e);
  }
  return out;
}
async function clearCache() {
  stopSession("stopped");
  try {
    await call({ type: "dispose" });
  } catch {}
  model.status = "unloaded";
  model.device = null;
  model.dtype = null;
  await caches.delete("transformers-cache");
  emitState();
  return { ok: true };
}

// ---------- state broadcasting ----------
function publicState(extra) {
  const curSrc = session?.sources?.get(session.itemPos);
  const activeWords =
    curSrc?.words?.length && ctx
      ? {
          chunkIdx: curSrc.chunkIdx,
          charOffset: curSrc.item.charOffset || 0,
          elapsedMs: Math.round((ctx.currentTime - curSrc.startAt) * 1000),
          sentAt: Date.now(),
          words: curSrc.words,
        }
      : null;
  return {
    model: { ...model, webgpu, threads: hwThreads, idleUnload: Number(settings.idleUnload) },
    session: session
      ? {
          tabId: session.tabId,
          title: session.title,
          index: session.index,
          total: session.chunks.length,
          status: session.status,
          text: session.chunks[session.index]?.text || "",
          preparing: !session.started ? { ready: session.ready.length, target: session.prebuffer } : null,
          activeWords,
        }
      : null,
    export: exportJob ? { index: exportJob.index, total: exportJob.total } : null,
    settings: { voice: settings.voice, speed: settings.speed },
    ...extra,
  };
}
function emitState(extra) {
  updateMediaSession();
  chrome.runtime.sendMessage({ target: "background", type: "state", state: publicState(extra) }).catch(() => {});
}
let emitTimer = null;
function throttledEmit() {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    emitState();
  }, 120);
}

// ---------- message handling ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== TARGET) return false;
  handle(msg)
    .then((r) => sendResponse({ ok: true, result: r }))
    .catch((err) => sendResponse({ ok: false, error: trimErr(err) }));
  return true;
});

async function handle(msg) {
  switch (msg.type) {
    case "settings": {
      const prev = settings;
      settings = { ...DEFAULT_SETTINGS, ...msg.settings };
      if (gain) gain.gain.value = settings.volume ?? 1;
      const modelChanged = prev.device !== settings.device || prev.dtype !== settings.dtype;
      const voiceChanged =
        prev.voice !== settings.voice ||
        prev.speed !== settings.speed ||
        prev.blendVoice !== settings.blendVoice ||
        prev.blendRatio !== settings.blendRatio ||
        prev.skipCitations !== settings.skipCitations;
      if (modelChanged && model.status !== "unloaded") await reloadModel();
      else if (voiceChanged) applyVoiceChange();
      emitState();
      return;
    }
    case "preload":
      if (msg.settings) settings = { ...DEFAULT_SETTINGS, ...msg.settings };
      touch();
      ensureModel({ warmup: true }).catch(() => {});
      return;
    case "unload":
      if (session) throw new Error("Can't unload while reading");
      await unloadModel("requested");
      return;
    case "play":
      if (msg.settings) settings = { ...DEFAULT_SETTINGS, ...msg.settings };
      await play(msg);
      return;
    case "pause":
      return pause();
    case "resume":
      return resume();
    case "toggle":
      return toggle();
    case "stop":
      return stopSession("stopped");
    case "next":
      return seek(+1);
    case "prev":
      return seek(-1);
    case "seekTo":
      return seekTo(msg.index);
    case "getState":
      return publicState();
    case "preview":
      return preview(msg);
    case "exportWav":
      return exportWav(msg);
    case "cancelExport":
      if (exportJob) exportJob.cancelled = true;
      return;
    case "cacheInfo":
      return cacheInfo();
    case "clearCache":
      return clearCache();
    case "reloadModel":
      touch();
      return reloadModel();
    case "ping":
      return "pong";
    default:
      throw new Error(`Unknown offscreen message: ${msg.type}`);
  }
}

// Let the service worker know we're alive (it will push settings and maybe ask for a preload).
chrome.runtime.sendMessage({ target: "background", type: "offscreenReady" }).catch(() => {});
