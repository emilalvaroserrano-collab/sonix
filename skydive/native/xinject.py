#!/usr/bin/env python3
"""Sonix Skydive X11 input injector.

A persistent helper that injects pointer and keyboard input through the XTEST
extension (libXtst) using only the standard library (ctypes). It speaks JSON
lines on stdin/stdout so the Node service pays no per-action process spawn.

Request:  {"id": 1, "op": "move", "x": 10, "y": 20}
Response: {"id": 1, "ok": true}  or  {"id": 1, "ok": false, "error": "..."}

Ops: geometry, pointer, move{x,y}, button{button,down}, click{button,count,delay_ms},
     keys{keys:[name...], down}, key{combo, repeat}, type{text, delay_ms}
"""
import ctypes
import ctypes.util
import json
import sys
import time

Display_p = ctypes.c_void_p
KeySym = ctypes.c_ulong
Window = ctypes.c_ulong


def _load(name):
    path = ctypes.util.find_library(name)
    if not path:
        raise OSError(f"lib{name} not found")
    return ctypes.cdll.LoadLibrary(path)


X = _load("X11")
XT = _load("Xtst")

X.XOpenDisplay.restype = Display_p
X.XOpenDisplay.argtypes = [ctypes.c_char_p]
X.XDefaultScreen.argtypes = [Display_p]
X.XDisplayWidth.argtypes = [Display_p, ctypes.c_int]
X.XDisplayHeight.argtypes = [Display_p, ctypes.c_int]
X.XDefaultRootWindow.restype = Window
X.XDefaultRootWindow.argtypes = [Display_p]
X.XQueryPointer.argtypes = [Display_p, Window] + [ctypes.c_void_p] * 7
X.XStringToKeysym.restype = KeySym
X.XStringToKeysym.argtypes = [ctypes.c_char_p]
X.XKeysymToKeycode.restype = ctypes.c_ubyte
X.XKeysymToKeycode.argtypes = [Display_p, KeySym]
X.XDisplayKeycodes.argtypes = [Display_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
X.XGetKeyboardMapping.restype = ctypes.POINTER(KeySym)
X.XGetKeyboardMapping.argtypes = [Display_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
X.XChangeKeyboardMapping.argtypes = [Display_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(KeySym), ctypes.c_int]
X.XFree.argtypes = [ctypes.c_void_p]
X.XSync.argtypes = [Display_p, ctypes.c_int]
X.XFlush.argtypes = [Display_p]
XT.XTestQueryExtension.argtypes = [Display_p] + [ctypes.POINTER(ctypes.c_int)] * 4
XT.XTestFakeMotionEvent.argtypes = [Display_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
XT.XTestFakeButtonEvent.argtypes = [Display_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
XT.XTestFakeKeyEvent.argtypes = [Display_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

XK_Shift_L = 0xFFE1
XK_Return = 0xFF0D
XK_Tab = 0xFF09

ALIASES = {
    "ctrl": "Control_L", "control": "Control_L", "alt": "Alt_L", "shift": "Shift_L",
    "super": "Super_L", "meta": "Super_L", "cmd": "Super_L", "win": "Super_L",
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "backspace": "BackSpace", "del": "Delete", "delete": "Delete", "tab": "Tab",
    "space": "space", "pageup": "Page_Up", "page_up": "Page_Up", "pagedown": "Page_Down",
    "page_down": "Page_Down", "up": "Up", "down": "Down", "left": "Left", "right": "Right",
    "home": "Home", "end": "End", "insert": "Insert", "minus": "minus", "plus": "plus",
}


class Injector:
    def __init__(self):
        self.d = X.XOpenDisplay(None)
        if not self.d:
            raise RuntimeError("cannot open X display (is DISPLAY set?)")
        ints = [ctypes.c_int() for _ in range(4)]
        if not XT.XTestQueryExtension(self.d, *[ctypes.byref(i) for i in ints]):
            raise RuntimeError("X server lacks the XTEST extension")
        self.screen = X.XDefaultScreen(self.d)
        self.root = X.XDefaultRootWindow(self.d)
        lo, hi = ctypes.c_int(), ctypes.c_int()
        X.XDisplayKeycodes(self.d, ctypes.byref(lo), ctypes.byref(hi))
        self.min_kc, self.max_kc = lo.value, hi.value
        self.scratch = self._find_scratch_keycode()

    # --- keyboard mapping helpers -------------------------------------------------
    def _mapping_row(self, keycode):
        per = ctypes.c_int()
        row = X.XGetKeyboardMapping(self.d, keycode, 1, ctypes.byref(per))
        try:
            return [row[i] for i in range(per.value)]
        finally:
            X.XFree(row)

    def _find_scratch_keycode(self):
        for kc in range(self.max_kc, self.min_kc - 1, -1):
            if all(ks == 0 for ks in self._mapping_row(kc)):
                return kc
        return None

    def _set_scratch(self, keysym):
        syms = (KeySym * 2)(keysym, keysym)
        X.XChangeKeyboardMapping(self.d, self.scratch, 2, syms, 1)
        X.XSync(self.d, 0)
        time.sleep(0.02)  # let clients process MappingNotify before the key arrives

    def _clear_scratch(self):
        syms = (KeySym * 2)(0, 0)
        X.XChangeKeyboardMapping(self.d, self.scratch, 2, syms, 1)
        X.XSync(self.d, 0)

    @staticmethod
    def keysym_for_name(name):
        resolved = ALIASES.get(name.lower(), name)
        if len(resolved) == 1:
            return Injector.keysym_for_char(resolved)
        if resolved[:1] in ("f", "F") and resolved[1:].isdigit():
            resolved = "F" + resolved[1:]
        ks = X.XStringToKeysym(resolved.encode())
        if not ks:
            raise ValueError(f'unknown key "{name}"')
        return ks

    @staticmethod
    def keysym_for_char(ch):
        if ch == "\n":
            return XK_Return
        if ch == "\t":
            return XK_Tab
        cp = ord(ch)
        if 0x20 <= cp <= 0x7E or 0xA0 <= cp <= 0xFF:
            return cp
        return 0x01000000 | cp

    def _tap_keysym(self, keysym, delay_s):
        """Press and release one keysym, adding Shift or a scratch keycode as needed."""
        kc = X.XKeysymToKeycode(self.d, keysym)
        shift = False
        remapped = False
        if kc:
            row = self._mapping_row(kc)
            if row and row[0] == keysym:
                shift = False
            elif len(row) > 1 and row[1] == keysym:
                shift = True
            else:
                kc = 0
        if not kc:
            if self.scratch is None:
                raise RuntimeError("no free keycode to type this character")
            self._set_scratch(keysym)
            kc, remapped = self.scratch, True
        shift_kc = X.XKeysymToKeycode(self.d, XK_Shift_L)
        if shift:
            XT.XTestFakeKeyEvent(self.d, shift_kc, 1, 0)
        XT.XTestFakeKeyEvent(self.d, kc, 1, 0)
        XT.XTestFakeKeyEvent(self.d, kc, 0, 0)
        if shift:
            XT.XTestFakeKeyEvent(self.d, shift_kc, 0, 0)
        X.XSync(self.d, 0)
        if remapped:
            time.sleep(0.05)  # clients translate the key lazily; keep the mapping until they have
            self._clear_scratch()
        if delay_s:
            time.sleep(delay_s)

    def _keycode_for_name(self, name):
        ks = self.keysym_for_name(name)
        kc = X.XKeysymToKeycode(self.d, ks)
        if not kc:
            raise ValueError(f'key "{name}" is not on the keyboard map')
        return kc

    # --- ops ------------------------------------------------------------------------
    def geometry(self):
        return {"width": X.XDisplayWidth(self.d, self.screen), "height": X.XDisplayHeight(self.d, self.screen)}

    def pointer(self):
        root, child = Window(), Window()
        rx, ry, wx, wy = (ctypes.c_int() for _ in range(4))
        mask = ctypes.c_uint()
        X.XQueryPointer(self.d, self.root, ctypes.byref(root), ctypes.byref(child), ctypes.byref(rx),
                        ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
        return {"x": rx.value, "y": ry.value}

    def move(self, x, y):
        XT.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        X.XSync(self.d, 0)
        return {}

    def button(self, button, down):
        XT.XTestFakeButtonEvent(self.d, int(button), 1 if down else 0, 0)
        X.XSync(self.d, 0)
        return {}

    def click(self, button, count=1, delay_ms=80):
        for i in range(int(count)):
            XT.XTestFakeButtonEvent(self.d, int(button), 1, 0)
            XT.XTestFakeButtonEvent(self.d, int(button), 0, 0)
            X.XSync(self.d, 0)
            if i + 1 < count:
                time.sleep(delay_ms / 1000)
        return {}

    def keys(self, keys, down):
        codes = [self._keycode_for_name(k) for k in keys]
        for kc in (codes if down else reversed(codes)):
            XT.XTestFakeKeyEvent(self.d, kc, 1 if down else 0, 0)
        X.XSync(self.d, 0)
        return {}

    def key(self, combo, repeat=1):
        """Press a space-separated sequence of '+'-joined chords, e.g. "ctrl+a Delete"."""
        chords = [c.split("+") for c in combo.split()]
        for _ in range(int(repeat)):
            for chord in chords:
                *mods, last = chord
                mod_codes = [self._keycode_for_name(m) for m in mods]
                for kc in mod_codes:
                    XT.XTestFakeKeyEvent(self.d, kc, 1, 0)
                if mods:
                    last_kc = self._keycode_for_name(last)
                    XT.XTestFakeKeyEvent(self.d, last_kc, 1, 0)
                    XT.XTestFakeKeyEvent(self.d, last_kc, 0, 0)
                    X.XSync(self.d, 0)
                else:
                    self._tap_keysym(self.keysym_for_name(last), 0)
                for kc in reversed(mod_codes):
                    XT.XTestFakeKeyEvent(self.d, kc, 0, 0)
                X.XSync(self.d, 0)
        return {}

    def type(self, text, delay_ms=8):
        for ch in text:
            self._tap_keysym(self.keysym_for_char(ch), delay_ms / 1000)
        return {}


def main():
    inj = Injector()
    ops = {
        "geometry": inj.geometry, "pointer": inj.pointer, "move": inj.move, "button": inj.button,
        "click": inj.click, "keys": inj.keys, "key": inj.key, "type": inj.type,
    }
    print(json.dumps({"id": 0, "ok": True, "ready": True}), flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.pop("id", None)
            op = ops.get(req.pop("op", None))
            if op is None:
                raise ValueError("unknown op")
            out = {"id": req_id, "ok": True, **op(**req)}
        except Exception as exc:  # report every failure to the caller; never die on bad input
            out = {"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"id": 0, "ok": False, "error": f"{type(exc).__name__}: {exc}"}), flush=True)
        sys.exit(1)
