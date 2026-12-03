from services import mic_recording as mic, note_detection as nd
import librosa
import numpy as np
import time

CONTEXT_SECONDS = 0.5  # audio before each beat that pyin re-reads for context
SHORTEST_NOTE_SECONDS = 0.06  # a note never has to last longer than this to count, whatever the tempo

# counts `measures` measures in, calling on_beat(beat) on every beat. Returns False if `stop` (a threading.Event)
# was set before the count-in finished
def count_in(timing, on_beat, stop, measures=2):
    for _ in range(measures):
        for beat in range(1, timing.beats + 1):
            if stop.is_set():
                return False
            on_beat(beat)
            stop.wait(timing.beat_time)
    return not stop.is_set()

# the live transcription: turns microphone audio into notes and rests lined up with the measures.
# What it hears is reported through two callbacks, so the console and the GUI can show it their own way:
#   on_piece(measure, note, frames, denomination, tie_prev, tie_next) for every note or rest (note == '' for a rest).
#     tie_prev / tie_next: a note held over a bar line is reported as one piece per measure, tied to each other.
#     A note cut at the bar line while it's still being held can't be marked tie_next yet (it might stop right on the
#     bar line), so there only its continuation is marked, with tie_prev, once it's clear the note carried on
#   on_measure(number) whenever a new measure starts
class Transcriber:

    def __init__(self, timing, on_piece, on_measure):
        self.timing = timing
        self.on_piece = on_piece
        self.on_measure = on_measure
        self.snap = timing.beat_frames / 8  # how far off a note value or bar line still counts as on it
        # minimum length of a note in frames: the same, but capped so a slow (or wrongly detected) tempo only changes
        # how notes are written, not which notes are found
        self.min_frames = min(self.snap, SHORTEST_NOTE_SECONDS * mic.SAMPLE_RATE / nd.HOP_LENGTH)
        # shorter silences are the gap between two notes (or window blur between them), not a rest
        self.min_rest_frames = max(timing.beat_frames / 4, nd.ONSET_LOOKBACK)
        # samples the analysis runs behind the audio, so a note starting on a bar line is already confirmed when the
        # bar line is reached: a full window, a window of blur at the note change, then min_frames of the new note
        self.lag = 2 * nd.FRAME_LENGTH - nd.HOP_LENGTH + int(self.min_frames * nd.HOP_LENGTH)
        self.state = (None, 0, None, 0, None, False)
        self.shown_measure = None
        self.noise_floor = None
        self.held_tied = False  # the note being held was cut at a bar line, so its next piece is tied to the last one
        # audio just before the current beat: pyin reads each frame in context, so without it the start of every beat
        # came out shaky. Its frames were already reported and are skipped
        self.context = np.empty(0, dtype=np.float32)
        self.context_length = int(CONTEXT_SECONDS * mic.SAMPLE_RATE) // nd.HOP_LENGTH * nd.HOP_LENGTH

    # 1 second of room sound sets the level below which audio counts as silence
    def read_room(self):
        ambient = mic.read_chunk(1.0)
        self.noise_floor = 3 * librosa.feature.rms(y=ambient)[0].mean()

    # transcribes from the downbeat until `stop` (a threading.Event) is set. Call finish() afterwards
    def listen(self, stream, stop):
        sr = mic.SAMPLE_RATE
        mic.discard_buffered()  # recording starts on beat 1, not during the count-in
        # audio reaches us stream.latency late, so the first that much was captured before the downbeat
        buffer = mic.read_chunk(stream.latency)[int(stream.latency * sr):]
        buffer = np.concatenate([buffer, mic.read_chunk(self.lag / sr)])
        self.context = np.empty(0, dtype=np.float32)
        while not stop.is_set():
            buffer = self.analyse(np.concatenate([buffer, mic.read_chunk(self.timing.beat_time)]))

    # transcribes a whole recording (e.g. an audio file, at mic.SAMPLE_RATE and starting on the downbeat) exactly like
    # live audio: one beat at a time. With `started` (a time.perf_counter() value) it goes at the speed of the music, as
    # if the recording were being played into the microphone from that moment: each beat is analysed once it has
    # "finished playing". Without it, it goes as fast as it can. Stops early if `stop` is set, and calls
    # on_progress(fraction done) after every beat. Call finish() afterwards
    def transcribe(self, audio, stop, on_progress=lambda fraction: None, started=None):
        sr = mic.SAMPLE_RATE
        chunk = int(self.timing.beat_time * sr)
        audio = np.concatenate([audio, np.zeros(nd.FRAME_LENGTH, dtype=np.float32)])  # so the last frames get analysed
        buffer = np.empty(0, dtype=np.float32)
        self.context = np.empty(0, dtype=np.float32)
        start = 0
        for end in range(chunk + self.lag, len(audio) + chunk, chunk):  # each beat is read `lag` late (see __init__)
            end = min(end, len(audio))
            wait = started + end / sr - time.perf_counter() if started is not None else 0
            if stop.wait(wait) if wait > 0 else stop.is_set():
                break
            buffer = self.analyse(np.concatenate([buffer, audio[start:end]]))
            start = end
            on_progress(end / len(audio))

    # finds the notes in the next beat of audio and lines them up with the measures. Returns the tail of `buffer` that
    # couldn't be analysed yet, to go in front of the next beat
    def analyse(self, buffer):
        if len(buffer) < nd.FRAME_LENGTH:
            return buffer
        audio = np.concatenate([self.context, buffer])
        skip = len(self.context) // nd.HOP_LENGTH  # frames already analysed last time
        n_frames = 1 + (len(audio) - nd.FRAME_LENGTH) // nd.HOP_LENGTH
        f0, onsets = nd.detect_frequencies(audio, mic.SAMPLE_RATE, self.noise_floor)
        finished, self.state = nd.track_notes(f0[skip:], onsets[skip:], self.state, self.min_frames, self.min_rest_frames)
        self.show(finished)
        self.advance_measures()
        analysed = n_frames * nd.HOP_LENGTH
        self.context = audio[max(0, analysed - self.context_length):analysed]
        return audio[analysed:]  # keep the tail for the next chunk

    # reports whatever was still playing (and any notes held back as a possible triplet) when recording stops
    def finish(self):
        current, frames, _, candidate_frames, _, _ = self.state
        self.show([(nd.note_name(current), frames + candidate_frames)])
        self.emit(self.timing.flush(self.snap, self.min_rest_frames))

    # lines finished notes up with the measures and reports them. The first finished note is always the one that was
    # being held, so if that was cut at a bar line it's tied to the piece already reported
    def show(self, finished):
        for note, length in finished:
            tie_prev, self.held_tied = self.held_tied, False
            self.emit(self.timing.add(note, length, self.snap, self.min_rest_frames, tie_prev))

    # reports placed pieces, announcing a new measure whenever the measure number changes
    def emit(self, pieces):
        for measure, note, frames, denomination, tie_prev, tie_next in pieces:
            if measure != self.shown_measure:
                self.on_measure(measure)
                self.shown_measure = measure
            if frames >= self.min_frames:  # anything shorter is timing slop around a bar line, not a note or rest
                self.on_piece(measure, note, frames, denomination, tie_prev, tie_next)

    # keeps the measures moving in real time: a new measure starts as soon as the audio reaches its bar line.
    # A note held (or a rest still going) over the bar line is reported up to the bar line right away; the rest of it
    # is reported in the new measure once it ends
    def advance_measures(self):
        timing, snap = self.timing, self.snap
        current, frames, candidate, candidate_frames, split_at, tongued = self.state
        started = current is not None
        # within `snap` of the bar line counts as there
        while timing.frames_to_bar() < snap or (started and frames >= timing.frames_to_bar() - snap):
            part = min(frames, timing.frames_to_bar()) if started else 0
            if part >= snap:
                self.show([(nd.note_name(current), part)])
                self.held_tied = True  # if what's left of it turns out to be a note, it continues this one
                frames -= part
                if split_at is not None:  # keep a possible re-attack pointing at the same frame
                    split_at = split_at - part if split_at > part else None
            # a triplet can't run over a bar line, so notes still held back go out as ordinary notes. One that runs over
            # the bar line already starts the next measure, so the measure is only closed here if that didn't happen
            measure = timing.measure
            self.emit(timing.flush(snap, self.min_rest_frames))
            if timing.measure == measure:
                timing.close_measure()
            self.shown_measure = timing.measure
            self.on_measure(timing.measure)
        self.state = (current, frames, candidate, candidate_frames, split_at, tongued)
