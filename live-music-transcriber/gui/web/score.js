// Draws the score with VexFlow and runs the toolbar. Python (gui/api.py) does the listening and calls
// window.onEvent(...) with what it hears; this file only keeps the measures and draws them.

const VF = Vex.Flow;

// page layout, in px of a letter page at 96 px per inch (8.5 x 11 in = 816 x 1056)
const PAGE_W = 816;
const MARGIN_X = 56;
const MARGIN_TOP = 40;
const SYSTEM_H = 90;          // distance from one line of staff to the next
const SYSTEM_DRAW_H = 120;    // drawing area of one line of staff (leaves room for ledger lines)
const SYSTEMS_PER_PAGE = 10;
const MEASURES_PER_SYSTEM = 4;
const COUNT_IN_MEASURES = 2;  // matches count_in() in services/transcriber.py

const DURATIONS = { Whole: 'w', Half: 'h', Quarter: 'q', Eighth: '8', Sixteenth: '16' };
const BEAMABLE = new Set(['Dotted Eighth', 'Eighth', 'Dotted Sixteenth', 'Sixteenth']);

const $ = (id) => document.getElementById(id);
const paper = $('paper');

let measures = [];      // measures[i] = notes and rests of measure i + 1, as sent by Python
let signature = [4, 4];
let finished = false;   // recording stopped: the last measure gets a final bar line
let pages = [];         // [{ el, systems: [div, ...] }]
let running = false;
let countInMeasure = 0;
let checkId = 0;

const api = () => window.pywebview && window.pywebview.api;

// ---------- drawing ----------

function systemsUsed() {
  return Math.max(1, Math.ceil(measures.length / MEASURES_PER_SYSTEM));
}

// adds or removes letter pages so there's room for every measure (always at least one page of blank staff)
function ensurePages() {
  const needed = Math.ceil(systemsUsed() / SYSTEMS_PER_PAGE);
  while (pages.length < needed) addPage();
  while (pages.length > needed) pages.pop().el.remove();
}

function addPage() {
  const el = document.createElement('div');
  el.className = 'page';
  const systems = [];
  for (let k = 0; k < SYSTEMS_PER_PAGE; k++) {
    const system = document.createElement('div');
    system.className = 'system';
    system.style.top = `${MARGIN_TOP + k * SYSTEM_H}px`;
    el.appendChild(system);
    systems.push(system);
  }
  paper.appendChild(el);
  pages.push({ el, systems });
  systems.forEach((_, k) => drawSystem((pages.length - 1) * SYSTEMS_PER_PAGE + k));
}

function systemHost(index) {
  const page = pages[Math.floor(index / SYSTEMS_PER_PAGE)];
  return page && page.systems[index % SYSTEMS_PER_PAGE];
}

// redraws one line of staff: its measures (up to MEASURES_PER_SYSTEM), then blank staff to the right margin.
// Only the line a change lands on is redrawn, so the cost stays the same however long the recording gets
function drawSystem(index) {
  const host = systemHost(index);
  if (!host) return;
  host.innerHTML = '';
  try {
    const renderer = new VF.Renderer(host, VF.Renderer.Backends.SVG);
    renderer.resize(PAGE_W, SYSTEM_DRAW_H);
    const context = renderer.getContext();
    const first = index * MEASURES_PER_SYSTEM;
    const width = (PAGE_W - 2 * MARGIN_X) / MEASURES_PER_SYSTEM;
    let x = MARGIN_X;
    const drawn = [];  // the VexFlow notes of each measure on this line
    measures.slice(first, first + MEASURES_PER_SYSTEM).forEach((items, k) => {
      const number = first + k;
      const stave = new VF.Stave(x, 0, width).setBegBarType(VF.BarlineType.NONE);
      if (k === 0) stave.addClef('treble');
      if (number === 0) stave.addTimeSignature(`${signature[0]}/${signature[1]}`);
      if (finished && number === measures.length - 1) stave.setEndBarType(VF.BarlineType.END);
      stave.setContext(context).draw();
      drawn.push(drawNotes(context, stave, items));
      x += width;
    });
    drawTies(context, first, drawn);
    if (PAGE_W - MARGIN_X - x > 1) {  // the rest of the line is blank staff paper: no clef, no bar lines
      new VF.Stave(x, 0, PAGE_W - MARGIN_X - x)
        .setBegBarType(VF.BarlineType.NONE)
        .setEndBarType(VF.BarlineType.NONE)
        .setContext(context)
        .draw();
    }
  } catch (error) {
    console.error(`Could not draw line ${index + 1}:`, error);
  }
}

function drawNotes(context, stave, items) {
  if (!items.length) return [];
  const notes = items.map(toStaveNote);
  const voice = new VF.Voice({ num_beats: signature[0], beat_value: signature[1] })
    .setMode(VF.Voice.Mode.SOFT)  // measures aren't always exactly full: short slop is dropped
    .addTickables(notes);
  const tuplets = tripletGroups(items).map(([start, end]) =>
    new VF.Tuplet(notes.slice(start, end), { num_notes: 3, notes_occupied: 2 }));
  VF.Accidental.applyAccidentals([voice], 'C');
  const beams = beamRuns(items, notes);
  new VF.Formatter().joinVoices([voice]).formatToStave([voice], stave);
  voice.draw(context, stave);
  beams.forEach((beam) => beam.setContext(context).draw());
  tuplets.forEach((tuplet) => tuplet.setContext(context).draw());
  return notes;
}

// ties a note held over a bar line to its continuation: a note marked tie_next is tied to the note after it if that
// one is marked tie_prev and has the same pitch. A tie onto the next line of staff is drawn in two halves, one running
// off the end of this line and one coming in at the start of the next
function drawTies(context, first, drawn) {
  const ties = [];
  const tie = (firstNote, lastNote) =>
    ties.push(new VF.StaveTie({ first_note: firstNote, last_note: lastNote, first_indices: [0], last_indices: [0] }));
  drawn.forEach((notes, k) => {
    const number = first + k;
    measures[number].forEach((item, i) => {
      const next = following(number, i);
      if (!next || !tiedTo(item, next.item)) return;
      const onThisLine = next.number - first < drawn.length;
      tie(notes[i], onThisLine ? drawn[next.number - first][next.index] : null);
    });
  });
  const before = first > 0 && first <= measures.length ? measures[first - 1].at(-1) : null;
  if (drawn.length && drawn[0].length && before && tiedTo(before, measures[first][0])) tie(null, drawn[0][0]);
  ties.forEach((t) => t.setContext(context).draw());
}

function tiedTo(item, next) {
  return item.tie_next && next.tie_prev && !item.rest && item.key === next.key;
}

// the last note or rest so far, looking back from the end of measure `measure` (1-based)
function lastItemBefore(measure) {
  for (let number = measure - 1; number >= 0; number--) {
    const items = measures[number];
    if (items.length) return { number, item: items[items.length - 1] };
  }
  return null;
}

// the note or rest played after measures[number][index], wherever it is
function following(number, index) {
  if (index + 1 < measures[number].length) return { number, index: index + 1, item: measures[number][index + 1] };
  const after = measures[number + 1];
  return after && after.length ? { number: number + 1, index: 0, item: after[0] } : null;
}

// { key: 'c#/4', value: 'Dotted Quarter', rest: false } -> a VexFlow note
function toStaveNote(item) {
  const triplet = item.value === 'Eighth Triplet';
  const dotted = item.value.startsWith('Dotted ');
  const base = triplet ? '8' : DURATIONS[item.value.replace('Dotted ', '')];
  const note = new VF.StaveNote({
    keys: [item.rest ? 'b/4' : item.key],
    duration: base + (dotted ? 'd' : '') + (item.rest ? 'r' : ''),
    auto_stem: !item.rest,
  });
  if (dotted) VF.Dot.buildAndAttach([note], { all: true });
  return note;
}

// connects the stems of eighths and sixteenths (dotted or not) played back to back. Anything else (a rest, a note
// longer than a dotted eighth, a triplet) ends the run, and the next beamable note starts a new one.
// Triplets get a beam of their own, and a run of one note keeps its flag
function beamRuns(items, notes) {
  const beams = [];
  let run = [];
  const end = () => {
    if (run.length > 1) beams.push(new VF.Beam(run, true));  // true: one stem direction for the whole group
    run = [];
  };
  items.forEach((item, i) => {
    if (!item.rest && BEAMABLE.has(item.value)) run.push(notes[i]);
    else end();
  });
  end();
  for (const [start, stop] of tripletGroups(items)) {
    if (stop - start > 1) beams.push(new VF.Beam(notes.slice(start, stop), true));
  }
  return beams;
}

// [start, end) index ranges of each run of up to three eighth triplets
function tripletGroups(items) {
  const groups = [];
  for (let i = 0; i < items.length;) {
    if (items[i].value !== 'Eighth Triplet') { i++; continue; }
    let end = i;
    while (end < items.length && end - i < 3 && items[end].value === 'Eighth Triplet') end++;
    groups.push([i, end]);
    i = end;
  }
  return groups;
}

function redrawAll() {
  ensurePages();
  for (let i = 0; i < pages.length * SYSTEMS_PER_PAGE; i++) drawSystem(i);
}

// makes sure measure `number` exists (new measures start empty) and redraws its line
function showMeasure(number) {
  while (measures.length < number) measures.push([]);
  ensurePages();
  const index = Math.floor((number - 1) / MEASURES_PER_SYSTEM);
  drawSystem(index);
  const host = systemHost(index);
  if (host) host.scrollIntoView({ block: 'nearest' });
}

// drops the measures after the last one with a note in it: the silence between finishing and pressing Stop
function truncate() {
  let last = measures.length - 1;
  while (last >= 0 && measures[last].every((item) => item.rest)) last--;
  measures = measures.slice(0, last + 1);
}

function fitToWindow() {
  paper.style.zoom = Math.max(0.3, (window.innerWidth - 32) / PAGE_W);
}

// ---------- toolbar ----------

function drawBeats(count) {
  const beats = $('beats');
  beats.innerHTML = '';
  for (let beat = 1; beat <= count; beat++) {
    const span = document.createElement('span');
    span.textContent = beat;
    beats.appendChild(span);
  }
}

function highlightBeat(beat) {
  [...$('beats').children].forEach((span, i) => span.classList.toggle('on', i + 1 === beat));
}

function setStatus(text) {
  $('status').textContent = text;
}

function showErrors(errors = {}) {
  $('bpm').classList.toggle('invalid', 'bpm' in errors);
  $('signature').classList.toggle('invalid', 'signature' in errors);
  $('error').textContent = Object.values(errors).join(' · ');
  return Object.keys(errors).length === 0;
}

function setRunning(value) {
  running = value;
  $('bpm').disabled = value;
  $('signature').disabled = value;
  $('stop').disabled = !value;
  $('start').disabled = value || !api() || $('error').textContent !== '';
}

function showSilence(visible) {
  const bar = $('silence');
  bar.hidden = !visible;
  bar.classList.remove('running');
  if (visible) {
    void bar.offsetWidth;  // restart the 1 second fill animation
    bar.classList.add('running');
  }
}

// asks Python whether the typed values are valid; only the latest answer counts
async function check() {
  if (!api() || running) return;
  const id = ++checkId;
  const result = await api().check($('bpm').value, $('signature').value);
  if (id !== checkId || running) return;
  showErrors(result.errors);
  if (result.beats) drawBeats(result.beats);
  setRunning(false);
}

async function start() {
  if (running || !api()) return;
  setRunning(true);
  showErrors();
  measures = [];
  finished = false;
  redrawAll();
  setStatus('Starting…');
  const result = await api().start($('bpm').value, $('signature').value);
  if (!showErrors(result.errors)) {
    setRunning(false);
    setStatus('Ready');
    return;
  }
  signature = result.signature;
  drawBeats(result.beats);
}

function stop() {
  if (!running || !api()) return;
  $('stop').disabled = true;
  setStatus('Stopping…');
  api().stop();
}

// ---------- events from Python ----------

const handlers = {
  phase({ phase }) {
    showSilence(phase === 'room');
    if (phase === 'room') setStatus('Reading the room — stay silent for 1 second');
    if (phase === 'countin') {
      countInMeasure = 0;
      setStatus('Count-in');
    }
    if (phase === 'listening') {
      highlightBeat(null);
      setStatus('Listening — press Stop when you’re done');
      showMeasure(1);
    }
  },
  beat({ beat }) {
    if (beat === 1) countInMeasure++;
    setStatus(`Count-in ${countInMeasure} of ${COUNT_IN_MEASURES}`);
    highlightBeat(beat);
  },
  measure({ number }) {
    showMeasure(number);
  },
  piece({ measure, key, value, rest, frames, tie_prev, tie_next }) {
    showMeasure(measure);
    const before = lastItemBefore(measure);
    measures[measure - 1].push({ key, value, rest, frames, tie_prev, tie_next });
    const line = Math.floor((measure - 1) / MEASURES_PER_SYSTEM);
    // a held note cut at the bar line live is only known to be tied once its continuation arrives: mark both
    if (tie_prev && before && before.item.key === key) {
      before.item.tie_next = true;
      if (Math.floor((before.number) / MEASURES_PER_SYSTEM) !== line) drawSystem(line - 1);
    }
    drawSystem(line);
  },
  stopped() {
    showSilence(false);
    highlightBeat(null);
    truncate();
    finished = true;
    redrawAll();
    setStatus(measures.length ? `Stopped — ${measures.length} measure${measures.length === 1 ? '' : 's'}` : 'Stopped — nothing was played');
    setRunning(false);
    check();
  },
  error({ message }) {
    showSilence(false);
    highlightBeat(null);
    $('error').textContent = message;
    setStatus('Stopped');
    setRunning(false);
    $('start').disabled = false;
  },
};

window.onEvent = (event) => {
  try {
    handlers[event.type](event);
  } catch (error) {
    console.error('Could not handle', event, error);
  }
};

// ---------- setup ----------

$('bpm').addEventListener('input', check);
$('signature').addEventListener('input', check);
for (const input of [$('bpm'), $('signature')]) {
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('start').disabled) start(); });
}
$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
window.addEventListener('resize', fitToWindow);

fitToWindow();
redrawAll();
drawBeats(4);
function ready() {
  setStatus('Ready');
  check();
}
if (api()) ready();
else window.addEventListener('pywebviewready', ready);
