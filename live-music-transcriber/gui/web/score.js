// Draws the score with VexFlow and runs the settings panel. Python (gui/api.py) does the listening and calls
// window.onEvent(...) with what it hears; this file only keeps the measures and draws them.

const VF = Vex.Flow;

// page layout, in px of a letter page at 96 px per inch (8.5 x 11 in = 816 x 1056)
const PAGE_W = 816;
const PAGE_H = 1056;
const MARGIN_X = 56;
const MARGIN_TOP = 40;
const MARGIN_BOTTOM = 60;
const MEASURES_PER_SYSTEM = 4;  // at most: a line holds fewer when its measures are too crowded to fit
const LINE_W = PAGE_W - 2 * MARGIN_X;
const MEASURE_W = LINE_W / MEASURES_PER_SYSTEM;  // the usual width of a measure; a crowded one gets wider
const NOTE_PADDING = 24;      // room a measure gets on top of the least its notes need
const BARLINE_GAP = 20;       // space kept clear between a measure's last note and its bar line
const STAFF_GAP = 80;         // from the top of the treble staff to the top of the bass staff on a grand staff
// drawing room above and below each line's staves, so notes on many ledger lines aren't cut off (in the PDF too)
const HEADROOM = 120;
const FOOTROOM = 120;
const NOTE_CLEARANCE = 8;  // space between notes far off a staff and the next line of music

// the Staff dropdown: which clefs a line of music has, the usual distance from one line to the next (systemH) and the
// height of its staves (drawH)
const LAYOUTS = {
  treble: { clefs: ['treble'], systemH: 110, drawH: 140 },
  bass: { clefs: ['bass'], systemH: 110, drawH: 140 },
  grand: { clefs: ['treble', 'bass'], systemH: 180, drawH: 210 },
};
const REST_KEYS = { treble: 'b/4', bass: 'd/3' };        // the middle line of each staff, where rests sit
const WHOLE_REST_KEYS = { treble: 'd/5', bass: 'f/3' };  // a whole rest hangs from the line above the middle
const LOWEST_TREBLE_OCTAVE = 4;                     // on a grand staff, notes below C4 go on the bass staff

const DURATIONS = { Whole: 'w', Half: 'h', Quarter: 'q', Eighth: '8', Sixteenth: '16', 'Thirty-Second': '32', 'Sixty-Fourth': '64' };
const BEAMABLE = new Set(['Dotted Eighth', 'Eighth', 'Dotted Sixteenth', 'Sixteenth', 'Dotted Thirty-Second',
  'Thirty-Second', 'Dotted Sixty-Fourth', 'Sixty-Fourth']);

const $ = (id) => document.getElementById(id);
const paper = $('paper');

let measures = [];      // measures[i] = notes and rests of measure i + 1, as sent by Python
let staff = 'treble';   // the Staff dropdown
let lastLower = false;  // the last note was below C4 (a rest goes on the same staff as the note before it)
let fileName = null;    // the audio file being (or last) transcribed, null for the microphone
let signature = [4, 4];
let finished = false;   // recording stopped: the last measure gets a final bar line
let pages = [];         // [{ el, systems: [div, ...] }]
let systems = [];       // systems[i] = { el, top, bottom }: line i and the vertical band it needs (see bandOf)
let lines = [];         // lines[i] = { start, widths }: line i of music holds measures start, start + 1, ... at these widths
let noteWidths = [];    // noteWidths[n] = { count, width }: the least room the first `count` items of measure n need
const overheads = new Map();  // room taken by the clef, time signature and bar line, for each kind of measure
let running = false;
let checkId = 0;

const api = () => window.pywebview && window.pywebview.api;

// ---------- drawing ----------

const layout = () => LAYOUTS[staff];
// the line of music measure `number` (0-based) is on
function lineOf(number) {
  for (let i = lines.length - 1; i >= 0; i--) if (number >= lines[i].start) return i;
  return 0;
}

// the least room measure `number`'s notes need without running into each other. Only the measure being played
// changes, so the answer is kept until more notes arrive in it
function notesWidth(number) {
  const items = measures[number];
  const known = noteWidths[number];
  if (known && known.count === items.length) return known.width;
  let width = 0;
  if (items.length) {
    const { clefs } = layout();
    const staves = clefs.map((clef, s) => new VF.Stave(0, s * STAFF_GAP, MEASURE_W));
    // laid out as tightly as VexFlow goes: the right edge of the last note is the width they need
    // (Formatter.preCalculateMinTotalWidth leaves out accidentals and comes up short)
    const { voices } = prepareMeasure(staves, clefs, items);
    const formatter = new VF.Formatter();
    voices.forEach((voice) => formatter.joinVoices([voice]));
    formatter.format(voices);
    width = Math.max(...voices.flatMap((voice) => voice.getTickables()
      .map((note) => note.getTickContext().getX() + note.getTickContext().getWidth())));
  }
  noteWidths[number] = { count: items.length, width };
  return width;
}

// the room in a measure that isn't for notes: the clef at the start of a line, the time signature in measure 1, the
// bar line at the end
function overhead(withClef, withTime) {
  const key = `${staff} ${signature} ${withClef} ${withTime}`;
  if (!overheads.has(key)) {
    overheads.set(key, Math.max(...layout().clefs.map((clef) => {
      const stave = new VF.Stave(0, 0, MEASURE_W).setBegBarType(VF.BarlineType.NONE);
      if (withClef) stave.addClef(clef);
      if (withTime) stave.addTimeSignature(`${signature[0]}/${signature[1]}`);
      return MEASURE_W - (stave.getNoteEndX() - stave.getNoteStartX());
    })));
  }
  return overheads.get(key);
}

// splits the measures into lines: each measure is its usual width, or wider if its notes need it, and a line takes
// measures until the next one doesn't fit (at most MEASURES_PER_SYSTEM). Every line but the last is then stretched
// to the full width of the page; the last one (where the music is still being added) ends in blank staff paper
function layOut() {
  const result = [];
  for (let number = 0; number < measures.length;) {
    const line = { start: number, widths: [] };
    let used = 0;
    while (number < measures.length && line.widths.length < MEASURES_PER_SYSTEM) {
      const needs = notesWidth(number) + NOTE_PADDING + BARLINE_GAP + overhead(!line.widths.length, number === 0);
      const width = Math.min(LINE_W, Math.max(MEASURE_W, needs));
      if (line.widths.length && used + width > LINE_W + 0.5) break;
      line.widths.push(width);
      used += width;
      number++;
    }
    result.push(line);
  }
  for (const line of result.slice(0, -1)) {
    const extra = (LINE_W - line.widths.reduce((a, b) => a + b, 0)) / line.widths.length;
    line.widths = line.widths.map((width) => width + extra);
  }
  return result;
}

// works the lines out again after a change and returns the ones that moved or changed width
function relayOut() {
  const old = lines;
  lines = layOut();
  placeSystems();
  const changed = [];
  for (let i = 0; i < Math.max(old.length, lines.length); i++) {
    if (JSON.stringify(old[i]) !== JSON.stringify(lines[i])) changed.push(i);
  }
  return changed;
}

// the vertical band a line takes on the page: its staves and the usual gap, stretched to fit notes far off the staff
function bandOf(el) {
  const band = { top: HEADROOM, bottom: HEADROOM + layout().systemH };
  const svg = el.querySelector('svg');
  if (!svg) return band;
  const box = svg.getBBox();
  return {
    top: Math.min(band.top, box.y - NOTE_CLEARANCE),
    bottom: Math.max(band.bottom, box.y + box.height + NOTE_CLEARANCE),
  };
}

// stacks the lines down the pages, starting a new page when the next one doesn't fit, and fills the last page with
// blank staff. Only new lines are drawn here; the rest are just moved
function placeSystems() {
  const limit = PAGE_H - MARGIN_BOTTOM;
  pages.forEach((page) => { page.systems = []; });
  let p = -1;
  let y = Infinity;
  let i = 0;
  for (;; i++) {
    const blank = i >= lines.length;
    if (blank && i > 0 && y + layout().systemH > limit) break;  // the last page is full
    if (!systems[i]) {
      const el = document.createElement('div');
      el.className = 'system';
      paper.appendChild(el);  // in the document so it can be measured; moved onto its page below
      systems[i] = { el, top: HEADROOM, bottom: HEADROOM + layout().systemH };
      drawSystem(i);
    }
    const { el, top, bottom } = systems[i];
    if (y + bottom - top > limit && (p < 0 || pages[p].systems.length)) {
      p++;
      y = MARGIN_TOP;
      if (!pages[p]) {
        const page = document.createElement('div');
        page.className = 'page';
        paper.appendChild(page);
        pages[p] = { el: page, systems: [] };
      }
    }
    el.style.top = `${y - top}px`;
    if (el.parentNode !== pages[p].el) pages[p].el.appendChild(el);
    pages[p].systems.push(el);
    y += bottom - top;
  }
  systems.splice(i).forEach((system) => system.el.remove());
  pages.splice(p + 1).forEach((page) => page.el.remove());
}

// redraws these lines, and re-stacks the pages if any of them changed height
function redraw(indices) {
  let moved = false;
  for (const index of indices) moved = drawSystem(index) || moved;
  if (moved) placeSystems();
}

// redraws one line of music: its measures (as laid out in `lines`), then blank staff to the right margin.
// On a grand staff a line is a treble and a bass staff joined by a brace, with the bar lines running through both.
// Only the lines a change lands on are redrawn, so the cost stays the same however long the recording gets.
// Returns whether the line's height changed
function drawSystem(index) {
  const system = systems[index];
  if (!system) return false;
  const host = system.el;
  host.innerHTML = '';
  try {
    const { clefs, drawH } = layout();
    const renderer = new VF.Renderer(host, VF.Renderer.Backends.SVG);
    renderer.resize(PAGE_W, HEADROOM + drawH + FOOTROOM);
    const context = renderer.getContext();
    const line = lines[index] || { start: measures.length, widths: [] };
    const first = line.start;
    let x = MARGIN_X;
    const drawn = [];  // the VexFlow note of each note and rest, measure by measure
    line.widths.forEach((width, k) => {
      const number = first + k;
      const items = measures[number];
      const last = finished && number === measures.length - 1;
      const staves = clefs.map((clef, s) => {
        const stave = new VF.Stave(x, HEADROOM + s * STAFF_GAP, width).setBegBarType(VF.BarlineType.NONE);
        if (k === 0) stave.addClef(clef);
        if (number === 0) stave.addTimeSignature(`${signature[0]}/${signature[1]}`);
        if (last) stave.setEndBarType(VF.BarlineType.END);
        return stave;
      });
      // notes on both staves start at the same x, so they line up in time
      const noteStart = Math.max(...staves.map((stave) => stave.getNoteStartX()));
      staves.forEach((stave) => {
        stave.setNoteStartX(noteStart);
        stave.setContext(context).draw();
      });
      if (k === 0) connect(context, staves, 'BRACE', 'SINGLE_LEFT');
      connect(context, staves, last ? 'BOLD_DOUBLE_RIGHT' : 'SINGLE_RIGHT');
      drawn.push(drawMeasure(context, staves, clefs, items, !finished && number === measures.length - 1));
      x += width;
    });
    drawTies(context, first, drawn);
    if (PAGE_W - MARGIN_X - x > 1) {  // the rest of the line is blank staff paper: no clef, no bar lines
      const preview = index === 0 && !measures.length;  // nothing recorded: show the chosen clef and time signature
      const blank = clefs.map((clef, s) => {
        const stave = new VF.Stave(x, HEADROOM + s * STAFF_GAP, PAGE_W - MARGIN_X - x)
          .setBegBarType(VF.BarlineType.NONE)
          .setEndBarType(VF.BarlineType.NONE);
        if (preview) stave.addClef(clef).addTimeSignature(`${signature[0]}/${signature[1]}`);
        stave.setContext(context).draw();
        return stave;
      });
      if (x === MARGIN_X) connect(context, blank, 'BRACE', 'SINGLE_LEFT');  // a blank grand staff keeps its brace
    }
  } catch (error) {
    console.error(`Could not draw line ${index + 1}:`, error);
  }
  const { top, bottom } = bandOf(host);
  const moved = top !== system.top || bottom !== system.bottom;
  Object.assign(system, { top, bottom });
  return moved;
}

// joins the two staves of a grand staff (does nothing on a single staff)
function connect(context, staves, ...types) {
  if (staves.length < 2) return;
  for (const type of types) {
    new VF.StaveConnector(staves[0], staves[1]).setType(VF.StaveConnector.type[type]).setContext(context).draw();
  }
}

// builds one measure's voices on its staff, or on both staves of a grand staff, and the VexFlow note of each item.
// On a grand staff each staff gets its own voice: a note drawn on the other staff leaves an invisible gap
// (a GhostNote) of the same length, so both staves keep time together. A staff with nothing on it in a measure
// gets a whole-measure rest. The measure being played (live) is filled out with an invisible gap for the time still
// to come, so its notes sit where they'll stay instead of being spread across the whole measure
function prepareMeasure(staves, clefs, items, live = false) {
  const drawn = [];
  const parts = staves.map((stave, s) => {
    const onStaff = (item) => (staves.length > 1 && item.lower ? 1 : 0) === s;
    const used = items.some(onStaff);
    const tickables = used
      ? items.map((item, i) => (onStaff(item) ? (drawn[i] = toStaveNote(item, clefs[s])) : toGhostNote(item)))
      : [measureRest(clefs[s])];
    // every triplet group is a tuplet on both staves (so the gaps keep time); its bracket shows where its notes are.
    // Made before the voice, which counts the notes' (shortened) lengths as they're added
    const tuplets = used ? tripletGroups(items)
      .map(([start, end]) => ({ start, end, tuplet: new VF.Tuplet(tickables.slice(start, end), { num_notes: 3, notes_occupied: 2 }) }))
      .filter(({ start, end }) => items.slice(start, end).every(onStaff))
      .map(({ tuplet }) => tuplet) : [];
    const voice = new VF.Voice({ num_beats: signature[0], beat_value: signature[1] })
      .setMode(VF.Voice.Mode.SOFT)  // measures aren't always exactly full: short slop is dropped
      .addTickables(tickables);
    const missing = voice.getTotalTicks().clone().subtract(voice.getTicksUsed()).value();
    if (live && missing > 0) {
      const rest = new VF.GhostNote({ duration: '16' });
      rest.setIntrinsicTicks(missing);
      voice.addTickable(rest);
    }
    voice.setStave(stave);
    if (!used) return { voice, beams: [], tuplets };
    VF.Accidental.applyAccidentals([voice], 'C');
    return { voice, beams: beamRuns(items, tickables, onStaff), tuplets };
  });
  return { parts, voices: parts.map((part) => part.voice), drawn };
}

// draws one measure and returns the VexFlow note of each item
function drawMeasure(context, staves, clefs, items, live) {
  if (!items.length) return [];
  const { parts, voices, drawn } = prepareMeasure(staves, clefs, items, live);
  const formatter = new VF.Formatter();
  voices.forEach((voice) => formatter.joinVoices([voice]));
  formatter.format(voices, staves[0].getNoteEndX() - staves[0].getNoteStartX() - BARLINE_GAP);
  parts.forEach(({ voice, beams, tuplets }, s) => {
    voice.draw(context, staves[s]);
    beams.forEach((beam) => beam.setContext(context).draw());
    tuplets.forEach((tuplet) => tuplet.setContext(context).draw());
  });
  return drawn;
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

// 'Dotted Quarter' -> 'qd', 'Eighth Triplet' -> '8' (the tuplet makes it a triplet)
function duration(item) {
  const dotted = item.value.startsWith('Dotted ');
  const base = item.value === 'Eighth Triplet' ? '8' : DURATIONS[item.value.replace('Dotted ', '')];
  return { code: base + (dotted ? 'd' : ''), dotted };
}

// { key: 'c#/4', value: 'Dotted Quarter', rest: false } -> a VexFlow note on a staff with this clef
function toStaveNote(item, clef) {
  const { code, dotted } = duration(item);
  const note = new VF.StaveNote({
    clef,
    keys: [item.rest ? (code === 'w' ? WHOLE_REST_KEYS : REST_KEYS)[clef] : item.key],
    duration: code + (item.rest ? 'r' : ''),
    auto_stem: !item.rest,
  });
  if (dotted) VF.Dot.buildAndAttach([note], { all: true });
  return note;
}

// takes up the same time as the item without drawing anything
function toGhostNote(item) {
  return new VF.GhostNote({ duration: duration(item).code });
}

function measureRest(clef) {
  return new VF.StaveNote({ clef, keys: [WHOLE_REST_KEYS[clef]], duration: 'wr', align_center: true });
}

// connects the stems of eighths and shorter notes (dotted or not) played back to back on the same staff. Anything else
// (a rest, a note longer than a dotted eighth, a triplet, a note on the other staff) ends the run, and the next
// beamable note starts a new one. Triplets get a beam of their own, and a run of one note keeps its flag
function beamRuns(items, notes, onStaff) {
  const beams = [];
  let run = [];
  const end = () => {
    if (run.length > 1) beams.push(new VF.Beam(run, true));  // true: one stem direction for the whole group
    run = [];
  };
  items.forEach((item, i) => {
    if (onStaff(item) && !item.rest && BEAMABLE.has(item.value)) run.push(notes[i]);
    else end();
  });
  end();
  for (const [start, stop] of tripletGroups(items)) {
    if (stop - start > 1 && items.slice(start, stop).every(onStaff)) beams.push(new VF.Beam(notes.slice(start, stop), true));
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
  noteWidths = [];
  lines = layOut();
  systems.forEach((_, i) => drawSystem(i));
  placeSystems();
}

// makes sure measure `number` exists (new measures start empty) and redraws its line, along with any line whose
// measures moved (a measure that grows too wide for its line moves to the next one)
function showMeasure(number) {
  while (measures.length < number) measures.push([]);
  const changed = relayOut();
  const index = lineOf(number - 1);
  // the measure before is no longer being played, so it's spread across its full width (see prepareMeasure)
  redraw(new Set([...changed, index, lineOf(Math.max(0, number - 2))]));
  if (systems[index]) systems[index].el.scrollIntoView({ block: 'nearest' });
}

// adds a note or rest sent by Python to its measure, and works out which staff it goes on in grand staff mode.
// Returns the note or rest that came before it
function addPiece({ measure, key, value, rest, frames, tie_prev, tie_next }) {
  while (measures.length < measure) measures.push([]);
  const before = lastItemBefore(measure);
  const lower = rest ? lastLower : parseInt(key.split('/')[1], 10) < LOWEST_TREBLE_OCTAVE;  // 'c#/3' -> octave 3
  lastLower = lower;
  measures[measure - 1].push({ key, value, rest, frames, tie_prev, tie_next, lower });
  // a held note cut at the bar line live is only known to be tied once its continuation arrives: mark both
  if (tie_prev && before && before.item.key === key) before.item.tie_next = true;
  return before;
}

// drops the measures after the last one with a note in it: the silence between finishing and pressing Stop
function truncate() {
  let last = measures.length - 1;
  while (last >= 0 && measures[last].every((item) => item.rest)) last--;
  measures = measures.slice(0, last + 1);
}

// switches between treble, bass and grand staff at any time, even while recording: the layout changes, so the pages
// are rebuilt and everything is drawn again
function setStaff(value) {
  if (!LAYOUTS[value]) value = 'treble';
  staff = value;
  $('staff').value = value;
  try { localStorage.setItem('staff', value); } catch (error) { /* not remembered, still works */ }
  pages.forEach((page) => page.el.remove());
  pages = [];
  systems = [];
  redrawAll();
}

// scales the letter pages so a whole page fits the right side of the window, by width or height, whichever is tighter
function fitToWindow() {
  const desk = $('desk');
  const gutter = 32;
  paper.style.zoom = Math.max(0.3, Math.min((desk.clientWidth - gutter) / PAGE_W, (desk.clientHeight - gutter) / PAGE_H));
}

// ---------- settings panel ----------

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
  $('detect').disabled = value;
  $('stop').disabled = !value;
  $('start').disabled = value || !api() || $('error').textContent !== '';
  $('open').disabled = value || !api();
  updateSave();
}

function showProgress(percent) {
  $('progress').hidden = percent === null;
  $('progress').firstElementChild.style.width = `${percent || 0}%`;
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
  // a valid time signature shows straight away on the empty page (a finished recording keeps the one it was played in)
  if (result.signature && !measures.length && String(result.signature) !== String(signature)) {
    signature = result.signature;
    redraw([0]);
  }
  setRunning(false);
}

// starts from an empty score (recording from the microphone, or an audio file)
function newScore(newSignature, beats) {
  measures = [];
  finished = false;
  lastLower = false;
  signature = newSignature;
  drawBeats(beats);
  redrawAll();
}

// asks Python for an audio file to transcribe. The score is only cleared once a file has actually been chosen
async function openFile() {
  if (running || !api()) return;
  setRunning(true);
  showErrors();
  setStatus('Choose an audio file…');
  const result = await api().open_file($('bpm').value, $('signature').value, $('detect').checked);
  if (result.cancelled || !showErrors(result.errors)) {
    setRunning(false);
    setStatus('Ready');
  }
}

async function start() {
  if (running || !api()) return;
  fileName = null;
  setRunning(true);
  showErrors();
  measures = [];
  finished = false;
  lastLower = false;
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

// saving is possible whenever nothing is recording, even with nothing on the page (blank staff paper)
function updateSave() {
  $('save').disabled = running;
}

// turns the pages into a letter-sized PDF exactly as they're drawn: each line of music is an SVG, which svg2pdf
// copies into the PDF as vector graphics (sharp at any zoom). Python then asks where to save it
async function savePdf() {
  if (running || !api()) return;
  $('save').disabled = true;
  setStatus('Making the PDF…');
  try {
    const pdf = new window.jspdf.jsPDF({ unit: 'pt', format: 'letter' });  // 612 x 792 pt
    const scale = 72 / 96;  // the page is laid out at 96 px per inch; a PDF point is 1/72 inch
    for (const [number, page] of pages.entries()) {
      if (number > 0) pdf.addPage('letter');
      for (const system of page.systems) {
        const svg = system.querySelector('svg');
        if (!svg) continue;
        await pdf.svg(svg, {
          x: 0,
          y: parseFloat(system.style.top) * scale,
          width: PAGE_W * scale,
          height: (HEADROOM + layout().drawH + FOOTROOM) * scale,
        });
      }
    }
    const result = await api().save_pdf(pdf.output('datauristring').split(',')[1]);
    if (result.error) $('error').textContent = result.error;
    setStatus(result.saved ? `Saved ${result.saved.split('/').pop()}` : 'Ready');
  } catch (error) {
    console.error('Could not make the PDF:', error);
    $('error').textContent = 'Couldn’t make the PDF';
    setStatus('Ready');
  }
  updateSave();
}

function stop() {
  if (!running || !api()) return;
  $('stop').disabled = true;
  setStatus('Stopping…');
  api().stop();
}

// ---------- events from Python ----------

const handlers = {
  phase({ phase, name, signature: fileSignature, beats }) {
    showSilence(phase === 'room');
    if (phase === 'reading') {  // an audio file was chosen: start a new score
      fileName = name;
      newScore(fileSignature, beats);
      setStatus(`Reading ${name}…`);
    }
    if (phase === 'transcribing') {  // the file is being played through the transcriber in real time
      setStatus(`Transcribing ${name}…`);
      showProgress(0);
      showMeasure(1);
    }
    if (phase === 'room') setStatus('Reading the room — stay silent for 1 second');
    if (phase === 'countin') setStatus('Count-in');
    if (phase === 'listening') {
      setStatus('Listening — press Stop when you’re done');
      showMeasure(1);
    }
  },
  // every beat from the start of the count-in until Stop. measure is -1 and 0 during the count-in, then 1, 2, ...
  beat({ beat, measure }) {
    highlightBeat(beat);
    $('beat-label').textContent = measure < 1 ? `Count-in ${measure + 2} of 2` : `Measure ${measure}`;
  },
  measure({ number }) {
    showMeasure(number);
  },
  // one note or rest heard live: added, then its line is redrawn
  piece(piece) {
    const before = addPiece(piece);
    showMeasure(piece.measure);
    // continuing a tie from the line above: that line gets its half of the tie
    if (piece.tie_prev && before && before.item.tie_next && lineOf(before.number) !== lineOf(piece.measure - 1)) {
      redraw([lineOf(before.number)]);
    }
  },
  progress({ percent }) {
    showProgress(percent);
    setStatus(`Transcribing ${fileName} — ${percent}%`);
  },
  // the tempo detected in an audio file
  tempo({ bpm }) {
    $('bpm').value = bpm;
  },
  stopped() {
    showSilence(false);
    highlightBeat(null);
    $('beat-label').textContent = 'Metronome';
    showProgress(null);
    truncate();
    finished = true;
    redrawAll();
    const count = `${measures.length} measure${measures.length === 1 ? '' : 's'}`;
    if (fileName) setStatus(measures.length ? `${fileName} — ${count} at ${$('bpm').value} BPM` : `No notes found in ${fileName}`);
    else setStatus(measures.length ? `Stopped — ${count}` : 'Stopped — nothing was played');
    setRunning(false);
    check();
  },
  error({ message }) {
    showSilence(false);
    showProgress(null);
    highlightBeat(null);
    $('beat-label').textContent = 'Metronome';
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
$('staff').addEventListener('change', (e) => setStaff(e.target.value));
$('start').addEventListener('click', start);
$('save').addEventListener('click', savePdf);
$('open').addEventListener('click', openFile);
$('stop').addEventListener('click', stop);
window.addEventListener('resize', fitToWindow);

fitToWindow();
let savedStaff = null;
try { savedStaff = localStorage.getItem('staff'); } catch (error) { /* first run or storage blocked */ }
setStaff(savedStaff);
drawBeats(4);
function ready() {
  setStatus('Ready');
  check();
}
if (api()) ready();
else window.addEventListener('pywebviewready', ready);
