// AR Laser Tag – on-phone person detection (v11).
// Runs the YOLOv10n detector with ONNX Runtime Web: WebGPU first (the phone's graphics chip),
// WebAssembly as the fallback. The model is downloaded once and kept on the phone (Cache API),
// so later games start instantly and work without re-downloading.
(() => {
'use strict';
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist/';
const HF = 'https://huggingface.co/onnx-community/yolov10n/resolve/main/onnx/';
const CACHE = 'arlt-models-v1';
const N = 640;                     // the model's fixed input size
const PERSON = 0, MIN_SCORE = 0.35;

const V = { ready: false, loading: false, backend: '', model: '', progress: 0, mb: 0, cached: false, error: '', ms: 0 };
let ort = null, sess = null, busy = false;
const cv = document.createElement('canvas'); cv.width = cv.height = N;
const cx = cv.getContext('2d', { willReadFrequently: true });
const input = new Float32Array(3 * N * N);

// Download a file once and keep it on the phone; report progress 0..1.
async function cachedBytes(url, onProg) {
  let c = null;
  try { c = await caches.open(CACHE); } catch (e) { /* private mode: no cache */ }
  if (c) { const hit = await c.match(url); if (hit) { onProg(1); return { buf: new Uint8Array(await hit.arrayBuffer()), cached: true }; } }
  const r = await fetch(url, { mode: 'cors' });
  if (!r.ok) throw new Error('AI model download failed (' + r.status + ')');
  const total = +r.headers.get('content-length') || 0;
  let buf;
  if (r.body && r.body.getReader && total) {
    const rd = r.body.getReader(), parts = []; let got = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; onProg(Math.min(0.99, got / total)); }
    buf = new Uint8Array(got); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  } else buf = new Uint8Array(await r.arrayBuffer());
  onProg(1);
  if (c) { try { await c.put(url, new Response(buf.slice(), { headers: { 'content-type': 'application/octet-stream' } })); } catch (e) {} }
  return { buf, cached: false };
}

async function gpuInfo() {
  if (!navigator.gpu) return null;
  try { const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); return a ? { f16: a.features.has('shader-f16') } : null; } catch (e) { return null; }
}

async function init(onChange) {
  if (V.ready || V.loading) return;
  V.loading = true; V.error = ''; const tell = () => { try { onChange && onChange(V); } catch (e) {} };
  tell();
  try {
    ort = await import(ORT + 'ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = ORT;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    const gpu = await gpuInfo();
    // WebGPU with half precision when the chip supports it (smaller and faster), else full precision
    const plans = [];
    if (gpu) plans.push({ ep: 'webgpu', file: gpu.f16 ? 'model_fp16.onnx' : 'model.onnx' });
    plans.push({ ep: 'wasm', file: 'model.onnx' });
    for (const p of plans) {
      try {
        V.model = p.file; V.mb = p.file === 'model_fp16.onnx' ? 4.7 : 9.4; tell();
        const { buf, cached } = await cachedBytes(HF + p.file, (x) => { V.progress = x; tell(); });
        V.cached = cached;
        sess = await ort.InferenceSession.create(buf, { executionProviders: [p.ep], graphOptimizationLevel: 'all' });
        V.backend = p.ep;
        await runRaw(); // warm up (the first WebGPU run compiles its shaders)
        break;
      } catch (e) { sess = null; V.error = String((e && e.message) || e).slice(0, 160); }
    }
    if (!sess) throw new Error(V.error || 'no engine');
    V.ready = true; V.error = '';
  } catch (e) { V.error = String((e && e.message) || e).slice(0, 160); }
  V.loading = false; tell();
}

async function runRaw() {
  const t = new ort.Tensor('float32', input, [1, 3, N, N]);
  const o = await sess.run({ [sess.inputNames[0]]: t });
  return o[sess.outputNames[0]].data; // [300 x (x1, y1, x2, y2, score, class)]
}

function fill() {
  const d = cx.getImageData(0, 0, N, N).data, A = N * N;
  for (let i = 0, p = 0; i < A; i++, p += 4) { input[i] = d[p] / 255; input[i + A] = d[p + 1] / 255; input[i + 2 * A] = d[p + 2] / 255; }
}

// Find people in what the screen shows. The camera picture is drawn "cover" style on a W x H screen;
// the detector looks at the biggest centred square of it (where the crosshair is), at full detail.
// Returns boxes in screen pixels, or null if a frame is already being processed.
async function detect(video, W, H) {
  if (!V.ready || busy || !video.videoWidth) return null;
  busy = true;
  try {
    const vw = video.videoWidth, vh = video.videoHeight, s = Math.max(W / vw, H / vh), ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
    const side = Math.min(W, H) / s, sx = (W / 2 - ox) / s - side / 2, sy = (H / 2 - oy) / s - side / 2;
    cx.drawImage(video, sx, sy, side, side, 0, 0, N, N);
    fill();
    const t0 = performance.now(), d = await runRaw(); V.ms = V.ms ? V.ms * 0.8 + (performance.now() - t0) * 0.2 : performance.now() - t0;
    return decode(d, (x) => ox + (sx + x * side / N) * s, (y) => oy + (sy + y * side / N) * s);
  } finally { busy = false; }
}

// The same detector on a still picture (used by the self-test): the whole picture, padded to a square.
async function detectImage(img) {
  if (!V.ready) return [];
  while (busy) await new Promise((r) => setTimeout(r, 20));
  busy = true;
  try {
    const sc = N / Math.max(img.width, img.height);
    cx.fillStyle = '#727272'; cx.fillRect(0, 0, N, N); cx.drawImage(img, 0, 0, img.width * sc, img.height * sc);
    fill();
    return decode(await runRaw(), (x) => x / sc, (y) => y / sc);
  } finally { busy = false; }
}

function decode(d, mx, my) {
  const out = [];
  for (let i = 0; i < 300; i++) {
    const k = i * 6;
    if (d[k + 5] !== PERSON || d[k + 4] < MIN_SCORE) continue;
    out.push({ x0: mx(d[k]), y0: my(d[k + 1]), x1: mx(d[k + 2]), y1: my(d[k + 3]), score: d[k + 4] });
  }
  return out;
}

window.LTV = { state: V, init, detect, detectImage };
})();
