from pathlib import Path

import numpy as np
import pytest

from skydive_perception.detector import Detector

MODEL = Path(__file__).resolve().parents[1] / "models" / "yolo26n.onnx"
pytestmark = pytest.mark.skipif(not MODEL.exists(), reason="run scripts/export_yolo26.py to fetch YOLO26")


def test_blank_frame_has_no_detections():
    assert Detector(MODEL).detect(np.full((800, 1280, 3), 255, np.uint8)) == []


def test_detections_are_controls_in_frame_coordinates():
    rng = np.random.default_rng(0)
    img = rng.integers(0, 255, (720, 1280, 3), dtype=np.uint8)
    for e in Detector(MODEL, conf=0.0).detect(img)[:20]:
        assert e.kind == "control"
        x0, y0, x1, y1 = e.box
        assert 0 <= x0 <= x1 <= 1280 and 0 <= y0 <= y1 <= 720
        assert isinstance(e.label, str) and e.label


def test_class_names_come_from_model_metadata():
    det = Detector(MODEL)
    assert len(det.names) == 80 and det.names[0] == "person"
