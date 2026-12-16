"""Scene model: detected elements in screenshot pixel coordinates."""
from __future__ import annotations

from dataclasses import dataclass, field

Box = tuple[int, int, int, int]  # x0, y0, x1, y1 (x1/y1 exclusive)


@dataclass
class Element:
    kind: str  # "text" | "control"
    label: str
    box: Box
    conf: float
    id: int = 0
    words: list[dict] = field(default_factory=list)  # [{"text", "box"}] for text lines

    @property
    def center(self) -> tuple[int, int]:
        x0, y0, x1, y1 = self.box
        return ((x0 + x1) // 2, (y0 + y1) // 2)

    def to_dict(self) -> dict:
        out = {"id": self.id, "kind": self.kind, "label": self.label, "box": list(self.box),
               "center": list(self.center), "conf": round(float(self.conf), 3)}
        if len(self.words) > 1:
            out["words"] = [{"text": w["text"], "box": list(w["box"])} for w in self.words]
        return out


@dataclass
class Scene:
    width: int
    height: int
    elements: list[Element] = field(default_factory=list)
    changed: list[Box] = field(default_factory=list)
    ms: float = 0.0

    def to_dict(self) -> dict:
        return {"width": self.width, "height": self.height, "ms": round(self.ms, 1),
                "changed": [list(r) for r in self.changed], "elements": [e.to_dict() for e in self.elements]}


def word_boxes(label: str, box: Box) -> list[dict]:
    """Estimate per-word boxes by distributing the line width over characters (spaces included)."""
    words = label.split()
    if len(words) < 2:
        return [{"text": label, "box": tuple(box)}]
    x0, y0, x1, y1 = box
    per_char = (x1 - x0) / max(1, len(" ".join(words)))
    out, cursor = [], 0
    for w in words:
        start = x0 + cursor * per_char
        out.append({"text": w, "box": (int(start), y0, int(round(start + len(w) * per_char)), y1)})
        cursor += len(w) + 1
    return out


def intersects(a: Box, b: Box) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def reading_order(elements: list[Element]) -> list[Element]:
    """Sort top-to-bottom, then left-to-right, grouping elements whose centers share a line; number them 1..N."""
    rows: list[list[Element]] = []
    for e in sorted(elements, key=lambda e: e.center[1]):
        if rows:
            row = rows[-1]
            row_cy = sum(x.center[1] for x in row) / len(row)
            tol = max(8, min((x.box[3] - x.box[1]) for x in row) / 2)
            if abs(e.center[1] - row_cy) <= tol:
                row.append(e)
                continue
        rows.append([e])
    ordered = [e for row in rows for e in sorted(row, key=lambda e: e.center[0])]
    for i, e in enumerate(ordered, start=1):
        e.id = i
    return ordered
