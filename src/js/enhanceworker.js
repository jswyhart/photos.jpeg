/* =====================================================================
 * photos.jpeg — the picture-to-picture models' own thread (AI noise
 * reduction, AI upscaling).
 *
 * Loads the WebGPU build of ONNX Runtime Web and runs a model on the
 * graphics card — the power-saving one or the fast one, as asked — and on
 * the processor when there is no usable graphics card. The runtime and the
 * models are files of vendor/ml; those this build does not carry are served
 * from the data folder once they have been downloaded (enhance.js asks).
 *
 * in:  { id, file, input: Float32Array, dims: [1, 3, h, w], device: 'gpu' | 'igpu' | 'cpu' }
 *      or, for a model with several inputs or whole-number ones (the fill model takes a picture and a mask as bytes):
 *      { id, file, inputs: [{ type: 'uint8' | 'float32', data, dims }, …] in the model's own order, device }
 * out: { id, data: Float32Array (Uint8Array from a model that answers in bytes), dims, backend: 'webgpu' | 'wasm', adapter } or { id, error }
 *      { id, op: 'drop' } forgets the loaded models (their memory on the graphics card is given back)
 * ===================================================================== */
const base = new URL('../vendor/ml/', import.meta.url).href;
let ortPromise = null, adapterName = '';
const sessions = new Map();      // file|device → Promise<{ s, backend }>

function runtime(device) {
  if (!ortPromise) {
    ortPromise = import(base + 'ort.webgpu.min.mjs').then(async (ort) => {
      ort.env.wasm.wasmPaths = base;
      ort.env.wasm.numThreads = 1;        // helper threads cannot be started from inside a worker in this app
      if (device !== 'cpu' && self.navigator && navigator.gpu) {
        try {
          const powerPreference = device === 'igpu' ? 'low-power' : 'high-performance';
          const adapter = await navigator.gpu.requestAdapter({ powerPreference });
          if (adapter) {
            const i = adapter.info || {};
            adapterName = [i.vendor, i.architecture, i.description || i.device].filter(Boolean).join(' ').trim();
            try { ort.env.webgpu.powerPreference = powerPreference; } catch (_) { }
            try { ort.env.webgpu.adapter = adapter; } catch (_) { }
          }
        } catch (_) { /* the runtime asks for an adapter itself */ }
      }
      return ort;
    }).catch((e) => { ortPromise = null; throw e; });
  }
  return ortPromise;
}

function session(file, device) {
  const key = file + '|' + device;
  if (!sessions.has(key)) {
    sessions.set(key, (async () => {
      const ort = await runtime(device);
      let last = null;
      for (const ep of device === 'cpu' ? ['wasm'] : ['webgpu', 'wasm']) {
        try { return { s: await ort.InferenceSession.create(base + file, { executionProviders: [ep], graphOptimizationLevel: 'all' }), backend: ep }; }
        catch (e) { last = e; }
      }
      throw last || new Error('no backend');
    })().catch((e) => { sessions.delete(key); throw e; }));
  }
  return sessions.get(key);
}

let chain = Promise.resolve();
self.onmessage = (ev) => {
  const m = ev.data;
  chain = chain.then(async () => {
    try {
      if (m.op === 'drop') {
        for (const p of sessions.values()) { try { const x = await p; if (x.s.release) await x.s.release(); } catch (_) { } }
        sessions.clear();
        self.postMessage({ id: m.id, dropped: true });
        return;
      }
      const ort = await runtime(m.device), { s, backend } = await session(m.file, m.device);
      const feeds = {};
      if (m.inputs) m.inputs.forEach((x, i) => { feeds[s.inputNames[i]] = new ort.Tensor(x.type || 'float32', x.data, x.dims); });
      else feeds[s.inputNames[0]] = new ort.Tensor('float32', m.input, m.dims);
      const out = await s.run(feeds);
      const t = out[s.outputNames[0]];
      const data = t.data instanceof Uint8Array ? new Uint8Array(t.data) : new Float32Array(t.data);
      const dims = Array.from(t.dims);
      if (t.dispose) try { t.dispose(); } catch (_) { }
      self.postMessage({ id: m.id, data, dims, backend, adapter: backend === 'webgpu' ? adapterName : '' }, [data.buffer]);
    } catch (e) {
      self.postMessage({ id: m.id, error: String(e && e.message || e) });
    }
  });
};
