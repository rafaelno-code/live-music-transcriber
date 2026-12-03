# opens the transcriber window. Run from the live-music-transcriber directory with: python3 -m gui
from pathlib import Path
import sys
import webview
from gui.api import Api

PAGE = Path(__file__).parent / 'web' / 'index.html'

# the whole screen (landscape on a normal display); the window also opens maximized so it fills it exactly
def window_size():
    try:
        screen = webview.screens[0]
        return screen.width, screen.height
    except Exception:
        return 1440, 900

# macOS: a window opened from a terminal often isn't made the active window, and the web view then spends a click on
# activating the window instead of passing it to the page (so everything needed two clicks). These let the first click
# through and bring the app to the front once the window is shown
def accept_first_click():
    if sys.platform != 'darwin':
        return
    import objc
    from webview.platforms.cocoa import BrowserView

    def acceptsFirstMouse_(self, event):
        return True

    objc.classAddMethods(BrowserView.WebKitHost,
                         [objc.selector(acceptsFirstMouse_, selector=b'acceptsFirstMouse:', signature=b'Z@:@')])

def bring_to_front():
    if sys.platform != 'darwin':
        return
    import AppKit
    from PyObjCTools import AppHelper
    AppHelper.callAfter(AppKit.NSRunningApplication.currentApplication().activateWithOptions_,
                        AppKit.NSApplicationActivateIgnoringOtherApps)

def main():
    accept_first_click()
    api = Api()
    width, height = window_size()
    window = webview.create_window('Live Music Transcriber', str(PAGE), js_api=api, width=width, height=height,
                                   x=0, y=0, maximized=True, min_size=(900, 600))
    api.attach(window)
    window.events.closed += api.stop
    window.events.shown += bring_to_front
    webview.start()

if __name__ == '__main__':
    main()
