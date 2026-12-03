import base64
import json
import os
import re
import threading
import time
import webview
from services import audio_file, mic_recording as mic, note_detection as nd
from services.timing_service import TimingService
from services.metronome import Metronome
from services.transcriber import Transcriber

MIN_BPM, MAX_BPM = 30, 300
MAX_TOP = 16
BEAT_NOTES = (1, 2, 4, 8, 16)  # bottom numbers the note values can be worked out for
ACCIDENTALS = {'♯': '#', '♭': 'b'}

def parse_bpm(text):
    text = str(text).strip()
    if not re.fullmatch(r'[0-9]+(\.[0-9])?', text):
        raise ValueError("BPM must be a number with at most one decimal place, e.g. 120 or 92.5")
    tempo = float(text) if '.' in text else int(text)
    if not MIN_BPM <= tempo <= MAX_BPM:
        raise ValueError(f"BPM must be between {MIN_BPM} and {MAX_BPM}")
    return tempo

def parse_signature(text):
    match = re.fullmatch(r'\s*([0-9]+)\s*/\s*([0-9]+)\s*', str(text))
    if not match:
        raise ValueError("Time signature must look like 4/4")
    top, bottom = map(int, match.groups())
    if not 1 <= top <= MAX_TOP:
        raise ValueError(f"The top number must be between 1 and {MAX_TOP}")
    if bottom not in BEAT_NOTES:
        raise ValueError(f"The bottom number must be one of {', '.join(map(str, BEAT_NOTES))}")
    return [top, bottom]

# checks the typed BPM and time signature. Returns (tempo, signature, errors): errors maps 'bpm' / 'signature' to a
# message for the user, and whatever didn't parse is None
def check_settings(bpm_text, signature_text):
    values, errors = {}, {}
    for field, parse, text in (('bpm', parse_bpm, bpm_text), ('signature', parse_signature, signature_text)):
        try:
            values[field] = parse(text)
        except ValueError as error:
            errors[field] = str(error)
    return values.get('bpm'), values.get('signature'), errors

# 'C♯4' -> 'c#/4', the key format VexFlow uses. None for a rest
def vex_key(note):
    if not note:
        return None
    letter, accidental, octave = re.fullmatch(r'([A-G])([♯♭#b]?)(-?[0-9]+)', note).groups()
    return f"{letter.lower()}{ACCIDENTALS.get(accidental, accidental)}/{octave}"

# the functions the page calls (window.pywebview.api.*). The transcription runs on its own thread and reports back
# to the page through window.onEvent(...). Attributes start with _ so pywebview doesn't hand them to the page
class Api:

    def __init__(self):
        self._window = None
        self._stop = threading.Event()
        self._worker = None

    def attach(self, window):
        self._window = window

    # validates the settings as they're typed: the problems (if any), plus the time signature and number of beats to
    # show when the time signature is valid
    def check(self, bpm_text, signature_text):
        _, signature, errors = check_settings(bpm_text, signature_text)
        beats = TimingService(120, mic.SAMPLE_RATE, signature).beats if signature else None
        return {'errors': errors, 'beats': beats, 'signature': signature}

    # staff picks the analysis window (note_detection.WINDOWS) for the whole recording
    def start(self, bpm_text, signature_text, staff='treble'):
        if self._worker and self._worker.is_alive():
            return {'errors': {'start': "Already playing"}}
        tempo, signature, errors = check_settings(bpm_text, signature_text)
        if errors:
            return {'errors': errors}
        timing = TimingService(tempo, mic.SAMPLE_RATE, signature)
        self._stop.clear()
        window = nd.WINDOWS.get(staff, nd.DEFAULT_WINDOW)
        self._worker = threading.Thread(target=self._run, args=(timing, window), daemon=True)
        self._worker.start()
        return {'errors': {}, 'beats': timing.beats, 'signature': signature}

    # asks for an audio file and transcribes it with the time signature from the settings. The tempo is detected from
    # the file, or taken from the BPM setting when detect_tempo is off. staff: as for start
    def open_file(self, bpm_text, signature_text, detect_tempo, staff='treble'):
        if self._worker and self._worker.is_alive():
            return {'errors': {'start': "Already busy"}}
        tempo, signature, errors = check_settings(bpm_text, signature_text)
        if detect_tempo:
            errors.pop('bpm', None)
        if errors:
            return {'errors': errors}
        paths = self._window.create_file_dialog(webview.FileDialog.OPEN)  # any file: unreadable ones are refused later
        if not paths:
            return {'cancelled': True}
        path = paths if isinstance(paths, str) else paths[0]
        self._stop.clear()
        window = nd.WINDOWS.get(staff, nd.DEFAULT_WINDOW)
        self._worker = threading.Thread(target=self._run_file,
                                        args=(path, None if detect_tempo else tempo, signature, window), daemon=True)
        self._worker.start()
        return {'errors': {}, 'name': os.path.basename(path)}

    def stop(self):
        self._stop.set()

    # the page builds the PDF (gui/web/score.js) and hands it over as base64; this asks where to save it
    def save_pdf(self, pdf_base64):
        try:
            path = self._window.create_file_dialog(webview.FileDialog.SAVE, save_filename='Transcription.pdf',
                                                   file_types=('PDF (*.pdf)',))
            if not path:
                return {'cancelled': True}
            path = path if isinstance(path, str) else path[0]
            if not path.lower().endswith('.pdf'):
                path += '.pdf'
            with open(path, 'wb') as file:
                file.write(base64.b64decode(pdf_base64))
            return {'saved': path}
        except Exception as error:
            return {'error': f"Couldn't save the PDF: {error}"}

    def _run(self, timing, window):
        try:
            transcriber = Transcriber(timing, self._piece, lambda number: self._send('measure', number=number), window)
            with mic.open_stream() as stream:
                self._send('phase', phase='room')
                transcriber.read_room()
                self._send('phase', phase='countin')
                # the metronome counts in, then keeps the beat until Stop. Recording starts on its downbeat
                metronome = Metronome(timing, lambda beat, measure: self._send('beat', beat=beat, measure=measure),
                                      self._stop)
                metronome.start()
                if metronome.wait_for_downbeat():
                    self._send('phase', phase='listening')
                    transcriber.listen(stream, self._stop)
                transcriber.finish()
            self._send('stopped')
        except Exception as error:  # e.g. no microphone: tell the page instead of dying silently on this thread
            self._stop.set()  # also stops the metronome
            self._send('error', message=f"Recording failed: {error}")

    # audio file -> notes -> sheet music, in real time: the file goes through the same note detection and measure logic
    # as live audio, a beat at a time at the speed of the music, starting from its first note, with the metronome
    # running. Notes and bar lines reach the page as they're found, just like recording from the microphone
    def _run_file(self, path, tempo, signature, window):
        name = os.path.basename(path)
        try:
            sr = mic.SAMPLE_RATE
            self._send('phase', phase='reading', name=name, signature=signature,
                       beats=TimingService(120, sr, signature).beats)
            audio = audio_file.load(path, sr)
            audio_file.check_length(audio, sr, name)
            if tempo is None:
                tempo = audio_file.detect_tempo(audio, sr, MIN_BPM, MAX_BPM)
                if tempo is None:
                    raise audio_file.AudioFileError(f"Couldn't find a beat in {name}. Untick Detect tempo and set the BPM")
                self._send('tempo', bpm=tempo)
            timing = TimingService(tempo, sr, signature)
            transcriber = Transcriber(timing, self._piece, lambda number: self._send('measure', number=number), window)
            transcriber.noise_floor = audio_file.noise_floor(audio, window)
            audio = audio_file.from_first_sound(audio, transcriber.noise_floor, sr, window)
            self._send('phase', phase='transcribing', name=name)
            shown = [-1]  # last whole percent sent, so the page isn't flooded with updates

            def progress(fraction):
                if int(fraction * 100) > shown[0]:
                    shown[0] = int(fraction * 100)
                    self._send('progress', percent=shown[0])

            # no count-in: the file starts by itself, so the metronome starts on its first note, and so does the clock
            # the transcription keeps time by
            metronome = Metronome(timing, lambda beat, measure: self._send('beat', beat=beat, measure=measure),
                                  self._stop, count_in_measures=0)
            started = time.perf_counter()
            metronome.start()
            transcriber.transcribe(audio, self._stop, progress, started)
            self._stop.set()  # the file has ended (or Stop was pressed): stop the metronome
            transcriber.finish()
            self._send('stopped')
        except audio_file.AudioFileError as error:
            self._stop.set()
            self._send('error', message=str(error))
        except Exception as error:
            self._stop.set()
            self._send('error', message=f"Couldn't transcribe {name}: {error}")

    def _piece(self, *piece):
        self._send('piece', **self._piece_data(*piece))

    def _piece_data(self, measure, note, frames, denomination, tie_prev, tie_next):
        value, kind = denomination.rsplit(' ', 1)  # 'Dotted Quarter Note' -> 'Dotted Quarter', 'Note'
        return {'measure': measure, 'key': vex_key(note), 'value': value, 'rest': kind == 'Rest', 'frames': int(frames),
                'tie_prev': tie_prev, 'tie_next': tie_next}

    def _send(self, kind, **data):
        try:
            self._window.evaluate_js(f"window.onEvent({json.dumps({'type': kind, **data})})")
        except Exception:  # the window was closed while recording
            self._stop.set()
