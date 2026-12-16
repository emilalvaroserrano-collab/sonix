"""UI control detection with a YOLO26 model exported to ONNX (NMS-free end-to-end head).

Model output: (1, N, 6) rows of x1, y1, x2, y2, score, class in the 640x640 letterboxed input.
"""
from __future__ import annotations

import ast
from pathlib import Path

import numpy as np
from PIL import Image

from . import accel
from .scene import Element

IMGSZ = 640
PAD_VALUE = 114


def preprocess(img: np.ndarray, imgsz: int = IMGSZ):
    """RGB frame -> letterboxed (1, 3, imgsz, imgsz) float32 model input, scale, x pad, y pad."""
    h, w = img.shape[:2]
    r = min(imgsz / h, imgsz / w)
    nw, nh = max(1, round(w * r)), max(1, round(h * r))
    resized = np.asarray(Image.fromarray(img).resize((nw, nh), Image.BILINEAR))
    canvas = np.full((imgsz, imgsz, 3), PAD_VALUE, dtype=np.uint8)
    dx, dy = (imgsz - nw) // 2, (imgsz - nh) // 2
    canvas[dy:dy + nh, dx:dx + nw] = resized
    return (canvas.astype(np.float32) / 255.0).transpose(2, 0, 1)[None], r, dx, dy


class Detector:
    def __init__(self, path: str | Path, conf: float = 0.35, imgsz: int = IMGSZ):
        import onnxruntime as ort

        self.session = ort.InferenceSession(str(path), providers=accel.providers())
        self.input_name = self.session.get_inputs()[0].name
        self.conf = conf
        self.imgsz = imgsz
        meta = self.session.get_modelmeta().custom_metadata_map
        self.names: list[str] = []
        if "names" in meta:
            parsed = ast.literal_eval(meta["names"])
            self.names = [parsed[i] for i in sorted(parsed)] if isinstance(parsed, dict) else list(parsed)

    def detect(self, img: np.ndarray) -> list[Element]:
        h, w = img.shape[:2]
        tensor, r, dx, dy = preprocess(img, self.imgsz)
        (out,) = self.session.run(None, {self.input_name: tensor})
        elements = []
        for x1, y1, x2, y2, score, cls in out[0]:
            if score < self.conf:
                continue
            box = (
                int(np.clip((x1 - dx) / r, 0, w)), int(np.clip((y1 - dy) / r, 0, h)),
                int(np.clip((x2 - dx) / r, 0, w)), int(np.clip((y2 - dy) / r, 0, h)),
            )
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            c = int(cls)
            label = self.names[c] if c < len(self.names) else f"class {c}"
            elements.append(Element(kind="control", label=label, box=box, conf=float(score)))
        return elements
