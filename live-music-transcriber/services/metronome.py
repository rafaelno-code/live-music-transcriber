import threading
import time

# keeps the beat on its own thread from the start of the count-in until `stop` (a threading.Event) is set.
# Calls on_beat(beat, measure) on every beat: measure is -1 and 0 for a 2 measure count-in, then 1, 2, ... once
# recording has started. Each beat is scheduled against the time the metronome started rather than by sleeping one
# beat after the last, so small delays don't add up and the clicks stay on the bar lines, which the recording counts
# in audio samples
class Metronome:

    def __init__(self, timing, on_beat, stop, count_in_measures=2):
        self.timing = timing
        self.on_beat = on_beat
        self.stop = stop
        self.count_in_measures = count_in_measures
        self.downbeat = threading.Event()  # set on beat 1 of the first recorded measure (or when stopped)

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    # blocks until the count-in is over. Returns False if `stop` was set during it
    def wait_for_downbeat(self):
        self.downbeat.wait()
        return not self.stop.is_set()

    def _run(self):
        beats = self.timing.beats
        started = time.perf_counter()
        tick = 0
        while not self.stop.is_set():
            if tick == self.count_in_measures * beats:
                self.downbeat.set()  # recording starts on this beat
            self.on_beat(tick % beats + 1, tick // beats - self.count_in_measures + 1)
            tick += 1
            if self.stop.wait(max(0.0, started + tick * self.timing.beat_time - time.perf_counter())):
                break
        self.downbeat.set()  # stopped during the count-in: let wait_for_downbeat return
