# Live Music Transcriber

A real-time music transcriber: play a single-line instrument (or sing) into your microphone and watch it appear as
sheet music while you play. Audio files can be transcribed the same way, and the result can be saved as a PDF.

## Features

- **Live transcription** from the microphone, with a 2-measure count-in and a metronome that keeps the beat until you
  press Stop.
- **Audio file import** (WAV, FLAC, MP3, M4A/AAC, OGG, AIFF and more). Files are transcribed in real time, as if they
  were being played into the microphone. The tempo can be detected from the file or typed in.
- **Sheet music drawn as you play** on letter-size pages: treble, bass or grand staff, any time signature from the
  settings, note values from whole notes to 64ths (dotted, and eighth-note triplets), rests, ties across bar lines and
  beamed eighths and shorter notes.
- **PDF export** of the score, including blank staff paper.
- A **console version** (`app.py`) that prints the notes as text.

## Requirements

- Python 3 with the packages in [requirements.txt](requirements.txt): `sounddevice`, `librosa`, `numpy`, `pywebview`.
- A microphone, for live transcription.
- Developed and tested on macOS. Audio formats that librosa can't read directly (such as M4A) are converted with
  macOS's `afconvert`, or with `ffmpeg` if it's installed.

The sheet-music libraries (VexFlow, jsPDF, svg2pdf.js) are bundled in `live-music-transcriber/gui/web/vendor`, so the
app works offline.

## Getting started

```bash
pip install -r requirements.txt
cd live-music-transcriber
python3 -m gui        # the desktop app
python3 app.py        # or the console version (stop it with Ctrl+C)
```

## Using the app

1. **Settings** (left side): type the BPM (30–300) and time signature (for example `4/4`, `3/4` or `6/8`), and choose
   the staff. In 6/8, 9/8 and 12/8 the BPM counts dotted-quarter beats. On the grand staff, notes below middle C go on
   the bass staff.
2. **Start** records from the microphone. Stay silent for the first second while the app measures the room's
   background noise, then play after the 2-measure count-in. Notes appear about a beat after you play them, and bar
   lines follow the metronome. Press **Stop** when you're done; silent measures at the end are removed.
3. **Open audio file…** transcribes a file of at least 5 seconds, using the time signature and staff from the
   settings. Untick *Detect tempo from the file* to use the BPM you typed instead.
4. **Save as PDF** saves the score as a letter-size PDF.

## Accuracy and limits

- **One note at a time.** The app transcribes melodies, not chords.
- **Pitch range:** about G1 to C7.
- **Rhythm follows the tempo you set.** Notes are placed on a fixed grid at that tempo, so music played freely (not to
  the metronome) gets the right pitches but approximate rhythms. Pitches don't depend on the tempo: the same notes are
  found whatever tempo is used.
- **Tempo detection** works on music with a clear beat but can be fooled by smooth, slurred playing (for example
  reading a beat at a third of its real speed). For such recordings, type the tempo in. The time signature always
  comes from the settings.
- **Microphone quality matters.** Playing a recording through speakers into the microphone loses low frequencies and
  adds room echo, so it gives clearly worse results than playing live or importing the file. Very soft notes and
  notes dominated by their second harmonic can occasionally come out an octave off.

## How it works

Audio is analysed one beat at a time, so live recordings and files go through exactly the same steps:

1. **Pitch detection** (`services/note_detection.py`): librosa's pYIN estimates the pitch of every 10.7 ms frame over
   a 4096-sample window, together with the loudness, which separates notes from silence and finds new attacks.
2. **Note tracking** (`track_notes`): frames are grouped into notes and rests. A note has to last a moment (an eighth
   of a beat, at most 60 ms) before it counts, so slides and glitches between notes are ignored.
3. **Timing** (`services/timing_service.py`): finished notes are lined up with the measures, split (and tied) at bar
   lines, named (quarter, dotted eighth, eighth triplet …) and silences are broken into rests.
4. **Measures in real time** (`services/transcriber.py`): a new measure starts as soon as the audio reaches its bar
   line, and a note held over the bar line is shown up to it straight away.
5. **Drawing** (`gui/web/score.js`): Python sends each note, rest and new measure to the page, which redraws only the
   lines that changed with VexFlow, so drawing stays fast however long the recording gets.

## Project structure

```text
live-music-transcriber/
├── app.py                  console version
├── gui/
│   ├── __main__.py         opens the window (python3 -m gui)
│   ├── api.py              the bridge between the page and Python: settings, recording, files, PDF saving
│   └── web/                the page: index.html, style.css, score.js (drawing) and vendor/ libraries
└── services/
    ├── mic_recording.py    microphone input (48 kHz)
    ├── audio_file.py       loading files, tempo detection, noise floor
    ├── metronome.py        count-in and beat
    ├── note_detection.py   pitch detection and note tracking
    ├── timing_service.py   measures, note values, ties, triplets, rests
    └── transcriber.py      ties it together, one beat at a time
docs/
├── app-flow.puml           the app flow diagram below (PlantUML source)
└── app-flow.png / .svg     the rendered diagram
```

## App flow

The diagram's source is [docs/app-flow.puml](docs/app-flow.puml), with rendered copies in
[PNG](docs/app-flow.png) and [SVG](docs/app-flow.svg). After editing it, re-render both with
[PlantUML](https://plantuml.com):

```bash
java -jar plantuml.jar -tpng docs/app-flow.puml
java -jar plantuml.jar -tsvg docs/app-flow.puml
```

![App flow](docs/app-flow.png)
