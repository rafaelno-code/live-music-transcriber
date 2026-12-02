# opens the transcriber window. Run from the live-music-transcriber directory with: python3 -m gui
from pathlib import Path
import webview
from gui.api import Api

PAGE = Path(__file__).parent / 'web' / 'index.html'
TOOLBAR_HEIGHT = 110  # px above the page for the controls
LETTER = 8.5 / 11

def window_size():
    try:
        screen_height = webview.screens[0].height
    except Exception:
        screen_height = 1000
    height = min(1100, screen_height - 80)
    return round((height - TOOLBAR_HEIGHT) * LETTER) + 32, height

def main():
    api = Api()
    width, height = window_size()
    window = webview.create_window('Live Music Transcriber', str(PAGE), js_api=api,
                                   width=width, height=height, min_size=(480, 600))
    api.attach(window)
    window.events.closed += api.stop
    webview.start()

if __name__ == '__main__':
    main()
