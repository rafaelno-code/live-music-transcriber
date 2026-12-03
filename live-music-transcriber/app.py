from services import mic_recording as mic
from services.timing_service import TimingService
from services.transcriber import Transcriber, count_in
import threading

def describe(note, frames, denomination, tied):
    return f"{note or 'Rest'} - {denomination} ({frames} frames)" + (" - tied" if tied else "")

def main():
    tempo = int (input("Enter tempo (BPM): "))
    time_signature = list(map(int, input("Enter time signature (e.g., 4/4): ").split('/')))
    timing = TimingService(tempo, mic.SAMPLE_RATE, time_signature)
    transcriber = Transcriber(timing,
                              on_piece=lambda measure, note, frames, denomination, tie_prev, tie_next:
                                  print(describe(note, frames, denomination, tie_prev or tie_next)),
                              on_measure=lambda number: print(f"\n--- Measure {number} ---"))
    stop = threading.Event()  # never set here: the console version stops with Ctrl+C
    with mic.open_stream() as stream:
        try:
            print("Reading room... needs silence")
            transcriber.read_room()
            print("Count-in:")
            count_in(timing, lambda beat: print(beat, end='\n' if beat == timing.beats else ' ', flush=True), stop)
            print("Listening... (Ctrl+C to stop)")
            transcriber.listen(stream, stop)
        except KeyboardInterrupt:
            transcriber.finish()
            print("\nStopped.")

if __name__ == "__main__":
    main()
