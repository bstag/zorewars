// Classic worker because this Pyodide release loads its runtime with importScripts.
const indexURL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
let py;
async function initialize() {
  importScripts(indexURL + 'pyodide.js');
  py = await self.loadPyodide({ indexURL });
  const response = await fetch('../lang/python/zorewars.py');
  if (!response.ok) throw new Error(`Could not load the Python library (HTTP ${response.status})`);
  py.FS.writeFile('/home/pyodide/zorewars.py', await response.text());
}

async function generate(source, settings) {
  py.globals.set('__zw_source', source);
  py.globals.set('__zw_coresize', settings.coreSize);
  py.globals.set('__zw_maxproc', settings.maxProcesses);
  py.globals.set('__zw_maxlen', settings.maxLength);
  py.globals.set('__zw_mindist', settings.minDistance);
  py.globals.set('__zw_maxcycles', settings.maxCycles);
  const torus = settings.topology === 'torus';
  py.globals.set('__zw_sizex', torus ? settings.sizeX : settings.coreSize);
  py.globals.set('__zw_sizey', torus ? (settings.sizeY ?? 1) : 1);
  py.globals.set('__zw_sizez', torus ? (settings.sizeZ ?? 1) : 1);
  return py.runPythonAsync(`
import sys, importlib
if '/home/pyodide' not in sys.path:
    sys.path.insert(0, '/home/pyodide')
import zorewars
importlib.reload(zorewars)
zorewars.no_auto_print()
zorewars.CORESIZE = __zw_coresize
zorewars.MAXPROCESSES = __zw_maxproc
zorewars.MAXLENGTH = __zw_maxlen
zorewars.MINDISTANCE = __zw_mindist
zorewars.MAXCYCLES = __zw_maxcycles
zorewars.SIZEX = __zw_sizex
zorewars.SIZEY = __zw_sizey
zorewars.SIZEZ = __zw_sizez
__zw_globals = {'__name__': '__main__'}
exec(compile(__zw_source, 'warrior.py', 'exec'), __zw_globals)
zorewars.render()
`);
}

self.onmessage = async ({ data }) => {
  try {
    const redcode = data.type === 'init' ? await initialize() : await generate(data.source, data.settings);
    self.postMessage({ redcode });
  } catch (error) {
    self.postMessage({ error: String(error.message ?? error) });
  }
};
