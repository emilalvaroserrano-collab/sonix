"""Text recognition with RapidOCR (PaddleOCR models on ONNX Runtime, Apache-2.0)."""
from __future__ import annotations

import numpy as np

from . import accel
from .scene import Box, Element, word_boxes

MIN_SCORE = 0.5


class Ocr:
    def __init__(self, min_score: float = MIN_SCORE):
        from rapidocr_onnxruntime import RapidOCR  # imported lazily: loading models takes ~1 s

        self.engine = RapidOCR(
            # Always run text detection: the defaults read strips wider than 8:1 or <= 30 px tall
            # as a single line, which merges separate words on a toolbar.
            width_height_ratio=-1,
            min_height=0,
            # Screens are rendered at native resolution: never upscale crops (the default
            # upscales the short side to 736 px, ~10x the work on a one-line crop).
            det_limit_type="max",
            det_limit_side_len=1600,
            det_model_path=None,  # rapidocr 1.2.x requires this key with any det_* override; None = bundled model
            # Screen text is upright; skip the 180-degree classifier.
            use_angle_cls=False,
        )
        self.min_score = min_score
        self.sessions = _ort_sessions(self.engine)
        # RapidOCR 1.2 only knows CUDA (and only with onnxruntime-gpu); move its sessions onto
        # whichever accelerator accel picked through ONNX Runtime's own API instead.
        chosen = accel.providers()
        if chosen != [accel.CPU]:
            for session in self.sessions:
                session.set_providers(chosen)

    def read(self, img: np.ndarray, region: Box | None = None) -> list[Element]:
        """OCR the whole RGB image, or only `region`; boxes are returned in full-image coordinates."""
        ox, oy = 0, 0
        if region is not None:
            x0, y0, x1, y1 = region
            img = img[y0:y1, x0:x1]
            ox, oy = x0, y0
        if img.size == 0:
            return []
        result, _ = self.engine(np.ascontiguousarray(img[..., ::-1]))  # RapidOCR expects BGR
        elements = []
        for points, text, score in result or []:
            text = str(text).strip()
            score = float(score)
            if not text or score < self.min_score:
                continue
            xs = [p[0] for p in points]
            ys = [p[1] for p in points]
            box = (int(min(xs)) + ox, int(min(ys)) + oy, int(round(max(xs))) + ox, int(round(max(ys))) + oy)
            elements.append(Element(kind="text", label=text, box=box, conf=score, words=word_boxes(text, box)))
        return elements


def _ort_sessions(obj, depth: int = 3) -> list:
    """The ONNX Runtime sessions held by RapidOCR's detector/recognizer objects, in creation order."""
    import onnxruntime as ort

    found: list = []

    def walk(o, d):
        if isinstance(o, ort.InferenceSession):
            if all(o is not f for f in found):
                found.append(o)
        elif d > 0 and hasattr(o, "__dict__"):
            for v in vars(o).values():
                walk(v, d - 1)

    walk(obj, depth)
    return found
