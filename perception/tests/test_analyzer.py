from skydive_perception.analyzer import Analyzer


def labels(scene):
    return [e.label for e in scene.elements]


def test_first_frame_reads_everything_in_reading_order(renderer):
    img, _ = renderer([("Cancel", (400, 100)), ("Save", (100, 100)), ("Title", (100, 20))])
    scene = Analyzer().analyze(img, key="k")
    assert labels(scene) == ["Title", "Save", "Cancel"]
    assert [e.id for e in scene.elements] == [1, 2, 3]
    assert scene.changed == [(0, 0, 800, 300)]


def test_incremental_frame_rereads_only_changed_regions(renderer):
    analyzer = Analyzer()
    first, _ = renderer([("Save", (100, 100)), ("Cancel", (400, 100))])
    analyzer.analyze(first, key="k")

    calls = []
    real_read = analyzer.ocr.read
    analyzer.ocr.read = lambda img, region=None: calls.append(region) or real_read(img, region)

    second, _ = renderer([("Save", (100, 100)), ("Close", (400, 100))])
    scene = analyzer.analyze(second, key="k")
    assert "Save" in labels(scene)
    assert "Close" in labels(scene)
    assert "Cancel" not in labels(scene)
    assert scene.changed and all(r != (0, 0, 800, 300) for r in scene.changed)
    assert calls and all(r is not None and r[0] > 200 for r in calls)


def test_unchanged_frame_skips_ocr(renderer):
    analyzer = Analyzer()
    img, _ = renderer([("Save", (100, 100))])
    analyzer.analyze(img, key="k")
    analyzer.ocr.read = lambda *a, **k: (_ for _ in ()).throw(AssertionError("OCR should not run"))
    scene = analyzer.analyze(img, key="k")
    assert labels(scene) == ["Save"] and scene.changed == []


def test_keys_are_independent(renderer):
    analyzer = Analyzer()
    a, _ = renderer([("Alpha", (100, 100))])
    b, _ = renderer([("Beta", (100, 100))])
    analyzer.analyze(a, key="a")
    assert labels(analyzer.analyze(b, key="b")) == ["Beta"]
