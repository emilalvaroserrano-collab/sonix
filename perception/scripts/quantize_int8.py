#!/usr/bin/env python3
"""Quantize the YOLO26 detector to INT8 and check its latency and parity against FP32.

Static QDQ quantization (onnxruntime.quantization.quantize_static): per-channel INT8 weights,
UINT8 activations, calibrated on letterboxed screenshots. The post-processing after the last
convolutions (box decoding, TopK, gathers, the final concat of boxes, scores and classes) stays
in float, because one 8-bit scale cannot hold 640-pixel coordinates and 0-1 scores at once. So do
the six prediction convolutions that feed it, which keeps the scores continuous.

Needs the `onnx` package (in the dev and export extras):
    python scripts/quantize_int8.py                                  # models/yolo26n.onnx -> models/yolo26n-int8.onnx
    python scripts/quantize_int8.py --calib ~/screenshots            # calibrate on real screens
    python scripts/quantize_int8.py --mode dynamic --out /tmp/d.onnx # for comparison; usually slower on CPU

The INT8 model has the FP32 model's input, output and class names, so the service loads it as is:
    python -m skydive_perception.server --model models/yolo26n-int8.onnx
"""
from __future__ import annotations

import argparse
import math
import statistics
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from onnxruntime.quantization import CalibrationDataReader
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from skydive_perception.detector import Detector, preprocess  # noqa: E402

MODELS = ROOT / "models"
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".bmp", ".webp"}
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
WORDS = ["File", "Edit", "View", "Save", "Cancel", "Open", "Settings", "Search", "OK", "Help",
         "Downloads", "Profile", "Submit", "Next", "Back", "Close", "Share", "Print"]
MATCH_IOU = 0.5  # a candidate box this close to a reference box is the same object


# --- calibration data -------------------------------------------------------------------------

def _font(size: int):
    try:
        return ImageFont.truetype(FONT, size)
    except OSError:
        return ImageFont.load_default(size=size)


def _color(rng, lo=0, hi=256):
    return tuple(int(v) for v in rng.integers(lo, hi, 3))


def _clock(draw, cx, cy, r, t):
    """An analog clock widget: the one desktop element stock COCO weights detect confidently."""
    draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill="white", outline="black", width=max(2, r // 12))
    for i in range(12):
        a = i * math.pi / 6
        draw.line((cx + 0.8 * r * math.cos(a), cy + 0.8 * r * math.sin(a),
                   cx + 0.95 * r * math.cos(a), cy + 0.95 * r * math.sin(a)), fill="black", width=max(2, r // 20))
    draw.line((cx, cy, cx + 0.5 * r * math.cos(t * 6), cy + 0.5 * r * math.sin(t * 6)), fill="black", width=max(3, r // 10))
    draw.line((cx, cy, cx + 0.8 * r * math.cos(t * 20), cy + 0.8 * r * math.sin(t * 20)), fill="black", width=max(2, r // 16))


def _screen(rng, size=(1280, 800)) -> np.ndarray:
    w, h = size
    img = Image.new("RGB", size, _color(rng))
    draw = ImageDraw.Draw(img)
    font = _font(int(rng.integers(12, 22)))
    draw.rectangle((0, 0, w, 32), fill=(40, 40, 48))  # menu bar
    for i, word in enumerate(rng.choice(WORDS, 6)):
        draw.text((10 + i * 90, 8), str(word), fill="white", font=font)
    for _ in range(int(rng.integers(2, 4))):  # windows with a title bar, text, buttons and a picture
        x0, y0 = int(rng.integers(0, w - 400)), int(rng.integers(40, h - 300))
        x1, y1 = x0 + int(rng.integers(300, 700)), y0 + int(rng.integers(200, 450))
        draw.rectangle((x0, y0, x1, y1), fill=(245, 245, 245), outline=(120, 120, 120))
        draw.rectangle((x0, y0, x1, y0 + 26), fill=_color(rng, 40, 200))
        for j in range(int(rng.integers(2, 8))):
            draw.text((x0 + 16, y0 + 40 + j * 24), " ".join(rng.choice(WORDS, 5)), fill=(20, 20, 20), font=font)
        for i in range(int(rng.integers(2, 6))):
            bx, by = x0 + 16 + i * 96, y1 - 44
            draw.rounded_rectangle((bx, by, bx + 84, by + 30), 6, fill=_color(rng))
            draw.text((bx + 10, by + 6), str(rng.choice(WORDS)), fill="black", font=font)
        if rng.random() < 0.7:
            px, py = x0 + int((x1 - x0) * 0.55), y0 + 40
            pw, ph = int((x1 - x0) * 0.4), int((y1 - y0) * 0.5)
            c = rng.integers(0, 256, (2, 3))
            t = (np.arange(pw) / max(1, pw - 1))[None, :, None]
            img.paste(Image.fromarray(np.repeat(c[0] * (1 - t) + c[1] * t, ph, axis=0).astype(np.uint8)), (px, py))
            for _ in range(4):
                cx, cy, r = px + int(rng.integers(0, pw)), py + int(rng.integers(0, ph)), int(rng.integers(8, 40))
                draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=_color(rng))
    for _ in range(int(rng.integers(1, 4))):
        _clock(draw, int(rng.integers(120, w - 120)), int(rng.integers(150, h - 120)),
               int(rng.integers(40, 120)), float(rng.random() * 6))
    return np.asarray(img)


def synthetic_screens(n: int, seed: int = 0) -> list[np.ndarray]:
    """`n` desktop-like RGB screenshots (menu bar, windows, buttons, text, pictures, clocks)."""
    rng = np.random.default_rng(seed)
    return [_screen(rng) for _ in range(n)]


def load_screens(directory: Path) -> list[np.ndarray]:
    paths = sorted(p for p in Path(directory).iterdir() if p.suffix.lower() in IMAGE_SUFFIXES)
    if not paths:
        raise SystemExit(f"no images ({', '.join(sorted(IMAGE_SUFFIXES))}) in {directory}")
    return [np.asarray(Image.open(p).convert("RGB")) for p in paths]


class CalibrationReader(CalibrationDataReader):
    """Feeds screenshots letterboxed exactly as `Detector` does at runtime."""

    def __init__(self, images: list[np.ndarray], input_name: str, imgsz: int = 640):
        self._feeds = iter([{input_name: preprocess(img, imgsz)[0]} for img in images])

    def get_next(self):
        return next(self._feeds, None)


# --- quantization -----------------------------------------------------------------------------

def postprocess_nodes(model) -> list[str]:
    """Nodes between the last convolutions and the graph outputs (decode, TopK, gathers, concat)."""
    producer = {out: node for node in model.graph.node for out in node.output}
    found: dict[str, None] = {}
    stack = [o.name for o in model.graph.output]
    while stack:
        node = producer.get(stack.pop())
        if node is None or node.op_type == "Conv" or node.name in found:
            continue
        found[node.name] = None
        stack.extend(node.input)
    return list(found)


def float_nodes(model) -> list[str]:
    """Post-processing plus the prediction convolutions feeding it (box and class per stride).

    Quantizing those convolutions' outputs leaves only a handful of distinct scores (for example
    0.67, 0.81, 0.90), so detections near the confidence threshold flip; in float they stay smooth.
    """
    post = postprocess_nodes(model)
    names = set(post)
    producer = {out: node for node in model.graph.node for out in node.output}
    convs = {producer[i].name: None for node in model.graph.node if node.name in names
             for i in node.input if i in producer and producer[i].op_type == "Conv"}
    return post + list(convs)


def quantize(model: Path, out: Path, images: list[np.ndarray], mode: str = "static") -> list[str]:
    """Write the INT8 model to `out`; returns the names of the nodes kept in float."""
    import onnx
    from onnxruntime.quantization import CalibrationMethod, QuantFormat, QuantType, quantize_dynamic, quantize_static
    from onnxruntime.quantization.shape_inference import quant_pre_process

    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        prepared = Path(tmp) / "prepared.onnx"
        # Shape inference and graph folding first, as ONNX Runtime recommends before quantizing.
        quant_pre_process(str(model), str(prepared), skip_symbolic_shape=True)
        graph = onnx.load(prepared)
        keep_float = float_nodes(graph)
        if mode == "dynamic":
            quantize_dynamic(str(prepared), str(out), per_channel=True, weight_type=QuantType.QUInt8,
                             nodes_to_exclude=keep_float)
        else:
            quantize_static(
                str(prepared), str(out), CalibrationReader(images, graph.graph.input[0].name),
                quant_format=QuantFormat.QDQ, per_channel=True,
                activation_type=QuantType.QUInt8, weight_type=QuantType.QInt8,
                calibrate_method=CalibrationMethod.MinMax, nodes_to_exclude=keep_float,
            )
    return keep_float


# --- latency and parity -----------------------------------------------------------------------

def latency(detector: Detector, img: np.ndarray, runs: int = 20, warmup: int = 2) -> float:
    """Median model run time in milliseconds (inference only, preprocessing excluded)."""
    feed = {detector.input_name: preprocess(img, detector.imgsz)[0]}
    for _ in range(warmup):
        detector.session.run(None, feed)
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        detector.session.run(None, feed)
        times.append((time.perf_counter() - start) * 1000)
    return statistics.median(times)


def iou(a, b) -> float:
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix * iy
    return ix * iy / union if union > 0 else 0.0


def compare(reference, candidate, k: int = 5) -> dict:
    """Match the top-`k` reference detections one-to-one to the candidate's by IoU."""
    top = sorted(reference, key=lambda e: -e.conf)[:k]
    free = list(candidate)
    pairs = []
    for ref in top:
        best = max(free, key=lambda c: iou(ref.box, c.box), default=None)
        score = iou(ref.box, best.box) if best is not None else 0.0
        if best is not None and score >= MATCH_IOU:
            free.remove(best)
            pairs.append((ref, best, score))
        else:
            pairs.append((ref, None, score))
    matched = [(r, c, s) for r, c, s in pairs if c is not None]
    return {
        "reference": len(reference), "candidate": len(candidate), "pairs": pairs,
        "unmatched": len(pairs) - len(matched),
        "mean_iou": statistics.fmean(s for _, _, s in matched) if matched else 0.0,
        "class_agreement": sum(r.label == c.label for r, c, _ in matched) / len(pairs) if pairs else 1.0,
    }


def within_tolerance(report: dict, min_iou: float = 0.7, slack: int = 1) -> bool:
    """Same count +-`slack`, at most `slack` reference boxes unmatched, matched boxes IoU >= `min_iou`, same class."""
    matched = [(r, c, s) for r, c, s in report["pairs"] if c is not None]
    return (abs(report["reference"] - report["candidate"]) <= slack and report["unmatched"] <= slack
            and all(s >= min_iou and r.label == c.label for r, c, s in matched))


def format_report(report: dict) -> str:
    rows = ", ".join(f"{r.label} {r.conf:.2f}->{c.conf:.2f} IoU {s:.2f}" if c is not None else f"{r.label} {r.conf:.2f} unmatched"
                     for r, c, s in report["pairs"])
    return (f"FP32 {report['reference']} vs INT8 {report['candidate']} detections; top-{len(report['pairs'])}: "
            f"[{rows}]; mean IoU {report['mean_iou']:.3f}, class agreement {report['class_agreement']:.0%}")


# --- command line -----------------------------------------------------------------------------

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", type=Path, default=MODELS / "yolo26n.onnx", help="FP32 ONNX model")
    parser.add_argument("--out", type=Path, default=MODELS / "yolo26n-int8.onnx")
    parser.add_argument("--calib", type=Path, help="directory of screenshots (default: synthetic screens)")
    parser.add_argument("--samples", type=int, default=24, help="synthetic calibration screens when --calib is absent")
    parser.add_argument("--mode", choices=["static", "dynamic"], default="static")
    parser.add_argument("--conf", type=float, default=0.25, help="score threshold for the parity check")
    args = parser.parse_args(argv)

    if args.calib:
        images, source = load_screens(args.calib), f"{args.calib}"
        checks = images[:8]
    else:
        images, source = synthetic_screens(args.samples, seed=0), "synthetic screens"
        checks = synthetic_screens(8, seed=1)  # held out from calibration
    keep_float = quantize(args.model, args.out, images, args.mode)
    calib_note = "no calibration" if args.mode == "dynamic" else f"calibrated on {len(images)} {source}"
    print(f"wrote {args.out} ({args.mode}, {calib_note}; {len(keep_float)} nodes kept in float: post-processing and prediction convolutions)")
    print(f"size: FP32 {args.model.stat().st_size / 1e6:.1f} MB, INT8 {args.out.stat().st_size / 1e6:.1f} MB")

    fp32, int8 = Detector(args.model, conf=args.conf), Detector(args.out, conf=args.conf)
    ms32, ms8 = latency(fp32, checks[0]), latency(int8, checks[0])
    provider = fp32.session.get_providers()[0]
    print(f"latency (median of 20 runs, {provider}): FP32 {ms32:.1f} ms, INT8 {ms8:.1f} ms, speedup {ms32 / ms8:.2f}x")

    reports = [compare(fp32.detect(img), int8.detect(img)) for img in checks]
    print(f"parity on {len(checks)} screens (conf >= {args.conf}; tolerance: count +-1, matched IoU >= 0.7, same class):")
    for i, report in enumerate(reports):
        print(f"  screen {i}: {'ok ' if within_tolerance(report) else 'OFF'} {format_report(report)}")
    matched = [s for r in reports for _, c, s in r["pairs"] if c is not None]
    pairs = [p for r in reports for p in r["pairs"]]
    agree = sum(c is not None and r.label == c.label for r, c, _ in pairs)
    print(f"parity: {sum(map(within_tolerance, reports))}/{len(reports)} screens within tolerance; "
          f"top-5 mean IoU {statistics.fmean(matched) if matched else 0:.3f}, "
          f"class agreement {agree}/{len(pairs)}")


if __name__ == "__main__":
    main()
