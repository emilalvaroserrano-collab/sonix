"""Tile-based change detection between consecutive frames."""
from __future__ import annotations

from collections import deque

import numpy as np

from .scene import Box


def changed_regions(prev: np.ndarray | None, cur: np.ndarray, tile: int = 32, thresh: int = 12) -> list[Box]:
    """Return pixel boxes covering every tile whose max per-pixel change exceeds `thresh`.

    Changed tiles are grouped by 8-connectivity; each group becomes one bounding box.
    """
    h, w = cur.shape[:2]
    if prev is None or prev.shape != cur.shape:
        return [(0, 0, w, h)]
    delta = np.abs(cur.astype(np.int16) - prev.astype(np.int16))
    if delta.ndim == 3:
        delta = delta.max(axis=2)
    th, tw = -(-h // tile), -(-w // tile)
    padded = np.zeros((th * tile, tw * tile), dtype=delta.dtype)
    padded[:h, :w] = delta
    tiles = padded.reshape(th, tile, tw, tile).max(axis=(1, 3)) > thresh
    if not tiles.any():
        return []

    seen = np.zeros_like(tiles)
    boxes: list[Box] = []
    for ty, tx in zip(*np.nonzero(tiles)):
        if seen[ty, tx]:
            continue
        seen[ty, tx] = True
        queue = deque([(ty, tx)])
        y0, x0, y1, x1 = ty, tx, ty, tx
        while queue:
            cy, cx = queue.popleft()
            y0, x0, y1, x1 = min(y0, cy), min(x0, cx), max(y1, cy), max(x1, cx)
            for ny in range(cy - 1, cy + 2):
                for nx in range(cx - 1, cx + 2):
                    if 0 <= ny < th and 0 <= nx < tw and tiles[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        queue.append((ny, nx))
        boxes.append((int(x0 * tile), int(y0 * tile), int(min(w, (x1 + 1) * tile)), int(min(h, (y1 + 1) * tile))))
    return sorted(boxes, key=lambda b: (b[1], b[0]))
