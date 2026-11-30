// One Python interpreter per arena. Loading and execution have separate deadlines.
export function createPythonGenerator({
  createWorker = () => new Worker(new URL('./python-worker.js', import.meta.url)),
  loadTimeout = 120000, runTimeout = 3000,
} = {}) {
  let worker, loading, ready = false, queue = Promise.resolve();
  function discard() {
    worker?.terminate();
    worker = loading = undefined;
    ready = false;
  }
  function request(message, timeout) {
    return new Promise((resolve, reject) => {
      const fail = error => { clearTimeout(timer); discard(); reject(error); };
      const timer = setTimeout(() => fail(new Error(message.type === 'init'
        ? 'Python took too long to load. Try again.'
        : 'Python execution timed out. Edit the generator and try again.')), timeout);
      worker.onerror = event => { event.preventDefault?.(); fail(new Error(event.message || 'Python worker failed')); };
      worker.onmessageerror = () => fail(new Error('Could not read the Python worker response'));
      worker.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.error !== undefined) reject(new Error(data.error));
        else resolve(data.redcode);
      };
      try { worker.postMessage(message); } catch (error) { fail(error); }
    });
  }
  function load() {
    if (!loading) {
      worker = createWorker();
      loading = request({ type: 'init' }, loadTimeout)
        .then(() => { ready = true; })
        .catch(error => { discard(); throw error; });
    }
    return loading;
  }
  function generate(source, settings) {
    const run = queue.then(async () => {
      await load();
      return request({ type: 'generate', source, settings }, runTimeout);
    });
    queue = run.catch(() => {});
    return run;
  }
  return { load, generate, ready: () => ready };
}

const python = createPythonGenerator();
export const pythonReady = python.ready;
export const loadPython = python.load;
export const generateFromPython = python.generate;
