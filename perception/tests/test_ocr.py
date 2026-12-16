from skydive_perception.ocr import Ocr


def inside(center, bbox, slack=4):
    x, y = center
    return bbox[0] - slack <= x <= bbox[2] + slack and bbox[1] - slack <= y <= bbox[3] + slack


def test_reads_words_with_positions(renderer):
    img, boxes = renderer([("Save", (100, 100)), ("Cancel", (400, 100))])
    found = {e.label: e for e in Ocr().read(img)}
    assert "Save" in found and "Cancel" in found
    assert inside(found["Save"].center, boxes["Save"])
    assert inside(found["Cancel"].center, boxes["Cancel"])
    assert all(e.kind == "text" and 0 < e.conf <= 1 for e in found.values())


def test_reads_inside_a_region_with_absolute_coordinates(renderer):
    img, boxes = renderer([("Save", (100, 100)), ("Cancel", (400, 100))])
    found = Ocr().read(img, region=(350, 60, 700, 180))
    assert [e.label for e in found] == ["Cancel"]
    assert inside(found[0].center, boxes["Cancel"])


def test_blank_image_reads_nothing(renderer):
    img, _ = renderer([])
    assert Ocr().read(img) == []


def test_wide_short_strip_is_split_into_words(renderer):
    # RapidOCR's defaults skip text detection for strips wider than 8:1 and read them as one line.
    img, boxes = renderer([("Save", (20, 6)), ("Cancel", (700, 6))], size=(900, 44))
    found = {e.label: e for e in Ocr().read(img)}
    assert set(found) == {"Save", "Cancel"}
    assert inside(found["Cancel"].center, boxes["Cancel"])


def test_lines_carry_word_boxes(renderer):
    from PIL import ImageDraw, ImageFont, Image

    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 28)
    probe = ImageDraw.Draw(Image.new("RGB", (1, 1)))
    x0 = 100 + probe.textlength("Open ", font=font)
    x1 = 100 + probe.textlength("Open Save", font=font)
    img, _ = renderer([("Open Save Cancel", (100, 100))])
    [line] = Ocr().read(img)
    words = {w["text"]: w for w in line.words}
    assert list(words) == ["Open", "Save", "Cancel"]
    cx = (words["Save"]["box"][0] + words["Save"]["box"][2]) / 2
    assert x0 <= cx <= x1, (x0, cx, x1)
