/**
 * Inference worker: ONNX Runtime Web (WASM, single-threaded) with the BirdNET
 * audio model and its geomodel, off the main thread so the page stays responsive.
 *
 * Messages in (each answered with { id, ... } or { id, error }):
 *   { id, type: 'init', ortModule, wasmPaths }
 *   { id, type: 'load', name, model: ArrayBuffer, input, output, sessionConfig }
 *   { id, type: 'run', name, data: Float32Array, dims }
 */
let ort = null;
const sessions = new Map();

const handlers = {
  async init(msg) {
    ort = await import(msg.ortModule);
    ort.env.wasm.wasmPaths = msg.wasmPaths;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.logLevel = 'error';
    return [{}];
  },

  async load(msg) {
    const session = await ort.InferenceSession.create(new Uint8Array(msg.model), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      ...(msg.sessionConfig && { extra: msg.sessionConfig }),
    });
    sessions.set(msg.name, { session, input: msg.input, output: msg.output });
    return [{}];
  },

  async run(msg) {
    const s = sessions.get(msg.name);
    if (!s) throw new Error(`model "${msg.name}" is not loaded`);
    const out = await s.session.run({ [s.input]: new ort.Tensor('float32', msg.data, msg.dims) }, [s.output]);
    const scores = Float32Array.from(out[s.output].data);
    return [{ scores }, [scores.buffer]];
  },
};

self.onmessage = async ({ data: msg }) => {
  try {
    const t0 = performance.now();
    const [result, transfer] = await handlers[msg.type](msg);
    self.postMessage({ id: msg.id, ms: performance.now() - t0, ...result }, transfer || []);
  } catch (err) {
    self.postMessage({ id: msg.id, error: String(err?.message || err) });
  }
};
