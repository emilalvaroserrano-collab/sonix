#!/usr/bin/env python3
"""Fine-tune YOLO26 to detect UI controls (buttons, inputs, icons, checkboxes, ...).

Stock YOLO26 weights are trained on COCO (people, cars, laptops) and do not know UI controls.
Fine-tune on a screenshot dataset in Ultralytics YOLO format, e.g. a dataset YAML such as:

    path: /data/ui-controls
    train: images/train
    val: images/val
    names: {0: button, 1: text_input, 2: icon, 3: checkbox, 4: link, 5: menu_item, 6: tab}

Public sources of labelled UI screenshots include Rico, WebUI and VINS; convert their boxes to
YOLO txt labels first. Requires the `export` extra (Ultralytics, AGPL-3.0) and ideally a GPU.

    python scripts/train_ui.py --data ui.yaml --epochs 100
    python scripts/export_yolo26.py --weights runs/detect/ui/weights/best.pt --out models/yolo26n.onnx
"""
import argparse


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data", required=True, help="dataset YAML in Ultralytics format")
    parser.add_argument("--base", default="yolo26n.pt", help="starting checkpoint")
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--imgsz", type=int, default=1280, help="UI text is small; train at screen-like sizes")
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--device", default=None, help="e.g. 0 for the first GPU, cpu otherwise")
    parser.add_argument("--name", default="ui")
    args = parser.parse_args()

    from ultralytics import YOLO

    YOLO(args.base).train(
        data=args.data, epochs=args.epochs, imgsz=args.imgsz, batch=args.batch,
        device=args.device, name=args.name,
        # Screens are never mirrored or rotated; keep augmentation photometric and mild.
        fliplr=0.0, flipud=0.0, degrees=0.0, mosaic=0.5, hsv_h=0.0,
    )


if __name__ == "__main__":
    main()
