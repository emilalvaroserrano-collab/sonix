"""Change-driven scene analysis: OCR only what changed, detect controls every frame."""
from __future__ import annotations

import time
from collections import OrderedDict
from dataclasses import dataclass

import numpy as np

from .diff import changed_regions
from .ocr import Ocr
from .scene import Box, Element, Scene, intersects, reading_order

PAD = 16
MAX_KEYS = 8


@dataclass
class _Frame:
    img: np.ndarray
    texts: list[Element]


def _pad(box: Box, w: int, h: int, pad: int = PAD) -> Box:
    return (max(0, box[0] - pad), max(0, box[1] - pad), min(w, box[2] + pad), min(h, box[3] + pad))


def _union(a: Box, b: Box) -> Box:
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def _merge_overlapping(boxes: list[Box]) -> list[Box]:
    merged: list[Box] = []
    for box in boxes:
        for i, m in enumerate(merged):
            if intersects(box, m):
                merged[i] = _union(box, m)
                break
        else:
            merged.append(box)
    return merged if len(merged) == len(boxes) else _merge_overlapping(merged)


class Analyzer:
    def __init__(self, ocr: Ocr | None = None, detector=None):
        self.ocr = ocr or Ocr()
        self.detector = detector
        self.frames: OrderedDict[str, _Frame] = OrderedDict()

    def analyze(self, img: np.ndarray, key: str = "default") -> Scene:
        start = time.perf_counter()
        h, w = img.shape[:2]
        prev = self.frames.get(key)
        changed = changed_regions(prev.img if prev else None, img)

        if prev is None or changed == [(0, 0, w, h)]:
            texts = self.ocr.read(img)
        else:
            texts = list(prev.texts)
            if changed:
                regions = [_pad(r, w, h) for r in changed]
                # Grow each region to whole cached text boxes it touches, so lines are re-read entire.
                for t in texts:
                    regions = [_union(r, t.box) if intersects(r, t.box) else r for r in regions]
                regions = _merge_overlapping(regions)
                texts = [t for t in texts if not any(intersects(t.box, r) for r in regions)]
                for r in regions:
                    texts.extend(self.ocr.read(img, r))

        controls = self.detector.detect(img) if self.detector else []
        self.frames[key] = _Frame(img=img.copy(), texts=[Element(t.kind, t.label, t.box, t.conf, words=t.words) for t in texts])
        self.frames.move_to_end(key)
        while len(self.frames) > MAX_KEYS:
            self.frames.popitem(last=False)

        elements = reading_order([Element(e.kind, e.label, e.box, e.conf, words=e.words) for e in texts + controls])
        return Scene(width=w, height=h, elements=elements, changed=changed, ms=(time.perf_counter() - start) * 1000)
