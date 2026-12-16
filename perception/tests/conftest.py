import io

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def _font(size):
    try:
        return ImageFont.truetype(FONT_PATH, size)
    except OSError:
        return ImageFont.load_default(size=size)


def render(texts, size=(800, 300), font_size=28):
    """Render [(text, (x, y))] black on white; return (rgb ndarray, {text: bbox})."""
    img = Image.new("RGB", size, "white")
    draw = ImageDraw.Draw(img)
    font = _font(font_size)
    boxes = {}
    for text, (x, y) in texts:
        draw.text((x, y), text, fill="black", font=font)
        boxes[text] = draw.textbbox((x, y), text, font=font)
    return np.asarray(img), boxes


def to_png(arr):
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def renderer():
    return render


# Measurements tests want shown but not asserted (e.g. INT8 speedup); printed after the run.
REPORT: list[str] = []


def pytest_terminal_summary(terminalreporter):
    if REPORT:
        terminalreporter.section("perception measurements")
        for line in REPORT:
            terminalreporter.write_line(line)
