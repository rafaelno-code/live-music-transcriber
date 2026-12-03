import librosa
import numpy as np
from typing import NamedTuple

fmax = librosa.note_to_hz('C7')
HOP_LENGTH = 512

# lowest note listened for and window size in samples. A note needs ~3.5 cycles in the window to be read reliably
# (2048: from about A2, 4096: from about G1); longer windows blur fast notes, so only the low staves use 4096
class Window(NamedTuple):
    fmin: float
    frame_length: int

    @property
    def lookback(self):  # frames until a window no longer overlaps the current one
        return self.frame_length // HOP_LENGTH

WINDOWS = {
    'treble': Window(librosa.note_to_hz('C2'), 2048),
    'bass': Window(librosa.note_to_hz('E1'), 4096),
    'grand': Window(librosa.note_to_hz('E1'), 4096),
}
DEFAULT_WINDOW = WINDOWS['treble']

# min_prob is low because the noise floor already catches silence, and real instruments often read 0.1 - 0.3 mid-note
def detect_frequencies(audio, sr, noise_floor, window=DEFAULT_WINDOW, min_prob=0.1, onset_ratio=1.5):
    f0, _, voiced_prob = librosa.pyin(audio, sr=sr, fmin=window.fmin, fmax=fmax,
                                      frame_length=window.frame_length, hop_length=HOP_LENGTH, center=False)
    rms = librosa.feature.rms(y=audio, frame_length=window.frame_length, hop_length=HOP_LENGTH, center=False)[0]
    f0[(rms < noise_floor) | (voiced_prob < min_prob)] = np.nan
    onsets = detect_onsets(rms, noise_floor, onset_ratio, window.lookback)
    return f0, onsets

def detect_onsets(rms, noise_floor, ratio, lookback):
    """Flag the frames where loudness starts jumping above its recent minimum."""
    # inf padding: frames with no history yet can never look like a jump
    history = np.concatenate([np.full(lookback + 1, np.inf), rms])
    recent_min = np.lib.stride_tricks.sliding_window_view(history, lookback)[:-1].min(axis=1)
    level = history[lookback:]
    rising = (level > noise_floor) & (level > ratio * recent_min)
    return rising[1:] & ~rising[:-1]  # only the first frame of each jump

def note_name(note):
    return librosa.midi_to_note(note) if note else ''

def snap_to_note(midi, current, candidate, tolerance):
    if np.isnan(midi):
        return ''
    for held in (current, candidate):
        if held and abs(midi - held) <= tolerance:
            return held
    return int(round(midi))

# state: (current, frames, candidate, candidate_frames, split_at, tongued). tongued: the candidate came right after
# silence. A short pitch with silence on both sides is a separately played note rather than a slide between two
# notes, so it only needs half of min_frames
def track_notes(f0, onsets, state, min_frames=10, min_rest_frames=None, tolerance=0.7):
    current, frames, candidate, candidate_frames, split_at, tongued = state
    finished = []
    for midi, onset in zip(librosa.hz_to_midi(f0), onsets):
        note = snap_to_note(midi, current, candidate, tolerance)
        if current is None:
            current = note
        if note == '' and candidate and tongued and candidate_frames >= min_frames / 2:
            finished.append((note_name(current), frames))
            current, frames = candidate, candidate_frames
            candidate, candidate_frames = None, 0
            split_at = None
        if onset and current and split_at is None and frames >= min_frames:
            # possible re-attack: where current would end if the same note carries on. A gap just before it
            # (candidate frames not yet added to current) belongs to the first note, like any gap between notes
            split_at = frames + candidate_frames
        if note == current:
            frames += 1 + candidate_frames  # glitch over, keep its frames
            candidate, candidate_frames = None, 0
            if split_at is not None and frames - split_at >= min_frames:
                finished.append((note_name(current), split_at))
                frames -= split_at
                split_at = None
        elif note == candidate:
            candidate_frames += 1
            octave_jump = note and current and (note - current) % 12 == 0
            if candidate_frames >= (min_rest_frames if not note or octave_jump else min_frames):
                finished.append((note_name(current), frames))
                current, frames = candidate, candidate_frames
                candidate, candidate_frames = None, 0
                split_at = None  # the attack belonged to the new note
        else:
            tongued = (candidate if candidate is not None else current) == ''  # previous frame was silent
            frames += candidate_frames
            candidate, candidate_frames = note, 1
    return finished, (current, frames, candidate, candidate_frames, split_at, tongued)
