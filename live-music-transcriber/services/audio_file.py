import os
import shutil
import subprocess
import tempfile
import librosa
import numpy as np
from services import note_detection as nd

MIN_SECONDS = 5  # shorter files aren't transcribed

class AudioFileError(Exception):
    """A file that can't be transcribed. The message is meant for the user."""

# decodes an audio file to mono at `sr`. librosa reads WAV, FLAC, OGG, MP3, AIFF, CAF and more directly; anything else
# (M4A/AAC, ALAC, ...) is converted to WAV first with macOS's afconvert, or with ffmpeg if it's installed
def load(path, sr):
    try:
        audio, _ = librosa.load(path, sr=sr, mono=True)
    except Exception:
        audio = load_converted(path, sr)
    if not len(audio):
        raise AudioFileError(f"{os.path.basename(path)} has no audio in it")
    return audio.astype(np.float32)

def load_converted(path, sr):
    converters = []
    if shutil.which('afconvert'):
        converters.append(lambda source, wav: ['afconvert', '-f', 'WAVE', '-d', 'LEI16', source, wav])
    if shutil.which('ffmpeg'):
        converters.append(lambda source, wav: ['ffmpeg', '-v', 'error', '-y', '-i', source, '-vn', '-ac', '1', wav])
    with tempfile.TemporaryDirectory() as folder:
        wav = os.path.join(folder, 'audio.wav')
        for command in converters:
            try:
                subprocess.run(command(path, wav), check=True, capture_output=True, timeout=600)
                audio, _ = librosa.load(wav, sr=sr, mono=True)
                return audio
            except Exception:
                continue
    raise AudioFileError(f"Couldn't read {os.path.basename(path)} as audio")

def check_length(audio, sr, name):
    seconds = len(audio) / sr
    if seconds < MIN_SECONDS:
        raise AudioFileError(f"{name} is only {seconds:.1f} seconds long. Files need at least {MIN_SECONDS} seconds of audio")
    return seconds

# the file's average tempo in BPM (to 0.1), doubled or halved until it's between `low` and `high`. None if no beat can
# be found. Every beat is tracked and a straight line fitted through their times: its slope is the time per beat. That's
# far more precise than a single tempo estimate (100 BPM read as 99.4), which matters because the measures are laid
# out at this tempo for the whole file, so a 1% error puts the bar lines a whole beat out after 25 measures
def detect_tempo(audio, sr, low, high):
    rate = 22050  # plenty for finding the beat, and much faster
    y = librosa.resample(audio, orig_sr=sr, target_sr=rate)
    _, beats = librosa.beat.beat_track(y=y, sr=rate, units='time')
    if len(beats) >= 4:
        tempo = 60 / np.polyfit(np.arange(len(beats)), beats, 1)[0]
    else:  # too few beats to fit a line through: fall back to a single estimate
        tempo = float(np.atleast_1d(librosa.feature.tempo(y=y, sr=rate))[0])
    if not tempo > 0:
        return None
    while tempo < low:
        tempo *= 2
    while tempo > high:
        tempo /= 2
    return round(tempo, 1)

# the file's version of reading the room: 3 x the level of its quietest tenth, but at least 1% of its loudest moment
# (-40 dB), so a file with perfect digital silence doesn't count every faint sound as a note
def noise_floor(audio, window=nd.DEFAULT_WINDOW):
    rms = librosa.feature.rms(y=audio, frame_length=window.frame_length, hop_length=nd.HOP_LENGTH, center=False)[0]
    return max(3 * np.percentile(rms, 10), 0.01 * rms.max())

# the audio from the first note on: measure 1 starts where the music starts (pickups aren't handled yet).
# The first loud frame is found first, then the pitch detection is run on the second after it, because a frame only
# reads as a note once most of its window is the note: starting at the first loud frame would leave a few
# frames of "silence" in front of the first note and push every bar line that much early
def from_first_sound(audio, floor, sr, window=nd.DEFAULT_WINDOW):
    rms = librosa.feature.rms(y=audio, frame_length=window.frame_length, hop_length=nd.HOP_LENGTH, center=False)[0]
    loud = np.flatnonzero(rms > floor)
    if not len(loud):
        return audio
    start = loud[0] * nd.HOP_LENGTH
    f0, _ = nd.detect_frequencies(audio[start:start + sr], sr, floor, window)
    voiced = np.flatnonzero(~np.isnan(f0))
    return audio[start + (voiced[0] * nd.HOP_LENGTH if len(voiced) else 0):]
