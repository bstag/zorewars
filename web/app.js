import {roundOutcome} from './round-outcome.js';
import {librarySwitchPrompt} from './library-choice.js';
import {conversionTarget,installConversion,conversionStatus,clearConversionStatus} from './conversion-slots.js';
import {createRoundActions} from './round-actions.js';
import {prepareReplay} from './replay.js';
import {recordArenaReplay} from './recorded-replay.js';
import {initializeRemoteImport,initializeLocalSlots} from './startup-slots.js';
import {advanceFrame,sceneNeedsDraw} from './frame-policy.js';
import {paintInspector} from './inspector.js';
import {compileSource,canStartEditedRound,publishCompilation} from './compile-source.js';
import {createJsGenerator} from './js-generator.js';
import {safeGet,safeSet} from './storage.js';
import {runTournament} from './tournament.js';
import {escapeHtml,compileStatusMarkup,generatedListing} from './editor-status.js';
import {selectRenderer,updateRendererControls} from './renderer-choice.js';
// ZoreWars arena: editors, live battle view, inspector and tournaments.

import { compile, VM, DEFAULT_SETTINGS, RULESETS, postMortem, generateFromJS } from '../src/engine/index.js';
import { convertWarrior } from '../src/engine/convert.js';
import { CoreRenderer, ProcessChart, WARRIOR_COLORS, setColorSlots } from './arena.js';
import { CoreView3D } from './arena3d.js';
import { AvatarView } from './avatars.js';
import { Highlights } from './highlights.js';
import { initPicker } from './picker.js';
import { scanLibraryFit } from './library-fit.js';
import { fieldKey, fieldSettings, battlefieldSettings, NO_HILL_RULES } from './battlefield.js';
import { rulesHint } from './rules-hint.js';
import { createBrowserLiveController } from './live.js';
import { generateFromPython, loadPython, pythonReady } from './python.js';
import { createCodeEditor } from './editor.js';
import { initLadder, initSpecies } from './ladder.js';
import './nav.js';

const $ = (id) => document.getElementById(id);
const MAX_SLOTS = 4;
const STORAGE_KEY = 'zorewars.slots.v1';
// Generators (JavaScript, Python) being run: one that never returns hangs the
// tab, and its slot is saved, so it would hang every reload too. A source
// still listed here at the next start is skipped until it is edited.
const GENERATING_KEY = 'zorewars.generating.v1';
const SETTINGS_KEY = 'zorewars.settings.v1';
const LIVE_BACKEND_KEY = 'zorewars.liveBackend.v1';

const TEMPLATES = {
  redcode: `;name My Warrior
;author You
;strategy Describe your plan here.

        ORG     start
start   MOV.I   $0, $1          ; replace me with something cleverer
`,
  javascript: `// Each call emits one Redcode instruction. Use loops, functions and
// constants freely: only the generated Redcode goes into the arena.
name("My Warrior");
author("You");

org("start");
label("start"); mov.i(0, 1);
`,
  python: `# Each call emits one Redcode instruction. Use loops, functions and
# constants freely: only the generated Redcode goes into the arena.
from zorewars import *

name("My Warrior")
author("You")

org("start")
label("start"); mov.i(0, 1)
`,
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  library: [],
  slots: [],
  active: 0,
  vm: null,
  live: null,
  liveGeneration: 0,
  livePending: null,
  liveEpoch: 0,
  livePreference: safeGet(LIVE_BACKEND_KEY) === 'cpu' ? 'cpu' : 'auto',
  roster: [],        // slot indices loaded in the current round
  running: false,
  stepsPerFrame: 1,
  carry: 0,
  round: 0,
  alive: [],
  pinned: -1,
  hover: -1,
  lastStep: null,
  tournament: null,
  dirtyFrame: true,
  sceneDirty: true,
  lastSceneDraw: 0,
  booting: true,
};

// Two views of the core share the canvas: the 2D grid, and a 3D view for
// torus battlefields (automatic when the battlefield has depth; toggleable).
const renderer2d = new CoreRenderer($('core'));
const renderer3d = new CoreView3D($('core'));
// The battle as creatures: each warrior's code is its body (any battlefield).
const avatars = new AvatarView($('core'));
// The same in WebGL (three.js), loaded the first time the Avatars view opens.
// The canvas view above is the fallback, and the "Flat" view.
let avatars3d = null;
let avatars3dState = 'idle';          // 'loading', 'ready' or 'failed'
function loadAvatars3d() {
  if (avatars3dState !== 'idle') return;
  avatars3dState = 'loading';
  import('./avatars3d.js')
    .then(({ AvatarView3D }) => {
      avatars3d = new AvatarView3D($('avatar3d'), $('avatarLabels'));
      avatars3d.onMapChange = (on) => { $('mapToggle').setAttribute('aria-pressed', String(on)); updateShapeButton(); };
      // The avatars' map: the floor, or the core in 3D (remembered in this browser).
      const space = safeGet('zorewars.avatarSpace');
      if (space) avatars3d.spaceChoice = space === 'floor' ? null : space;
      avatars3dState = 'ready';
    })
    .catch((e) => {
      console.warn('3D avatars unavailable, showing the flat view:', e);
      avatars3dState = 'failed';
    })
    .finally(() => { pickRenderer.last = null; pickRenderer(); });
}
let renderer = renderer2d;
// The shape button: in the 3D view, box or doughnut; with the 3D avatars on
// the map of a plane or volume, it cycles their map: floor, box, doughnut.
const SHAPE_LABEL = { floor: '▭ Floor', box: '▢ Box', torus: '◯ Torus' };
const SPACES = ['floor', 'box', 'torus'];
const avatarSpace = () => avatars3d?.space ?? 'floor';
function avatarMapShown(view = renderer) {
  return view === avatars3d && !!avatars3d?.mapOn && !!state.vm?.geo;
}
function updateShapeButton(view = renderer) {
  const b = $('shapeToggle');
  if (avatarMapShown(view)) {
    const nextSpace = SPACES[(SPACES.indexOf(avatarSpace()) + 1) % SPACES.length];
    b.hidden = false;
    b.textContent = SHAPE_LABEL[nextSpace];
    b.title = `The avatars' map: now ${avatarSpace() === 'floor' ? 'the flat floor' : avatarSpace() === 'box' ? 'the core in 3D, as a box' : 'the core in 3D, as the doughnut'}. Click for ${nextSpace === 'floor' ? 'the flat floor' : nextSpace === 'box' ? 'the box' : 'the doughnut'}.`;
    b.setAttribute('aria-pressed', String(avatarSpace() !== 'floor'));
    return;
  }
  const in3d = view === renderer3d;
  b.hidden = !in3d;
  if (!in3d) return;
  b.textContent = renderer3d.shape === 'torus' ? '▢ Box' : '◯ Torus';
  b.setAttribute('aria-pressed', String(renderer3d.shape === 'torus'));
  b.title = renderer3d.shape === 'torus' ? 'Show the battlefield unwrapped, as a box'
    : 'Show the shape the battlefield wraps into: a doughnut (x round the ring, y round the tube, z layers as nested tubes)';
}
// Splashes and sparks where warriors overwrite and kill each other.
const highlights = new Highlights();
function pickRenderer() {
  const {geo,want3d,flat,next} = selectRenderer(state, {avatars,avatars3d,renderer2d,renderer3d}, avatars3dState);
  if (state.avatars && !flat) loadAvatars3d();
  const key = `${!!geo}/${want3d}/${!!state.avatars}/${next === avatars3d}/${flat}`;
  if (key === pickRenderer.last && next === renderer) return;      // nothing changed this frame
  pickRenderer.last = key;
  updateRendererControls($, state, {want3d,flat,geo}, renderer3d, avatars3dState);
  updateShapeButton(next);
  if (next === renderer) return;
  renderer = next;
  renderer3d.active = want3d;
  avatars.active = next === avatars;
  if (avatars3d) avatars3d.active = next === avatars3d;
  $('core').hidden = next === avatars3d;                   // WebGL draws on its own canvas
  $('avatar3d').hidden = next !== avatars3d;
  $('avatarLabels').hidden = next !== avatars3d;
  $('mapToggle').hidden = next !== avatars3d;
  $('core').style.touchAction = want3d || next === avatars ? 'none' : '';      // drags turn the view instead of scrolling
  renderer.layout(state.settings.coreSize, geo);
  updateFollow();
  state.dirtyFrame = true;
}
const chart = new ProcessChart($('chart'));

// ---------------------------------------------------------------- storage

// While typing: at most one write every 400 ms, and always before the page is
// hidden or closed, so no keystroke is lost.
let saveTimer = 0;
function saveSlotsSoon() {
  if (!saveTimer) saveTimer = setTimeout(saveSlots, 400);
}
addEventListener('pagehide', () => { if (saveTimer) saveSlots(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveSlots(); });
function saveSlots() {
  clearTimeout(saveTimer); saveTimer = 0;
  if (state.preview) return;
  safeSet(STORAGE_KEY, state.slots.map(({ language, source, libFile, origin, edited }) => ({ language, source, libFile, origin, edited })));
}

// ---------------------------------------------------------------- library

let catalog = [];
const pendingSources = new Map();

async function loadSources(files) {
  const wanted = new Set(files);
  const results = await Promise.allSettled(catalog.filter(e => wanted.has(e.file)).map(entry => {
    if (entry.source !== undefined) return;
    if (!pendingSources.has(entry.file)) {
      const request = fetch(`../warriors/${entry.file}`).then(async response => {
        if (!response.ok) throw new Error(`${entry.file}: HTTP ${response.status}`);
        entry.source = await response.text();
      }).finally(() => pendingSources.delete(entry.file));
      pendingSources.set(entry.file, request);
    }
    return pendingSources.get(entry.file);
  }));
  state.library = catalog.filter(entry => entry.source !== undefined);
  return results.filter(result => result.status === 'rejected');
}

let loadingPanels;
async function prepareLibraryPanels() {
  if (!loadingPanels) loadingPanels = (async () => {
    const failures = await loadSources(catalog.map(entry => entry.file));
    refreshLibraryFit();
    renderLibrarySelect();
    if (failures.length) {
      const message = `Could not load ${failures.length} library files. Reopen the panel to retry.`;
      $('ladderStatus').textContent = $('speciesInfo').textContent = message;
      log(message);
      return;
    }
    if (!panels.length) panels.push(initLadder(panelContext), initSpecies(panelContext));
    refreshPanels();
  })().finally(() => { loadingPanels = null; });
  return loadingPanels;
}

// Which library warriors can play on the current battlefield (they compile
// there and, on a torus, survive alone): those are listed first, the rest in
// a last group, where picking one explains what it needs and offers to
// switch. Yield within long solo battles as well as between warriors.
const battlefieldKey = (s) => [s.topology ?? 'ring', s.sizeX, s.sizeY, s.sizeZ, s.coreSize, s.maxLength, s.maxProcesses, s.maxCycles, s.dialect, s.pSpace].join('/');
function refreshLibraryFit() {
  const key = battlefieldKey(state.settings) + '/' + state.library.length;
  if (state.libraryFit?.key === key) return;
  state.libraryFit?.controller.abort();
  const job = { key, fit: new Map(), done: false, controller: new AbortController() };
  state.libraryFit = job;
  scanLibraryFit(state.library, state.settings, { signal: job.controller.signal }).then((fit) => {
    // Identity matters when rules change A -> B -> A while a scan is pending.
    if (!fit || state.libraryFit !== job) return;
    job.fit = fit;
    job.done = true;
    renderLibrarySelect();
  }).catch((error) => {
    if (state.libraryFit === job) console.warn('Could not check warrior compatibility:', error);
  });
}
// The library button names the active slot's library warrior (while it is
// unedited); the picker (picker.js) lists the library.
function renderLibrarySelect() {
  const slot = activeSlot();
  const e = slot?.libFile && libraryEntry(slot.libFile)?.source === slot.source ? libraryEntry(slot.libFile) : null;
  $('libraryLabel').textContent = e ? e.name : 'Choose a warrior…';
  state.picker?.refresh();
}
// Whether a library warrior plays on the current battlefield: undefined
// while that is still being checked.
const libraryFits = (e) => (state.libraryFit?.done ? state.libraryFit.fit.get(e.file) !== false : undefined);

function pickLibrary(entry) {
  const slot = activeSlot();
  if (!isPristine(slot) && !confirm('Replace your edits with this warrior?')) return;
  // A warrior for another battlefield (or other rules) offers to switch to its own.
  const field = entry.battlefield ?? 'ring';
  const prompt = librarySwitchPrompt(entry,state.settings,libraryFits(entry));
  const switchTo = prompt && confirm(prompt);
  Object.assign(slot, { language: entry.language, source: entry.source, libFile: entry.file, origin: null, edited: false, compiled: null });
  saveSlots();
  renderEditor();
  if (switchTo) applySettings(battlefieldSettings(field));   // recompiles every slot
  else compileSlot(slot);
}

function libraryEntry(file) {
  return state.library.find((e) => e.file === file);
}

// ---------------------------------------------------------------- slots & compiling

function makeSlot(file) {
  const e = libraryEntry(file);
  return { language: e?.language ?? 'redcode', source: e?.source ?? TEMPLATES.redcode, libFile: e ? file : null, compiled: null, status: 'idle', token: 0 };
}

function generating(source, on) {
  const list = (safeGet(GENERATING_KEY) || []).filter((s) => s !== source);
  safeSet(GENERATING_KEY, on ? [...list, source].slice(-8) : list);
}

const generateJsInWorker = createJsGenerator();
async function compileSlot(slot) {
  const token = ++slot.token;
  slot.status = 'compiling';
  if (slot === activeSlot()) renderEditorStatus();
  const source = slot.source;
  const hung = slot.language !== 'redcode' && (safeGet(GENERATING_KEY) || []).includes(source);
  const result = await compileSource(source, slot.language, {
    compile, pythonReady, loadPython, generateFromPython, generateFromJS: generateJsInWorker, generating, hung,
    getSettings: () => state.settings,
    onPythonLoading: () => {
      slot.statusText = 'Loading Python in your browser (about 10 MB, first time only)…';
      if (slot === activeSlot()) renderEditorStatus();
    },
  });
  if (!publishCompilation(slot, token, result)) return;
  renderTabs();
  if (slot === activeSlot()) renderEditorStatus();
  refreshPanels();
  // Apply edits immediately when the current round has not started or is over.
  if (canStartEditedRound(state)) newRound({ reload: true });
}

function scheduleCompile(slot, delay) {
  clearTimeout(slot.compileTimer);         // per slot: an edit elsewhere must not cancel this one
  slot.compileTimer = setTimeout(() => compileSlot(slot), delay);
}

function activeSlot() {
  return state.slots[state.active];
}

// ---------------------------------------------------------------- editor UI

function renderTabs() {
  const tabs = $('slotTabs');
  tabs.innerHTML = '';
  state.slots.forEach((slot, i) => {
    const b = document.createElement('button');
    b.className = 'tab' + (slot.status === 'error' ? ' err' : '');
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(i === state.active));
    const name = slot.compiled?.ok ? slot.compiled.name : `Warrior ${i + 1}`;
    b.innerHTML = `<span class="dot" style="background:${WARRIOR_COLORS[i]}"></span><span class="label"></span>`;
    b.querySelector('.label').textContent = name;
    b.title = name;
    b.onclick = () => { state.active = i; renderEditor(); };
    tabs.appendChild(b);
  });
  if (state.slots.length < MAX_SLOTS) {
    const add = document.createElement('button');
    add.className = 'tab add';
    add.textContent = '+ Add';
    add.title = 'Add another warrior (up to 4 can battle at once)';
    add.onclick = addSlot;
    tabs.appendChild(add);
  }
  $('removeSlot').disabled = state.slots.length <= 1;
}

function renderEditor() {
  const slot = activeSlot();
  state.editor.setLanguage(slot.language);
  state.editor.setValue(slot.source);
  $('languageSelect').value = slot.language;
  renderLibrarySelect();
  refreshPanels();
  const origin = $('originText');
  origin.hidden = !slot.origin;
  if (slot.origin) {
    origin.innerHTML = slot.origin.url
      ? `Imported from <a href="${escapeHtml(slot.origin.url)}" target="_blank" rel="noopener">${escapeHtml(new URL(slot.origin.url).hostname)}</a>. Kept only in this browser.`
      : / converted to /.test(slot.origin.name) ? `${escapeHtml(slot.origin.name)}.`
      : `Imported from ${escapeHtml(slot.origin.name)}. Kept only in this browser.`;
  }
  renderTabs();
  renderGutter();
  renderEditorStatus();
}

// Errors and warnings appear on their lines in the editor. (For JavaScript
// and Python the line numbers refer to the generated Redcode, so they are
// listed below the editor instead.)
function renderGutter() {
  const slot = activeSlot();
  const c = slot.compiled;
  const marks = slot.language === 'redcode' && c
    ? [...(c.errors || []), ...(c.warnings || []).map((w) => ({ ...w, severity: 'warning' }))]
    : [];
  state.editor.setErrors(marks);
}

function onSourceChange(text) {
  const slot = activeSlot();
  if (!slot) return;                       // typed before the slots were set up
  slot.source = text;
  slot.edited = true;
  saveSlotsSoon();
  scheduleCompile(slot, slot.language === 'python' ? 900 : 250);
}


function renderEditorStatus() {
  const slot = activeSlot();
  const el = $('compileStatus');
  const c = slot.compiled;
  el.innerHTML = compileStatusMarkup(slot);
  const hint = rulesHint(c, { settings: state.settings, entry: libraryEntry(slot.libFile),
    fit: state.libraryFit?.done ? state.libraryFit.fit.get(slot.libFile) : undefined });
  if (hint) {
    el.insertAdjacentHTML('beforeend', `<div class="rules-hint pending">${escapeHtml(hint.text)}<button class="btn" id="useRules">Use these rules</button></div>`);
    $('useRules').onclick = () => applySettings(hint.settings);
  }
  $('strategyText').textContent = c?.ok ? c.strategy.replace(/\s*\n\s*/g, ' ') : '';
  $('convertRow').hidden = !(c?.ok && slot.language === 'redcode');

  const generated = generatedListing(slot, state.settings);
  $('generatedBox').hidden = !generated;
  if (generated) {
    $('generatedCode').textContent = generated.code;
    $('generatedMeta').textContent = generated.meta;
  }
  renderGutter();
}

async function addSlot() {
  if (state.slots.length >= MAX_SLOTS) return;
  const used = new Set(state.slots.map((s) => s.libFile));
  const pick = ['scanner.red', 'vampire.red', 'imp.red', 'sweeper.red', 'stunner.red'].find((f) => !used.has(f)) || 'imp.red';
  await loadSources([pick]);
  if (state.slots.length >= MAX_SLOTS) return;
  const slot = makeSlot(pick);
  state.slots.push(slot);
  state.active = state.slots.length - 1;
  saveSlots();
  renderEditor();
  compileSlot(slot);
}

function removeSlot() {
  if (state.slots.length <= 1) return;
  const slot = activeSlot();
  if (!isPristine(slot) && !confirm(`Remove ${slot.compiled?.name || 'this warrior'} and its edits?`)) return;
  clearTimeout(slot.compileTimer);
  slot.token++;                            // a compile in flight must not publish into a removed slot
  state.slots.splice(state.active, 1);
  state.active = Math.max(0, state.active - 1);
  saveSlots();
  renderEditor();
  newRound();
}


// ---------------------------------------------------------------- importing

const MAX_IMPORT_BYTES = 512 * 1024;

function isPristine(slot) {
  return !slot.source.trim() || state.library.some((x) => x.source === slot.source) ||
    Object.values(TEMPLATES).includes(slot.source) || (!!slot.origin && !slot.edited);
}

function nameFromUrl(url) {
  const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'warrior');
  return base.replace(/\.[^.]+$/, '').replace(/\[\d+\]$/, '') || 'warrior';
}

// Archives rarely send CORS headers, so go through the site's proxy: the dev
// server (npm start) or the Cloudflare Worker, both using cli/remote.js.
// Plain static hosting (such as GitHub Pages) has no proxy: try a direct
// fetch, which works only for hosts that allow it.
async function fetchRemote(url) {
  const r = await fetch(`../api/fetch?url=${encodeURIComponent(url)}`); // relative: works under a sub-path
  if (r.status !== 404) {
    const text = await r.text();
    if (!r.ok) throw new Error(text || `HTTP ${r.status}`);
    return text;
  }
  try {
    const direct = await fetch(url, { mode: 'cors' });
    if (direct.ok) return await direct.text();
    throw new Error(`HTTP ${direct.status}`);
  } catch (e) {
    throw new Error(`Couldn't fetch ${url}: this copy of ZoreWars is on a static host without the archive proxy, and the archive doesn't allow direct downloads. Open the link, save the file and use "Or a file from your computer", or run ZoreWars with "npm start" or on Cloudflare.`);
  }
}

function importIntoSlot(slot, { text, name, url = null, language = 'redcode' }) {
  if (text.length > MAX_IMPORT_BYTES) throw new Error('That file is larger than 512 KB.');
  Object.assign(slot, { language, source: text, libFile: null, origin: { name, url }, edited: false, compiled: null });
  saveSlots();
  if (slot === activeSlot()) renderEditor();
  return compileSlot(slot);
}

function languageOfFile(name) {
  return /\.m?js$/i.test(name) ? 'javascript' : /\.py$/i.test(name) ? 'python' : 'redcode';
}

async function importFile(file, slot = activeSlot()) {
  if (file.size > MAX_IMPORT_BYTES) throw new Error('That file is larger than 512 KB.');
  if (!isPristine(slot) && !confirm(`Replace ${slot.compiled?.name || 'this warrior'} with ${file.name}?`)) return false;
  await importIntoSlot(slot, { text: await file.text(), name: file.name.replace(/\.[^.]+$/, ''), language: languageOfFile(file.name) });
  return true;
}

async function importUrl(url, slot = activeSlot()) {
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http and https URLs are supported.');
  if (/\.(m?js|py|cpp)$/i.test(parsed.pathname)) throw new Error('Only Redcode can be loaded from a URL. Programs are never run from the network.');
  const text = await fetchRemote(url);
  await importIntoSlot(slot, { text, name: nameFromUrl(url), url });
}

async function loadClassics() {
  try {
    const data = await fetch('../warriors/encyclopedia.json').then((r) => r.json());
    const sel = $('classicSelect');
    for (const h of data.hallOfFame) {
      const o = document.createElement('option');
      o.value = h.url;
      o.textContent = `${h.name} (${h.author}, ${h.year})`;
      sel.appendChild(o);
    }
  } catch { /* the dialog still works with URLs and files */ }
}

function wireImport() {
  const dlg = $('importDialog');
  const status = (msg, cls = '') => { $('importStatus').textContent = msg; $('importStatus').className = `import-status ${cls}`; };
  $('importBtn').addEventListener('click', () => {
    status('');
    $('importFile').value = '';
    dlg.showModal();
  });
  $('importCancel').addEventListener('click', () => dlg.close());
  $('classicSelect').addEventListener('change', (e) => { if (e.target.value) { $('importUrl').value = e.target.value; $('importFile').value = ''; } });
  $('importFile').addEventListener('change', () => { if ($('importFile').files.length) $('importUrl').value = ''; });
  $('importForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const file = $('importFile').files[0];
    const url = $('importUrl').value.trim();
    if (!file && !url) { status('Choose a classic, paste a URL or pick a file.', 'bad'); return; }
    $('importGo').disabled = true;
    try {
      if (file) {
        if (await importFile(file)) dlg.close();
      } else {
        if (!isPristine(activeSlot()) && !confirm('Replace your edits in this slot?')) return;
        status('Fetching…', 'pending');
        await importUrl(url);
        dlg.close();
      }
    } catch (err) {
      status(err.message, 'bad');
    } finally {
      $('importGo').disabled = false;
    }
  });

  // Drop a file onto the editor to load it into the active slot.
  const target = $('codeEditor');
  // Capture phase, so file drops are imported here before the code editor
  // (which would insert the file's text) sees them. Dragged text still goes
  // to the editor.
  target.addEventListener('dragover', (e) => {
    if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); target.classList.add('dropping'); }
  }, true);
  target.addEventListener('dragleave', () => target.classList.remove('dropping'));
  target.addEventListener('drop', async (e) => {
    target.classList.remove('dropping');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    try { await importFile(file); } catch (err) { alert(err.message); }
  }, true);
}

// ---------------------------------------------------------------- converting

// Redcode -> JavaScript or Python. The conversion is verified (it must
// compile to exactly the same program) and opens in a new slot when there
// is room, so the two versions can be compared or even fight each other.
async function convertActive(lang) {
  const slot = activeSlot();
  if (slot.language !== 'redcode' || !slot.compiled?.ok) return;
  const status = $('convertStatus');
  const buttons = [...document.querySelectorAll('#convertRow .linkbtn')];
  buttons.forEach((b) => { b.disabled = true; });
  status.textContent = conversionStatus(lang,pythonReady());
  try {
    const toRedcode = lang === 'javascript' ? (code) => generateFromJS(code, state.settings) : (code) => generateFromPython(code, state.settings);
    const r = await convertWarrior(slot.source, lang, { compile, toRedcode, settings: state.settings });
    const target = conversionTarget(state,slot,MAX_SLOTS,makeSlot,confirm);
    if (!target) return;
    const label = installConversion(target,slot,lang,r);
    saveSlots();
    renderEditor();
    await compileSlot(target);
    status.textContent = '';
    log(`Converted <b>${escapeHtml(slot.compiled.name)}</b> to ${label} (${r.level} form, verified identical)`);
  } catch (e) {
    status.textContent = `couldn't convert: ${e.message}`;
  } finally {
    clearConversionStatus(status,buttons);
  }
}

// ---------------------------------------------------------------- battle

// reload: an edit before the first step replaces the round in place (same
// round number and first mover, no new log line).
function newRound({ reload = false } = {}) {
  const inPlace = reload === true && !state.replaying && !!state.vm && state.vm.steps === 0 && state.round > 0;
  stopRunning();
  discardLive();
  const roster = state.slots.map((s, i) => (s.compiled?.ok ? i : -1)).filter((i) => i >= 0);
  state.roster = roster;
  setColorSlots(roster);
  if (!roster.length) {
    state.vm = null;
    forgetRound();
    showOverlay('No runnable warriors', 'Fix the compile errors to start a round.');
    renderScoreboard();
    return;
  }
  const vm = new VM(state.settings);
  vm.enableEvents();
  highlights.reset(vm.size);
  const warriors = roster.map((i) => state.slots[i].compiled);
  // P-space carries over between rounds while the same warriors keep fighting.
  const sameField = state.pspaceOwners?.length === warriors.length && warriors.every((w, k) => w === state.pspaceOwners[k]);
  if (!sameField) {
    state.pspaceOwners = warriors;
    state.pspaces = warriors.map(() => VM.freshPSpace(state.settings));
  }
  const firstTurn = (inPlace ? state.round - 1 : state.round) % warriors.length;
  const pspacesAtStart = state.pspaces.map((ps) => ps.slice()); // for replays
  try {
    const positions = vm.load(warriors, { seed: (Math.random() * 2 ** 32) >>> 0, firstTurn, pspaces: state.pspaces });
    state.roundSetup = { warriors, positions, firstTurn, pspaces: pspacesAtStart, recorder: recordArenaReplay(vm) };
  } catch (e) {
    state.vm = null;
    forgetRound();
    showOverlay('Could not load warriors', e.message);
    return;
  }
  state.vm = vm;
  installLive(vm);
  renderer3d.stopFollowingWarrior();                   // warrior numbers change between rounds
  updateFollow();
  if (!inPlace) state.round++;
  state.replaying = false;
  state.report = null;
  $('pmCard').hidden = true;
  state.alive = vm.warriors.map(() => true);
  state.lastStep = null;
  chart.reset(warriors.length, state.settings.maxCycles);
  chart.sample(0, vm.warriors.map((w) => w.queue.size));
  hideOverlay();
  const skipped = state.slots.length - roster.length;
  if (!inPlace) log(`<b>Round ${state.round}</b> · ${vm.warriors.map((w, k) => `${colorName(k, w.name)} at ${pad4(w.position)}`).join(', ')}${skipped ? ` <span class="muted">(${skipped} skipped: compile errors)</span>` : ''}`);
  renderScoreboard();
  updateCycle();
  state.dirtyFrame = true;
}

// The post-mortem and its replay describe a round that no longer applies.
function forgetRound() {
  state.roundSetup = null;
  state.report = null;
  $('pmCard').hidden = true;
}

function discardLive() {
  state.live?.close(); state.live = null; state.liveGeneration++;
  state.livePending = null; state.carry = 0; roundActions.cancelFinish();
  $('liveBackendStatus').textContent = ''; $('liveBackendStatus').dataset.backend = '';
  $('stepBtn').disabled = false; $('finishBtn').disabled = false;
}
function installLive(vm, playback) {
  const generation = state.liveGeneration;
  const status = $('liveBackendStatus');
  const show = (backend, reason) => {
    if (state.liveGeneration !== generation || state.vm !== vm) return;
    status.textContent = backend === 'initializing' ? 'Preparing GPU…' : backend.toUpperCase();
    status.dataset.backend = backend; status.title = reason ?? '';
    state.dirtyFrame = true;
  };
  const live = playback ?? createBrowserLiveController(vm, { backend: state.livePreference, onBackend: show });
  state.live = live; show(live.backend, live.fallbackReason);
}

function colorName(k, name) {
  const slot = state.roster[k];
  return `<b style="color:${WARRIOR_COLORS[slot]}">${escapeHtml(name)}</b>`;
}
const pad4 = (n) => String(n).padStart(4, '0');

function stepVM(maxSteps, valid) { return roundActions.step(maxSteps, valid); }

function checkDeaths() {
  const vm = state.vm;
  vm.warriors.forEach((w, k) => {
    if (state.alive[k] && !w.alive) {
      state.alive[k] = false;
      log(`${colorName(k, w.name)} eliminated at cycle ${w.diedAt}`);
    }
  });
}

function finishRound() {
  const vm = state.vm;
  stopRunning();
  if (!state.replaying && state.roundSetup) {
    state.roundSetup.endCycle = vm.cycle;
    state.roundSetup.recording = state.roundSetup.recorder?.result();
    state.roundSetup.recorder = null;
  }
  vm.recordResults();
  renderPostMortem(postMortem(vm));
  const outcome = roundOutcome(vm, {replaying:state.replaying,roster:state.roster,colors:WARRIOR_COLORS,touch:touchQuery.matches,colorName});
  log(outcome.log);
  showOverlay(outcome.overlay.title,outcome.overlay.sub,outcome.overlay.color);
  renderScoreboard();
}

// ---------------------------------------------------------------- post-mortem

function renderPostMortem(report) {
  state.report = report;
  const vm = state.vm;
  const nameHtml = (n) => {
    const k = vm.warriors.findIndex((w) => w.name === n);
    return k >= 0 ? colorName(k, n) : escapeHtml(n);
  };
  // Colour warrior names inside report sentences.
  // One pass over the plain text (longest names first), so a name that
  // also occurs inside another name or inside the markup is left alone.
  const names = [...new Set(vm.warriors.map((w) => w.name))].filter(Boolean).sort((a, b) => b.length - a.length);
  const namePattern = names.length ? new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const colorize = (text) => {
    if (!namePattern) return escapeHtml(text);
    let html = '', at = 0;
    for (const m of text.matchAll(namePattern)) {
      html += escapeHtml(text.slice(at, m.index)) + nameHtml(m[0]);
      at = m.index + m[0].length;
    }
    return html + escapeHtml(text.slice(at));
  };
  $('pmSummary').innerHTML = colorize(report.summary);
  $('pmTimeline').innerHTML = report.timeline.map((e) => `<li class="${e.kind}"><b>${e.cycle.toLocaleString()}</b> ${colorize(e.text)}</li>`).join('');
  $('pmBlow').hidden = !report.killingBlow;
  $('pmReplay').hidden = !state.roundSetup;
  const causes = { ownCode: 'its own code or data', enemyCode: 'opponent bombs', emptyCore: 'empty core', divideByZero: 'division by zero' };
  $('pmWarriors').innerHTML = report.warriors.map((w) => {
    const deaths = Object.entries(w.deaths).filter(([k, v]) => k !== 'total' && v).map(([k, v]) => `${v.toLocaleString()} on ${causes[k]}`);
    const running = Object.entries(w.runningProgram).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v.toLocaleString()} running ${colorize(k)}`);
    const rows = w.code.map((c) => `<tr class="${c.changed ? 'changed' : ''}"><td>${pad4(c.addr)}</td><td>${escapeHtml(c.original)}</td><td>${c.changed ? escapeHtml(c.instruction) : '—'}</td><td class="by">${c.changed && c.ownerName ? `${colorize(c.ownerName)} @${c.writtenAtCycle}` : ''}</td></tr>`).join('');
    return `<div class="pm-w"><h4>${nameHtml(w.name)} · ${w.alive ? `alive, ${w.finalProcesses.toLocaleString()} processes` : `eliminated at cycle ${w.diedAt.toLocaleString()}`} (peak ${w.peakProcesses.toLocaleString()})</h4>
      <ul>${w.deaths.total ? `<li>${w.deaths.total.toLocaleString()} process deaths: ${deaths.join('; ')}</li>` : '<li>no process ever died</li>'}${running.length ? `<li>${running.join(', ')}</li>` : ''}</ul>
      <div class="pm-code-wrap"><table class="pm-code"><thead><tr><td>addr</td><td>original</td><td>at the end</td><td class="by">written by</td></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted small">${w.codeIntact}/${w.code.length} of its original instructions unchanged.</p></div>`;
  }).join('');
  $('pmCard').hidden = false;
  if (isPhone() && state.view !== 'details') $('detailsBadge').hidden = false;
}

function showKillingBlow() {
  const blow = state.report?.killingBlow;
  if (!blow) return;
  state.pinned = blow.pc;
  state.dirtyFrame = true;
  $('inspector').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Pause before the end using the saved Wasm history when available.
async function replayEnd(cyclesBefore = 100) {
  const setup = state.roundSetup;
  if (!setup) return;
  const end = setup.endCycle ?? state.vm?.cycle ?? 0;
  stopRunning();
  discardLive();
  const generation = state.liveGeneration;
  let playback;
  const vm = await prepareReplay(state.settings, setup, end, cyclesBefore, {
    isCurrent: () => state.liveGeneration === generation,
    resetHighlights: size => highlights.reset(size),
    recording: setup.recording,
    onRecordedPlayback: saved => { playback = saved; },
  });
  if (!vm) return;
  state.vm = vm;
  installLive(vm, playback);
  state.replaying = true;
  state.lastStep = null;
  state.alive = vm.warriors.map((w) => w.alive);
  chart.reset(vm.warriors.length, state.settings.maxCycles);
  chart.sample(vm.cycle, vm.warriors.map((w) => w.queue.size));
  hideOverlay();
  if (state.report?.killingBlow) state.pinned = state.report.killingBlow.pc;
  log(`<span class="replay-tag">Replay</span> of round ${state.round} paused at cycle ${vm.cycle.toLocaleString()}, ${end - vm.cycle} cycles before the end. Press Step (S) to advance one instruction; the killing-blow cell is pinned.`);
  renderScoreboard();
  updateCycle();
  state.dirtyFrame = true;
}

function showOverlay(title, sub, color) {
  const o = $('overlay');
  o.innerHTML = `<div><div class="big"${color ? ` style="color:${color};text-shadow:0 0 24px ${color}"` : ''}>${escapeHtml(title)}</div><div class="sub">${escapeHtml(sub)}</div></div>`;
  o.hidden = false;
}
function hideOverlay() { $('overlay').hidden = true; }

function startRunning() {
  if (!state.vm) return;
  if (state.vm.done) newRound();
  state.running = true;
  $('runIcon').setAttribute('href', '#i-pause');
  $('runLabel').textContent = 'Pause';
  $('runBtn').setAttribute('aria-label', 'Pause');
}
function stopRunning() {
  state.running = false;
  state.liveEpoch++;
  $('runIcon').setAttribute('href', '#i-play');
  $('runLabel').textContent = 'Run';
  $('runBtn').setAttribute('aria-label', 'Run');
}

const roundActions = createRoundActions(state, {
  setStepDisabled: value => { $('stepBtn').disabled = value; },
  setFinishDisabled: value => { $('finishBtn').disabled = value; },
  checkDeaths, finishRound, sampleChart, updateCycle, stopRunning,
  onError: error => { stopRunning(); log(`Live battle stopped: ${escapeHtml(error.message)}`); },
});
function finishFast() { return roundActions.finish(); }

// ---------------------------------------------------------------- rendering loop

function sampleChart() {
  const vm = state.vm;
  if (vm) chart.sample(vm.cycle, vm.warriors.map((w) => w.queue.size));
}

let pendingHover = null;
function resolveHover() {
  if (!pendingHover) return;
  const [x, y] = pendingHover;
  pendingHover = null;
  const a = renderer.addressAt(x, y);
  if (a !== state.hover) { state.hover = a; state.dirtyFrame = true; }
}

function frame() {
  requestAnimationFrame(frame);           // first, so one bad frame can't stop the loop
  const vm = state.vm;
  const now = performance.now();
  advanceFrame(state, stepVM, now);
  measureSpeed(vm, now);
  if (vm) {
    pickRenderer();
    resolveHover();
    const events = vm.takeEvents();
    highlights.ingest(events, now);
    renderer.ingest?.(vm, events, now);                      // the avatar views animate the hits
  }
  // Two kinds of redraw: `dirtyFrame` (the VM stepped or something changed)
  // redraws everything; an animation (highlights fading, the avatars, a
  // spinning view) only redraws the arena, at most 30 times a second while
  // paused, and not at all while the arena is off screen.
  const scene = sceneNeedsDraw(state, highlights.active, renderer.animating, now);
  if (scene && vm && arenaVisible()) {
    const fade = Math.min(40000, Math.max(24, state.stepsPerFrame * vm.warriors.length * 36));
    renderer.hover = state.hover;
    renderer.pinned = state.pinned;
    renderer.draw(vm, fade, highlights);
    state.sceneDirty = false;
    state.lastSceneDraw = now;
  }
  if (state.dirtyFrame && vm) {
    chart.draw(state.settings.maxProcesses);
    renderScoreboardLive();
    updateCycle();
    renderInspector();
  }
  state.dirtyFrame = false;
}

// Whether the arena can be seen: on a phone only on the Arena tab, and on
// any screen only while it is scrolled into view.
let arenaOnScreen = true;
function arenaVisible() {
  return arenaOnScreen && (!isPhone() || state.view === 'arena');
}
if ('IntersectionObserver' in window) {
  new IntersectionObserver((entries) => {
    arenaOnScreen = entries.some((e) => e.isIntersecting);
    if (arenaOnScreen) state.dirtyFrame = true;
  }).observe(document.querySelector('.arena-panel'));
}

function updateCycle() {
  const vm = state.vm;
  const c = vm ? vm.cycle : 0;
  $('cycleOut').textContent = `Cycle ${c.toLocaleString()} / ${state.settings.maxCycles.toLocaleString()}`;
  $('cycleOut').dataset.steps = String(vm?.steps ?? 0);
  $('cycleBar').style.width = `${Math.min(100, (c / state.settings.maxCycles) * 100)}%`;
}

// Following one warrior through 3D space (tap its card on the scoreboard).
function updateFollow() {
  const k = renderer3d.followWarrior;
  const on = k >= 0 && renderer === renderer3d && !!state.vm?.warriors[k];
  $('followChip').hidden = !on;
  if (on) {
    $('followName').textContent = state.vm.warriors[k].name;
    $('followChip').style.setProperty('--c', WARRIOR_COLORS[state.roster[k]]);
  }
  [...$('scoreboard').children].forEach((card, i) => card.classList.toggle('following', on && i === k));
  $('actionView').setAttribute('aria-pressed', String(renderer3d.follow));
}
function followWarrior(k) {
  const geo = state.vm?.geo;
  if (!geo) return;                                    // the classic ring has no 3D view
  if (renderer3d.followWarrior === k && renderer === renderer3d) {
    renderer3d.stopFollowingWarrior();
  } else {
    if (renderer !== renderer3d) { state.view3d = true; state.avatars = false; pickRenderer(); }   // a plane tilts into 3D
    renderer3d.followWarriorIndex(k, WARRIOR_COLORS[state.roster[k]]);
  }
  updateFollow();
  state.dirtyFrame = true;
}

function renderScoreboard() {
  const sb = $('scoreboard');
  sb.innerHTML = '';
  const vm = state.vm;
  sb.classList.toggle('followable', !!vm?.geo);
  if (!vm) return;
  vm.warriors.forEach((w, k) => {
    const color = WARRIOR_COLORS[state.roster[k]];
    const d = document.createElement('div');
    d.className = 'fighter';
    d.style.setProperty('--c', color);
    d.innerHTML = `<div class="name"></div><div class="meta"><span class="procs"></span><span class="badge"></span></div><div class="bar"><i></i></div>`;
    d.querySelector('.name').textContent = w.name;
    d.querySelector('.name').title = `${w.name} by ${w.author} · ${w.length} instructions${vm.geo ? ' · tap to follow it in 3D' : ''}`;
    if (vm.geo) {                        // the card is a control: follow this warrior in 3D
      d.setAttribute('role', 'button');
      d.tabIndex = 0;
      d.setAttribute('aria-label', `Follow ${w.name} in 3D`);
    }
    sb.appendChild(d);
  });
  renderScoreboardLive();
}

function renderScoreboardLive() {
  const vm = state.vm;
  if (!vm) return;
  const cards = $('scoreboard').children;
  const maxP = state.settings.maxProcesses;
  vm.warriors.forEach((w, k) => {
    const card = cards[k];
    if (!card) return;
    const p = w.queue.size;
    card.querySelector('.procs').textContent = `${p.toLocaleString()} proc${p === 1 ? '' : 's'}`;
    const winner = vm.done && vm.winner === k;
    card.querySelector('.badge').textContent = winner ? 'winner' : w.alive ? (vm.done ? 'survived' : 'alive') : `dead @${w.diedAt}`;
    card.classList.toggle('dead', !w.alive);
    card.classList.toggle('winner', winner);
    card.querySelector('.bar i').style.width = `${(Math.log2(p + 1) / Math.log2(maxP + 1)) * 100}%`;
  });
}

function renderInspector() {
  paintInspector(state, $, colorName, pad4);
}

function log(html) {
  const li = document.createElement('li');
  li.innerHTML = html;
  const ol = $('log');
  ol.prepend(li);
  while (ol.children.length > 200) ol.lastChild.remove();
}

// ---------------------------------------------------------------- settings

const SETTING_INPUTS = {
  coreSize: 'setCoreSize', maxCycles: 'setMaxCycles', maxProcesses: 'setMaxProcesses', maxLength: 'setMaxLength', minDistance: 'setMinDistance',
};
// Custom sizes: any torus up to MAX_CELLS (the 3D view slows down beyond it).
const MAX_CELLS = 200000;
const PRESET_FIELDS = () => [...$('setField').options].map((o) => o.value).filter((v) => v !== 'custom');
// The battlefield the menu describes: a preset, or the custom sizes (null if invalid).
function chosenField() {
  if ($('setField').value !== 'custom') return $('setField').value;
  const [x, y, z] = ['setSizeX', 'setSizeY', 'setSizeZ'].map((id) => $(id).valueAsNumber);
  // The inputs' own max counts too: a row wider than it makes a canvas browsers refuse.
  const tooBig = ['setSizeX', 'setSizeY', 'setSizeZ'].some((id, i) => $(id).max && [x, y, z][i] > Number($(id).max));
  if (![x, y, z].every(Number.isSafeInteger) || x < 4 || y < 2 || z < 1 || tooBig || x * y * z > MAX_CELLS) return null;
  return `torus:${x}x${y}${z > 1 ? `x${z}` : ''}`;
}
function renderCustomField() {
  const custom = $('setField').value === 'custom';
  $('customField').hidden = !custom;
  if (!custom) return;
  const key = chosenField();
  const [x, y, z] = ['setSizeX', 'setSizeY', 'setSizeZ'].map((id) => parseInt($(id).value, 10) || 0);
  $('customInfo').textContent = key
    ? `${(x * y * z).toLocaleString()} cells; warriors up to ${Math.floor(x / 2)} instructions (half a row). Experimental: library warriors written for other sizes may not survive here.`
    : `Width at least 4, height at least 2, at most ${MAX_CELLS.toLocaleString()} cells.`;
  if (key) $('setCoreSize').value = x * y * z;
}
function renderSettings() {
  $('setLiveBackend').value = state.livePreference;
  for (const [k, id] of Object.entries(SETTING_INPUTS)) $(id).value = state.settings[k];
  const key = fieldKey(state.settings);
  $('setField').value = PRESET_FIELDS().includes(key) ? key : 'custom';
  if ($('setField').value === 'custom') [$('setSizeX').value, $('setSizeY').value, $('setSizeZ').value] = [state.settings.sizeX, state.settings.sizeY, state.settings.sizeZ ?? 1];
  renderCustomField();
  $('setRules').value = state.settings.rulesName || '';
  $('setCoreSize').disabled = state.settings.topology === 'torus';   // fixed by the plane's size
}
function applySettings(values) {
  stopRunning(); discardLive();
  state.settings = { ...state.settings, ...values };
  state.view3d = undefined;          // each battlefield opens in its natural view
  if (!state.preview) safeSet(SETTINGS_KEY, state.settings);
  renderSettings();
  renderer.layout(state.settings.coreSize, state.vm?.geo ?? null);
  state.vm = null;
  if (state.tournament) { state.tournament.cancel = true; state.tournament.pool?.close(); }
  forgetRound();
  state.pinned = state.hover = -1;  // cells of the old core
  // All of them are compiling before any finishes, so the round starts once,
  // with every slot compiled for the new rules.
  for (const s of state.slots) s.status = 'compiling';
  state.slots.forEach((s) => compileSlot(s));
  refreshLibraryFit();
}

// ---------------------------------------------------------------- speed

function speedFromSlider(v) {
  // 0..100 -> 0.05 .. 20,000 cycles per frame (exponential)
  return 0.05 * Math.pow(400000, v / 100);
}
const cyclesPerSecond = (perSec) => (perSec < 10 ? `${perSec.toFixed(1)} cyc/s` : perSec < 10000 ? `${Math.round(perSec)} cyc/s` : `${Math.round(perSec / 1000)}k cyc/s`);
function renderSpeed() {
  const target = state.stepsPerFrame * 60;
  const out = $('speedOut');
  // When this machine (or the GPU engine) can't reach the chosen speed, show
  // what it is really doing rather than what was asked for.
  const short = state.running && speedMeter?.rate != null && speedMeter.rate < target * 0.8;
  out.textContent = short ? `${cyclesPerSecond(speedMeter.rate)} (max)` : cyclesPerSecond(target);
  out.title = short ? `Asked for ${cyclesPerSecond(target)}; this is as fast as the round runs here.` : '';
}
// The speed really reached, measured over half-second windows while running.
let speedMeter = null;
function measureSpeed(vm, now) {
  if (!vm || !state.running || vm.done) {
    if (speedMeter) { speedMeter = null; renderSpeed(); }
    return;
  }
  if (speedMeter?.vm !== vm) { speedMeter = { vm, at: now, cycle: vm.cycle, rate: null }; return; }
  const elapsed = now - speedMeter.at;
  if (elapsed < 500) return;
  const cycles = vm.cycle - speedMeter.cycle;
  // A window too long (the tab was hidden) or holding too few cycles (a slow
  // setting) says nothing about what this machine can do: keep the last answer.
  const rate = elapsed <= 1500 && cycles >= 5 ? cycles * 1000 / elapsed : (elapsed > 1500 ? null : speedMeter.rate);
  const changed = rate !== speedMeter.rate;
  speedMeter = { vm, at: now, cycle: vm.cycle, rate };
  if (changed) renderSpeed();
}


// ---------------------------------------------------------------- phone layout

const phoneQuery = matchMedia('(max-width: 860px)');
const touchQuery = matchMedia('(pointer: coarse)');
function isPhone() { return phoneQuery.matches; }

// Phones show one view at a time: arena, code or details.
function setView(view) {
  state.view = view;
  document.body.dataset.view = view;
  for (const b of document.querySelectorAll('#tabbar button')) {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  if (view === 'details') $('detailsBadge').hidden = true;
  if (view === 'arena') { renderer.layout(state.settings.coreSize, state.vm?.geo ?? null); state.dirtyFrame = true; }
  safeSet('zorewars.view', view);
  window.scrollTo(0, 0);
}

// Keys that are awkward on phone keyboards, inserted at the cursor.
const KEYS = {
  redcode: ['\t', '#', '$', '@', '*', '<', '>', '{', '}', ',', ';', '.', ':', '-', '+', 'MOV', 'ADD', 'JMP', 'SPL', 'DAT', 'DJN', 'SEQ'],
  javascript: ['  ', '(', ')', '"', '.', ',', ';', '=', '[', ']', '{', '}', '`', '$', '+', '-'],
  python: ['    ', '(', ')', '"', '.', ',', ':', '=', '[', ']', '_', '#', '+', '-'],
};
function renderKeybar() {
  const lang = activeSlot()?.language || 'redcode';
  const label = (k) => (k === '\t' || /^ +$/.test(k) ? 'Tab' : k);
  $('keybar').innerHTML = `
    <button data-act="left" aria-label="Cursor left"><svg class="icon"><use href="#i-left"/></svg></button>
    <button data-act="right" aria-label="Cursor right"><svg class="icon"><use href="#i-right"/></svg></button>
    <button data-act="undo" aria-label="Undo"><svg class="icon"><use href="#i-undo"/></svg></button>
    ${KEYS[lang].map((k) => `<button data-key="${escapeHtml(k)}" class="${/^[A-Z]{3}$/.test(k) || label(k) === 'Tab' ? 'word' : ''}">${escapeHtml(label(k))}</button>`).join('')}`;
}

function wireMobile() {
  $('tabbar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) setView(b.dataset.view);
  });
  const saved = safeGet('zorewars.view');
  setView(['arena', 'code', 'details'].includes(saved) ? saved : 'arena');

  // On phones the side cards start folded, except the battle log.
  if (isPhone()) {
    $('inspectorCard').open = false;
    $('tourCard').open = false;
  }

  // Symbol bar: shown while the editor has focus on a touch screen, and kept
  // just above the on-screen keyboard.
  const bar = $('keybar');
  // The bar is pinned to the bottom edge of the *visual* viewport, which is
  // where the on-screen keyboard starts. Browsers disagree about how the
  // keyboard changes innerHeight, so nothing is measured from the page bottom.
  // While editing, the tab bar is hidden (it's behind the keyboard anyway).
  const place = () => {
    if (bar.hidden) return;
    const vv = window.visualViewport;
    if (!vv) { bar.style.top = ''; bar.style.bottom = '0px'; return; }
    bar.style.bottom = 'auto';
    bar.style.top = `${Math.round(vv.offsetTop + vv.height - bar.offsetHeight)}px`;
    showViewportDebug();
  };
  let raf = 0;
  const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(place); };
  const editorBox = $('codeEditor');
  editorBox.addEventListener('focusin', () => {
    if (!touchQuery.matches) return;
    renderKeybar();
    document.body.classList.add('editing');
    bar.hidden = false;
    place();
  });
  editorBox.addEventListener('focusout', () => setTimeout(() => {
    if (state.editor.hasFocus()) return;
    bar.hidden = true;
    document.body.classList.remove('editing');
  }, 150));
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);

  // ?debug=viewport shows what the browser reports, for diagnosing
  // keyboard and toolbar behaviour on real phones.
  const debug = new URLSearchParams(location.search).get('debug') === 'viewport';
  function showViewportDebug() {
    if (!debug) return;
    let box = $('vpDebug');
    if (!box) {
      box = document.createElement('pre');
      box.id = 'vpDebug';
      box.style.cssText = 'position:fixed;top:4px;right:4px;z-index:99;margin:0;padding:6px 8px;font:11px/1.4 monospace;background:#000c;color:#0f0;border:1px solid #0f0;border-radius:6px;pointer-events:none';
      document.body.appendChild(box);
    }
    const vv = window.visualViewport;
    const r = bar.getBoundingClientRect();
    box.textContent = [
      `innerH ${window.innerHeight}  clientH ${document.documentElement.clientHeight}`,
      `vv.h ${vv ? Math.round(vv.height) : '-'}  vv.top ${vv ? Math.round(vv.offsetTop) : '-'}  scale ${vv ? vv.scale.toFixed(2) : '-'}`,
      `bar ${Math.round(r.top)}..${Math.round(r.bottom)}  dpr ${devicePixelRatio}`,
    ].join('\n');
  }
  if (debug) {
    window.visualViewport?.addEventListener('resize', showViewportDebug);
    showViewportDebug();
  }
  // pointerdown + preventDefault keeps focus (and the keyboard) in the editor.
  bar.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.preventDefault();
    if (b.dataset.act === 'left') state.editor.moveCursor(-1);
    else if (b.dataset.act === 'right') state.editor.moveCursor(1);
    else if (b.dataset.act === 'undo') state.editor.undo();
    else if (b.dataset.key) state.editor.insert(b.dataset.key);
  });
}

// ---------------------------------------------------------------- events

function wireEvents() {

  state.picker = initPicker({ library: () => state.library, fits: libraryFits, onPick: pickLibrary });
  $('libraryBtn').addEventListener('click', () => {
    state.picker.open();
    prepareLibraryPanels().catch(error => log(escapeHtml(error.message)));
  });
  for (const id of ['ladderCard', 'speciesCard']) $(id).addEventListener('toggle', () => {
    if ($(id).open && (!panels.length || state.library.length < catalog.length)) {
      prepareLibraryPanels().catch(error => log(escapeHtml(error.message)));
    }
  });

  $('languageSelect').addEventListener('change', (e) => {
    const slot = activeSlot();
    const lang = e.target.value;
    const pristine = isPristine(slot);
    slot.language = lang;
    if (pristine) Object.assign(slot, { source: TEMPLATES[lang], libFile: null, origin: null, edited: false });
    slot.compiled = null;
    saveSlots();
    renderEditor();
    compileSlot(slot);
  });

  $('removeSlot').addEventListener('click', removeSlot);
  $('runBtn').addEventListener('click', () => (state.running ? stopRunning() : startRunning()));
  $('stepBtn').addEventListener('click', async () => {
    stopRunning();
    if (!state.vm) return;
    if (state.vm.done) newRound();
    await stepVM(1);
  });
  $('resetBtn').addEventListener('click', newRound);
  $('finishBtn').addEventListener('click', finishFast);
  $('overlay').addEventListener('click', () => { if (state.vm?.done) newRound(); });
  $('pmBlow').addEventListener('click', showKillingBlow);
  $('convertRow').addEventListener('click', (e) => {
    const lang = e.target.closest('.linkbtn')?.dataset.lang;
    if (lang) convertActive(lang);
  });
  $('pmReplay').addEventListener('click', () => replayEnd());

  const speed = $('speed');
  const onSpeed = () => {
    state.stepsPerFrame = speedFromSlider(+speed.value);
    renderSpeed();
    safeSet('zorewars.speed', +speed.value);
  };
  speed.addEventListener('input', onSpeed);
  const savedSpeed = safeGet('zorewars.speed');
  if (typeof savedSpeed === 'number') speed.value = savedSpeed;
  onSpeed();

  for (const canvas of [$('core'), $('avatar3d')]) {
    canvas.addEventListener('mousemove', (e) => {
      if (renderer === renderer3d && renderer3d.pointers.size) return;   // turning the view
      if (renderer === avatars3d && avatars3d.down) return;
      // Resolved once per frame (resolveHover): finding the cell under the
      // pointer can cost a pass over the core, and mice report far more often.
      pendingHover = [e.clientX, e.clientY];
    });
    canvas.addEventListener('mouseleave', () => { pendingHover = null; state.hover = -1; state.dirtyFrame = true; });
    canvas.addEventListener('click', (e) => {
      if (renderer.consumeDrag?.()) return;              // the end of a drag, not a tap
      const a = renderer.addressAt(e.clientX, e.clientY);
      state.pinned = a === state.pinned ? -1 : a;
      state.dirtyFrame = true;
    });
  }

  $('mapToggle').addEventListener('click', () => {
    avatars3d?.setMap(!avatars3d.mapOn);
    state.dirtyFrame = true;
  });
  $('avatarToggle').addEventListener('click', () => {
    state.avatars = !state.avatars;
    pickRenderer();
  });
  $('viewToggle').addEventListener('click', () => {
    if (state.avatars) { state.avatarsFlat = !state.avatarsFlat; pickRenderer(); return; }
    const geo = state.vm?.geo;
    if (!geo) return;
    state.view3d = renderer !== renderer3d;
    pickRenderer();
  });
  // 3D camera and slicing.
  const AXES = ['x', 'y', 'z'];
  const renderSlice = () => {
    const { axis, pos, thick } = renderer3d.slice;
    $('sliceToggle').textContent = axis < 0 ? 'Slice' : `Slice ${AXES[axis]}`;
    $('sliceToggle').setAttribute('aria-pressed', String(axis >= 0));
    $('sliceBar').hidden = axis < 0 || renderer !== renderer3d;
    $('coreWrap').classList.toggle('slicing', !$('sliceBar').hidden);
    if (axis < 0) return;
    const size = renderer3d.sliceSize(axis);
    $('sliceRange').max = String(size - 1);
    $('sliceRange').value = String(pos);
    $('sliceLabel').textContent = thick === 1 ? `${AXES[axis]} ${pos}` : `${AXES[axis]} ${pos}–${(pos + thick - 1) % size}`;
    $('sliceThick').textContent = thick === 1 ? '1 layer' : `${thick} layers`;
  };
  $('sliceToggle').addEventListener('click', () => {
    // all -> z -> y -> x -> all (z first: the depth is what's hardest to see)
    const order = [-1, 2, 1, 0];
    const next = order[(order.indexOf(renderer3d.slice.axis) + 1) % order.length];
    renderer3d.setSlice(next, next < 0 ? 0 : Math.floor(renderer3d.sliceSize(next) / 2), renderer3d.slice.thick);
    renderSlice();
    state.dirtyFrame = true;
  });
  $('sliceRange').addEventListener('input', () => {
    renderer3d.setSlice(renderer3d.slice.axis, +$('sliceRange').value, renderer3d.slice.thick);
    renderSlice();
    state.dirtyFrame = true;
  });
  $('sliceThick').addEventListener('click', () => {
    const t = { 1: 3, 3: 5, 5: 1 }[renderer3d.slice.thick] ?? 1;
    renderer3d.setSlice(renderer3d.slice.axis, renderer3d.slice.pos, t);
    renderSlice();
    state.dirtyFrame = true;
  });
  $('zoomIn').addEventListener('click', () => { renderer3d.zoomBy(1.35); state.dirtyFrame = true; });
  $('zoomOut').addEventListener('click', () => { renderer3d.zoomBy(1 / 1.35); state.dirtyFrame = true; });
  $('fitView').addEventListener('click', () => {
    renderer3d.fit();
    updateFollow();
    state.dirtyFrame = true;
  });
  $('actionView').addEventListener('click', () => {
    renderer3d.setFollow(!renderer3d.follow);
    updateFollow();
    state.dirtyFrame = true;
  });
  $('followStop').addEventListener('click', () => { renderer3d.stopFollowingWarrior(); updateFollow(); state.dirtyFrame = true; });
  const followCard = (e) => {
    const card = e.target.closest('.fighter');
    if (card) followWarrior([...$('scoreboard').children].indexOf(card));
  };
  $('scoreboard').addEventListener('click', followCard);
  $('scoreboard').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.fighter[role="button"]')) { e.preventDefault(); followCard(e); }
  });

  $('spinToggle').addEventListener('click', () => {
    renderer3d.spin = !renderer3d.spin;
    $('spinToggle').setAttribute('aria-pressed', String(renderer3d.spin));
    state.dirtyFrame = true;
  });
  // The shape: the unwrapped box, or the doughnut the torus wraps into
  // (remembered in this browser).
  const showShape = (shape) => {
    renderer3d.setShape(shape);
    updateShapeButton();
    state.dirtyFrame = true;
  };
  $('shapeToggle').addEventListener('click', () => {
    if (avatarMapShown()) {                            // the avatars' map: floor, box, doughnut
      const space = SPACES[(SPACES.indexOf(avatarSpace()) + 1) % SPACES.length];
      safeSet('zorewars.avatarSpace', space);
      avatars3d.setSpace(space === 'floor' ? null : space);
      updateShapeButton();
      state.dirtyFrame = true;
      return;
    }
    const shape = renderer3d.shape === 'torus' ? 'box' : 'torus';
    safeSet('zorewars.shape', shape);
    showShape(shape);
  });
  if (safeGet('zorewars.shape') === 'torus') showShape('torus');

  $('keepRoster').addEventListener('click', () => {
    if (safeGet(STORAGE_KEY)?.length && !confirm('Replace your saved roster with these warriors?')) return;
    state.preview = false;
    saveSlots();
    safeSet(SETTINGS_KEY, state.settings);
    $('previewRoster').hidden = true;
  });
  $('tourBtn').addEventListener('click', () => runTournament(state, $));

  $('applySettings').addEventListener('click', () => {
    const v = {};
    for (const [k, id] of Object.entries(SETTING_INPUTS)) {
      const input = $(id);
      if (input.disabled) continue;
      if (!Number.isSafeInteger(input.valueAsNumber) || !input.reportValidity()) { input.focus(); return; }
      v[k] = input.valueAsNumber;
    }
    const field = chosenField();
    if (!field) { $('setSizeX').focus(); return; }
    state.livePreference = $('setLiveBackend').value === 'cpu' ? 'cpu' : 'auto';
    safeSet(LIVE_BACKEND_KEY, state.livePreference);
    applySettings({ ...v, ...fieldSettings(field) });
  });
  $('setField').addEventListener('change', () => {
    if ($('setField').value === 'custom' && !$('setSizeX').value) {
      // Start from the current battlefield (or a small volume).
      const s = state.settings.topology === 'torus' ? state.settings : { sizeX: 41, sizeY: 20, sizeZ: 9 };
      [$('setSizeX').value, $('setSizeY').value, $('setSizeZ').value] = [s.sizeX, s.sizeY, s.sizeZ ?? 1];
    }
    const f = fieldSettings(chosenField() ?? 'torus:4x2');
    $('setCoreSize').disabled = f.topology === 'torus';
    if (f.coreSize) $('setCoreSize').value = f.coreSize;
    renderCustomField();
  });
  for (const id of ['setSizeX', 'setSizeY', 'setSizeZ']) $(id).addEventListener('input', renderCustomField);
  $('resetSettings').addEventListener('click', () => applySettings({ ...DEFAULT_SETTINGS, ...fieldSettings('ring'), ...NO_HILL_RULES }));
  // Hill rules: a standard hill's settings on the classic ring (94nop, '88
  // with its syntax checks, limited process, 94x); none of them has P-space.
  $('setRules').addEventListener('change', () => {
    const name = $('setRules').value;
    // "94nop@50": a hill's rules with a tournament's length limit.
    const [hill, length] = name.split('@');
    applySettings(name ? { ...fieldSettings('ring'), ...NO_HILL_RULES, ...RULESETS[hill], ...(length ? { maxLength: +length } : {}), rulesName: name } : { ...NO_HILL_RULES });
  });

  document.addEventListener('keydown', (e) => {
    // Not while typing, not on a focused control (Space and Enter belong to
    // it), and not on key repeat (holding R would rebuild the round each time).
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey ||
        e.target.closest('textarea, input, select, button, summary, a[href], [role="button"], [contenteditable], .cm-editor, dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); $('runBtn').click(); }
    else if (e.key === 's' || e.key === 'S') $('stepBtn').click();
    else if (e.key === 'r' || e.key === 'R') newRound();
  });

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { renderer.layout(state.settings.coreSize, state.vm?.geo ?? null); state.dirtyFrame = true; }, 100);
  });
}

// ---------------------------------------------------------------- boot

// Ladder and species map cards (web/ladder.js).
const panels = [];
const panelContext = { library: () => state.library, slots: () => state.slots, activeSlot: () => activeSlot(), settings: () => state.settings };
function refreshPanels() { for (const p of panels) p.refresh(); }

async function boot() {
  const savedSettings = safeGet(SETTINGS_KEY);
  if (savedSettings) state.settings = { ...DEFAULT_SETTINGS, ...savedSettings };
  renderSettings();
  state.editor = await createCodeEditor($('codeEditor'), {
    textarea: $('source'), gutter: $('gutter'), onChange: onSourceChange,
    reservedBottom: () => ($('keybar').hidden ? Infinity : $('keybar').getBoundingClientRect().top),
  });
  wireEvents();
  wireImport();
  wireMobile();
  loadClassics();
  renderer.layout(state.settings.coreSize, state.vm?.geo ?? null);
  let libraryError = null;
  const saved = safeGet(STORAGE_KEY);
  const params = new URLSearchParams(location.search);
  const linked = (params.get('load') || '').split(',').map(file => file.trim()).filter(Boolean);
  showOverlay('Loading…', 'Fetching the warrior library');   // replaced by the first round
  try {
    const response = await fetch('../warriors/index.json');
    if (!response.ok) throw new Error(`Library index: HTTP ${response.status}`);
    catalog = await response.json();
    const requested = linked.filter(file => catalog.some(entry => entry.file === file)).slice(0, MAX_SLOTS);
    const files = params.get('url') ? [params.get('vs'), 'dwarf.red']
      : requested.length ? [...requested, ...(requested.length === 1 ? ['dwarf.red', 'imp.red'] : [])]
      : Array.isArray(saved) && saved.length ? saved.map(slot => slot.libFile)
      : ['dwarf.red', 'mice.red'];
    const failures = await loadSources(files);
    libraryError = failures[0]?.reason;
  } catch (e) {
    libraryError = e;
    console.error(e);
  }
  if ($('ladderCard').open || $('speciesCard').open) prepareLibraryPanels().catch(error => log(escapeHtml(error.message)));
  // ?url=<archive file>&vs=silk.red imports an original to fight a library
  // warrior (the encyclopedia's Hall of Fame links here).
  const requested = linked.filter(file => libraryEntry(file)).slice(0, MAX_SLOTS);
  state.preview = !!params.get('url') || requested.length > 0;
  $('previewRoster').hidden = !state.preview;
  const startup = {state,libraryEntry,makeSlot,applySettings,maxSlots:MAX_SLOTS,
    clearQuery: () => history.replaceState(null, '', location.pathname)};
  const pendingImport = initializeRemoteImport(params, startup);
  // ?load=imp.red,dwarf.red opens library warriors (used by the encyclopedia).
  if (!pendingImport) initializeLocalSlots(saved, requested, startup);
  renderEditor();
  if (pendingImport) {
    try {
      await importUrl(pendingImport, state.slots[0]);
    } catch (e) {
      state.slots[0].source = `; Could not import ${pendingImport}\n; ${e.message}\n`;
      renderEditor();
    }
  }
  await Promise.all(state.slots.map((s) => compileSlot(s)));
  state.booting = false;
  newRound();
  refreshLibraryFit();
  // After the first round is set up, so it stays visible.
  if (libraryError) log('<b style="color:var(--bad)">Could not load the warrior library.</b> Serve the project with "npm start" rather than opening the file directly, then reload.');
  requestAnimationFrame(frame);
}

boot();
