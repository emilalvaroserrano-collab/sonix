#!/usr/bin/env python3
"""Download YOLO26 weights and export them to ONNX with the NMS-free end-to-end head.

Needs the optional `export` extra (Ultralytics, AGPL-3.0; pulls in PyTorch):
    pip install -e '.[export]'
    python scripts/export_yolo26.py                       # stock COCO weights -> models/yolo26n.onnx
    python scripts/export_yolo26.py --weights runs/ui/weights/best.pt --out models/yolo26-ui.onnx

The runtime service only needs onnxruntime; Ultralytics is never imported at runtime.
Weights are not committed to this repository (see the README's licence note).
"""
import argparse
import shutil
from pathlib import Path

MODELS = Path(__file__).resolve().parents[1] / "models"


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--weights", default="yolo26n.pt", help="checkpoint name or path (downloaded if a stock name)")
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--out", type=Path, default=MODELS / "yolo26n.onnx")
    args = parser.parse_args()

    from ultralytics import YOLO

    exported = Path(YOLO(args.weights).export(format="onnx", imgsz=args.imgsz, nms=False, simplify=True))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(exported), args.out)

    import onnxruntime as ort

    session = ort.InferenceSession(str(args.out), providers=["CPUExecutionProvider"])
    shape = session.get_outputs()[0].shape
    if len(shape) != 3 or shape[-1] != 6:
        raise SystemExit(f"unexpected output shape {shape}: expected the NMS-free (1, N, 6) head")
    print(f"exported {args.out} with output {shape}")


if __name__ == "__main__":
    main()
