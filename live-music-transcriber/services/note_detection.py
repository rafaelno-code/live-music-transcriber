import librosa
import numpy as np

fmin = librosa.note_to_hz('E1')
fmax = librosa.note_to_hz('C7')

# a note needs ~3.5 cycles in the window to be read reliably, so 4096 reads down to about G1. Longer windows blur
# fast notes
FRAME_LENGTH = 4096
HOP_LENGTH = 512

ONSET_LOOKBACK = FRAME_LENGTH // HOP_LENGTH  # frames until a window no longer overlaps the current one

# min_prob is low because the noise floor already catches silence, and real instruments often read 0.1 - 0.3 mid-note
def detect_frequencies(audio, sr, noise_floor, min_prob=0.1, onset_ratio=1.5):
    f0, _, voiced_prob = librosa.pyin(audio, sr=sr, fmin=fmin, fmax=fmax,
                                      frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH, center=False)
    rms = librosa.feature.rms(y=audio, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH, center=False)[0]
    f0[(rms < noise_floor) | (voiced_prob < min_prob)] = np.nan
    onsets = detect_onsets(rms, noise_floor, onset_ratio)
    return f0, onsets

def detect_onsets(rms, noise_floor, ratio):
    """Flag the frames where loudness starts jumping above its recent minimum."""
    # inf padding: frames with no history yet can never look like a jump
    history = np.concatenate([np.full(ONSET_LOOKBACK + 1, np.inf), rms])
    recent_min = np.lib.stride_tricks.sliding_window_view(history, ONSET_LOOKBACK)[:-1].min(axis=1)
    level = history[ONSET_LOOKBACK:]
    rising = (level > noise_floor) & (level > ratio * recent_min)
    return rising[1:] & ~rising[:-1]  # only the first frame of each jump

def note_name(note):
    return librosa.midi_to_note(note) if note else ''

# only the note being held gets the wider tolerance (for vibrato); anything else goes to the nearest semitone, so a
# stray frame at the start of a note can't pull the rest of it onto the wrong pitch
def snap_to_note(midi, current, tolerance):
    if np.isnan(midi):
        return ''
    if current and abs(midi - current) <= tolerance:
        return current
    return int(round(midi))

# state: (current, frames, candidate, candidate_frames, split_at, tongued). tongued: the candidate came right after
# silence. A short pitch with silence on both sides is a separately played note rather than a slide between two
# notes, so it only needs half of min_frames
def track_notes(f0, onsets, state, min_frames=10, min_rest_frames=None, tolerance=0.6):
    current, frames, candidate, candidate_frames, split_at, tongued = state
    finished = []
    for midi, onset in zip(librosa.hz_to_midi(f0), onsets):
        note = snap_to_note(midi, current, tolerance)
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
            # an octave away from the held note is often a misread octave, so it has to last longer to count, unless
            # it's freshly attacked after a silence
            octave_jump = note and current and (note - current) % 12 == 0 and not tongued
            if candidate_frames >= (min_rest_frames if not note or octave_jump else min_frames):
                if not note and current and frames < min_frames:
                    # a note too short to show (e.g. a blip in a silence) becomes part of the rest, not a gap
                    current, frames = '', frames + candidate_frames
                else:
                    finished.append((note_name(current), frames))
                    current, frames = candidate, candidate_frames
                candidate, candidate_frames = None, 0
                split_at = None  # the attack belonged to the new note
        else:
            tongued = (candidate if candidate is not None else current) == ''  # previous frame was silent
            frames += candidate_frames
            candidate, candidate_frames = note, 1
    return finished, (current, frames, candidate, candidate_frames, split_at, tongued)
