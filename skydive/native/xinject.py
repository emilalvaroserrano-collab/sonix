#!/usr/bin/env python3
"""Sonix Skydive X11 input injector and screen grabber.

A persistent helper that injects pointer and keyboard input through the XTEST
extension (libXtst) using only the standard library (ctypes). It speaks JSON
lines on stdin/stdout so the Node service pays no per-action process spawn.

It also captures the root window through MIT-SHM (libXext): the X server writes
the frame into a reusable shared-memory segment, and one memcpy copies it into a
memory-mapped file under /dev/shm that the Node service reads.

Request:  {"id": 1, "op": "move", "x": 10, "y": 20}
Response: {"id": 1, "ok": true}  or  {"id": 1, "ok": false, "error": "..."}

Ops: geometry, pointer, move{x,y}, button{button,down}, click{button,count,delay_ms},
     keys{keys:[name...], down}, key{combo, repeat}, type{text, delay_ms},
     capture -> {shm: true, w, h, stride, path} (BGRX rows), or {shm: false} without MIT-SHM
"""
import ctypes
import ctypes.util
import json
import mmap
import os
import sys
import tempfile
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

try:
    XE = _load("Xext")
    LIBC = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6", use_errno=True)
except OSError:  # no MIT-SHM client library: capture reports shm:false
    XE = LIBC = None


class XShmSegmentInfo(ctypes.Structure):
    _fields_ = [("shmseg", ctypes.c_ulong), ("shmid", ctypes.c_int), ("shmaddr", ctypes.c_void_p),
                ("readOnly", ctypes.c_int)]


class XImage(ctypes.Structure):
    # Leading fields of Xlib's XImage; the rest (obdata, funcs) is never touched from Python.
    _fields_ = [("width", ctypes.c_int), ("height", ctypes.c_int), ("xoffset", ctypes.c_int),
                ("format", ctypes.c_int), ("data", ctypes.c_void_p), ("byte_order", ctypes.c_int),
                ("bitmap_unit", ctypes.c_int), ("bitmap_bit_order", ctypes.c_int),
                ("bitmap_pad", ctypes.c_int), ("depth", ctypes.c_int), ("bytes_per_line", ctypes.c_int),
                ("bits_per_pixel", ctypes.c_int), ("red_mask", ctypes.c_ulong),
                ("green_mask", ctypes.c_ulong), ("blue_mask", ctypes.c_ulong)]


class XErrorEvent(ctypes.Structure):
    _fields_ = [("type", ctypes.c_int), ("display", Display_p), ("resourceid", ctypes.c_ulong),
                ("serial", ctypes.c_ulong), ("error_code", ctypes.c_ubyte), ("request_code", ctypes.c_ubyte),
                ("minor_code", ctypes.c_ubyte)]


ERROR_HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, Display_p, ctypes.POINTER(XErrorEvent))
X.XSetErrorHandler.restype = ctypes.c_void_p
X.XSetErrorHandler.argtypes = [ctypes.c_void_p]
X.XDefaultVisual.restype = ctypes.c_void_p
X.XDefaultVisual.argtypes = [Display_p, ctypes.c_int]
X.XDefaultDepth.argtypes = [Display_p, ctypes.c_int]
if XE is not None:
    XE.XShmQueryExtension.argtypes = [Display_p]
    XE.XShmCreateImage.restype = ctypes.POINTER(XImage)
    XE.XShmCreateImage.argtypes = [Display_p, ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_void_p,
                                   ctypes.POINTER(XShmSegmentInfo), ctypes.c_uint, ctypes.c_uint]
    XE.XShmAttach.argtypes = [Display_p, ctypes.POINTER(XShmSegmentInfo)]
    XE.XShmDetach.argtypes = [Display_p, ctypes.POINTER(XShmSegmentInfo)]
    XE.XShmGetImage.argtypes = [Display_p, Window, ctypes.POINTER(XImage), ctypes.c_int, ctypes.c_int,
                                ctypes.c_ulong]
    LIBC.shmget.restype = ctypes.c_int
    LIBC.shmget.argtypes = [ctypes.c_int, ctypes.c_size_t, ctypes.c_int]
    LIBC.shmat.restype = ctypes.c_void_p
    LIBC.shmat.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
    LIBC.shmdt.argtypes = [ctypes.c_void_p]
    LIBC.shmctl.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]

IPC_PRIVATE = 0
IPC_CREAT = 0o1000
IPC_RMID = 0
ZPixmap = 2
LSBFirst = 0
ALL_PLANES = (1 << (8 * ctypes.sizeof(ctypes.c_ulong))) - 1


class ShmGrabber:
    """Root-window capture into one reusable MIT-SHM segment and one mapped output file."""

    def __init__(self, display, screen, root):
        self.d, self.screen, self.root = display, screen, root
        self.available = XE is not None and bool(XE.XShmQueryExtension(display))
        self.seg = None      # XShmSegmentInfo while attached
        self.img = None      # POINTER(XImage)
        self.size = (0, 0)
        self.out = None      # (fd, mmap, ctypes view) of the output file
        shm_dir = "/dev/shm" if os.path.isdir("/dev/shm") else tempfile.gettempdir()
        self.path = os.path.join(shm_dir, f"skydive-{os.getpid()}.raw")
        self.errors = []
        self._handler = ERROR_HANDLER(self._on_error)  # keep a reference for the C side

    def _on_error(self, _display, event):
        self.errors.append(event.contents.error_code)
        return 0

    def _guarded(self, fn):
        """Run fn with a non-fatal X error handler (Xlib's default one exits the process)."""
        self.errors.clear()
        previous = X.XSetErrorHandler(ctypes.cast(self._handler, ctypes.c_void_p))
        try:
            result = fn()
            X.XSync(self.d, 0)
        finally:
            X.XSetErrorHandler(previous)
        if self.errors:
            raise RuntimeError(f"X error {self.errors[0]} during MIT-SHM capture")
        return result

    def _alloc(self, w, h):
        visual = X.XDefaultVisual(self.d, self.screen)
        depth = X.XDefaultDepth(self.d, self.screen)
        seg = XShmSegmentInfo()
        img = XE.XShmCreateImage(self.d, visual, depth, ZPixmap, None, ctypes.byref(seg), w, h)
        if not img:
            raise RuntimeError("XShmCreateImage failed")
        im = img.contents
        if (im.bits_per_pixel != 32 or im.byte_order != LSBFirst or im.red_mask != 0xFF0000
                or im.green_mask != 0xFF00 or im.blue_mask != 0xFF):
            X.XFree(img)
            raise LookupError("screen format is not 32-bit BGRX")
        nbytes = im.bytes_per_line * h
        seg.shmid = LIBC.shmget(IPC_PRIVATE, nbytes, IPC_CREAT | 0o600)
        if seg.shmid < 0:
            X.XFree(img)
            raise OSError(ctypes.get_errno(), "shmget failed")
        addr = LIBC.shmat(seg.shmid, None, 0)
        if addr in (None, ctypes.c_void_p(-1).value):
            LIBC.shmctl(seg.shmid, IPC_RMID, None)
            X.XFree(img)
            raise OSError(ctypes.get_errno(), "shmat failed")
        seg.shmaddr = addr
        im.data = addr
        seg.readOnly = 0
        try:
            self._guarded(lambda: XE.XShmAttach(self.d, ctypes.byref(seg)))
        except Exception:
            LIBC.shmdt(ctypes.c_void_p(addr))
            LIBC.shmctl(seg.shmid, IPC_RMID, None)
            X.XFree(img)
            raise
        # Both sides are attached; the segment now goes away with the last detach, even on a crash.
        LIBC.shmctl(seg.shmid, IPC_RMID, None)
        self.seg, self.img, self.size = seg, img, (w, h)
        self._map_output(nbytes)

    def _map_output(self, nbytes):
        self._unmap_output()
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        os.ftruncate(fd, nbytes)
        mm = mmap.mmap(fd, nbytes)
        self.out = (fd, mm, ctypes.c_char.from_buffer(mm))

    def _unmap_output(self):
        if self.out:
            fd, mm, view = self.out
            del view
            self.out = None
            mm.close()
            os.close(fd)

    def _free(self):
        if self.seg is not None:
            XE.XShmDetach(self.d, ctypes.byref(self.seg))
            X.XSync(self.d, 0)
            LIBC.shmdt(ctypes.c_void_p(self.seg.shmaddr))
            X.XFree(self.img)
            self.seg = self.img = None
            self.size = (0, 0)

    def close(self):
        self._free()
        self._unmap_output()
        try:
            os.unlink(self.path)
        except OSError:
            pass

    def capture(self):
        if not self.available:
            return {"shm": False}
        w, h = X.XDisplayWidth(self.d, self.screen), X.XDisplayHeight(self.d, self.screen)
        if self.size != (w, h):
            self._free()
            try:
                self._alloc(w, h)
            except (LookupError, RuntimeError, OSError):
                self.available = False  # e.g. a remote display or a 16-bit screen: use the fallback
                return {"shm": False}
        ok = self._guarded(lambda: XE.XShmGetImage(self.d, self.root, self.img, 0, 0, ALL_PLANES))
        if not ok:
            raise RuntimeError("XShmGetImage failed")
        stride = self.img.contents.bytes_per_line
        _, mm, view = self.out
        ctypes.memmove(ctypes.addressof(view), self.seg.shmaddr, stride * h)
        return {"shm": True, "w": w, "h": h, "stride": stride, "path": self.path}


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
        self.grabber = ShmGrabber(self.d, self.screen, self.root)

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

    def capture(self):
        return self.grabber.capture()


def main():
    inj = Injector()
    ops = {
        "geometry": inj.geometry, "pointer": inj.pointer, "move": inj.move, "button": inj.button,
        "click": inj.click, "keys": inj.keys, "key": inj.key, "type": inj.type, "capture": inj.capture,
    }
    print(json.dumps({"id": 0, "ok": True, "ready": True}), flush=True)
    try:
        serve(ops)
    finally:
        inj.grabber.close()


def serve(ops):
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
