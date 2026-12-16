import contextlib
import importlib.util
import io
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from conftest import REPORT
from skydive_perception.scene import Element

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / "models" / "yolo26n.onnx"
needs_model = pytest.mark.skipif(not MODEL.exists(), reason="run scripts/export_yolo26.py to fetch YOLO26")
pytest.importorskip("onnx", reason="quantization needs the onnx package (dev extra)")


def _load_script():
    spec = importlib.util.spec_from_file_location("quantize_int8", ROOT / "scripts" / "quantize_int8.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


q = _load_script()


def el(box, label="clock", conf=0.9):
    return Element(kind="control", label=label, box=box, conf=conf)


# --- calibration data -------------------------------------------------------------------------

def test_synthetic_screens_are_deterministic_and_varied():
    a = q.synthetic_screens(3, seed=0)
    b = q.synthetic_screens(3, seed=0)
    assert len(a) == 3 and all(img.shape == (800, 1280, 3) and img.dtype == np.uint8 for img in a)
    assert all(np.array_equal(x, y) for x, y in zip(a, b))
    assert not np.array_equal(a[0], a[1])


def test_calibration_reader_letterboxes_every_image_in_a_directory(tmp_path):
    Image.new("RGB", (1280, 800), "white").save(tmp_path / "a.png")
    Image.new("RGB", (300, 900), "black").save(tmp_path / "b.jpg")
    (tmp_path / "notes.txt").write_text("not an image")
    images = q.load_screens(tmp_path)
    assert [img.shape for img in images] == [(800, 1280, 3), (900, 300, 3)]
    reader = q.CalibrationReader(images, input_name="images")
    feeds = [reader.get_next() for _ in range(3)]
    assert feeds[2] is None
    for feed in feeds[:2]:
        assert list(feed) == ["images"]
        assert feed["images"].shape == (1, 3, 640, 640) and feed["images"].dtype == np.float32
    # Letterbox padding (114 grey) around the tall image, as the detector does at runtime.
    assert feeds[1]["images"][0, :, 320, 0] == pytest.approx(114 / 255)


def test_calibration_directory_without_images_is_an_error(tmp_path):
    with pytest.raises(SystemExit, match="no images"):
        q.load_screens(tmp_path)


# --- parity -----------------------------------------------------------------------------------

def test_identical_detections_are_in_tolerance():
    ref = [el((0, 0, 100, 100)), el((200, 200, 300, 300), "tv", 0.5)]
    report = q.compare(ref, list(ref))
    assert report["mean_iou"] == pytest.approx(1.0) and report["class_agreement"] == 1.0
    assert q.within_tolerance(report)


def test_one_missing_low_score_detection_is_tolerated():
    ref = [el((0, 0, 100, 100)), el((200, 200, 300, 300), "traffic light", 0.3)]
    report = q.compare(ref, [el((2, 0, 100, 102))])
    assert report["unmatched"] == 1 and q.within_tolerance(report)


def test_shifted_box_or_other_class_is_out_of_tolerance():
    ref = [el((0, 0, 100, 100))]
    shifted = q.compare(ref, [el((30, 0, 130, 100))])  # IoU 0.54: matched, but below 0.7
    assert 0.5 < shifted["pairs"][0][2] < 0.7 and not q.within_tolerance(shifted)
    relabelled = q.compare(ref, [el((0, 0, 100, 100), "tv")])
    assert relabelled["class_agreement"] == 0.0 and not q.within_tolerance(relabelled)


def test_count_off_by_two_is_out_of_tolerance():
    ref = [el((0, 0, 100, 100)), el((200, 0, 300, 100)), el((400, 0, 500, 100))]
    assert not q.within_tolerance(q.compare(ref, ref[:1]))


def test_compare_uses_the_top_k_reference_detections():
    ref = [el((i * 110, 0, i * 110 + 100, 100), conf=1 - i / 10) for i in range(8)]
    report = q.compare(ref, list(ref), k=5)
    assert len(report["pairs"]) == 5 and report["reference"] == 8


# --- the model ---------------------------------------------------------------------------------

@needs_model
def test_postprocess_nodes_are_everything_after_the_last_convolutions():
    import onnx

    graph = onnx.load(MODEL).graph
    kinds = {n.name: n.op_type for n in graph.node}
    post = q.postprocess_nodes(onnx.load(MODEL))
    assert {kinds[n] for n in post} >= {"TopK", "GatherElements", "Concat", "Sigmoid"}
    assert "Conv" not in {kinds[n] for n in post}
    assert all(n.startswith("/model.23/") for n in post)  # all in the detection head


@needs_model
def test_prediction_convolutions_are_kept_in_float_too():
    import onnx

    model = onnx.load(MODEL)
    kinds = {n.name: n.op_type for n in model.graph.node}
    post = set(q.postprocess_nodes(model))
    keep = q.float_nodes(model)
    convs = [n for n in keep if kinds[n] == "Conv"]
    assert set(keep) == post | set(convs)
    # One box and one class prediction per stride (8, 16, 32).
    assert len(convs) == 6 and all("one2one_cv2" in n or "one2one_cv3" in n for n in convs)


@pytest.fixture(scope="module")
def int8(tmp_path_factory):
    if not MODEL.exists():
        pytest.skip("run scripts/export_yolo26.py to fetch YOLO26")
    out = tmp_path_factory.mktemp("int8") / "yolo26n-int8.onnx"
    stdout = io.StringIO()
    with contextlib.redirect_stdout(stdout):
        q.main(["--model", str(MODEL), "--out", str(out)])
    REPORT.append("quantize_int8.py output:\n" + stdout.getvalue().rstrip())
    return out, stdout.getvalue()


def test_int8_model_keeps_the_fp32_interface(int8):
    from skydive_perception.detector import Detector

    path, _ = int8
    fp32, quantized = Detector(MODEL), Detector(path)
    assert quantized.names == fp32.names and len(quantized.names) == 80
    for a, b in ((fp32.session.get_inputs(), quantized.session.get_inputs()),
                 (fp32.session.get_outputs(), quantized.session.get_outputs())):
        assert [(x.name, x.shape, x.type) for x in a] == [(x.name, x.shape, x.type) for x in b]


def test_int8_postprocessing_stays_in_float(int8):
    import onnx

    path, _ = int8
    graph = onnx.load(path).graph
    producer = {o: n for n in graph.node for o in n.output}
    assert any(n.op_type == "QuantizeLinear" for n in graph.node)
    final = producer[graph.output[0].name]
    assert final.op_type == "Concat"
    assert all(producer[i].op_type != "DequantizeLinear" for i in final.input if i in producer)
    # The prediction convolutions keep float weights (no DequantizeLinear in front of them).
    weights = {i.name for i in graph.initializer if i.data_type == onnx.TensorProto.FLOAT}
    heads = [n for n in graph.node if n.op_type == "Conv" and ("one2one_cv2" in n.name or "one2one_cv3" in n.name)
             and n.name.endswith(".2/Conv")]
    assert len(heads) == 6 and all(n.input[1] in weights for n in heads)


def test_int8_detections_match_fp32_on_a_synthetic_screen(int8):
    from skydive_perception.detector import Detector

    path, _ = int8
    [screen] = q.synthetic_screens(1, seed=1234)  # not one of the calibration screens
    fp32, quantized = Detector(MODEL, conf=0.25), Detector(path, conf=0.25)
    ref, got = fp32.detect(screen), quantized.detect(screen)
    assert ref, "the synthetic screen should give the FP32 model something to detect"
    report = q.compare(ref, got)
    ms32, ms8 = q.latency(fp32, screen), q.latency(quantized, screen)
    REPORT.append(f"INT8 parity on a held-out synthetic screen: {q.format_report(report)}; "
                  f"latency FP32 {ms32:.1f} ms, INT8 {ms8:.1f} ms, speedup {ms32 / ms8:.2f}x (not asserted)")
    assert q.within_tolerance(report), q.format_report(report)


def test_cli_prints_latency_and_parity(int8):
    _, out = int8
    assert "latency" in out and "FP32" in out and "INT8" in out and "speedup" in out
    assert "parity" in out and "IoU" in out and "class agreement" in out


@needs_model
def test_dynamic_mode_writes_a_loadable_model(tmp_path):
    from skydive_perception.detector import Detector

    out = tmp_path / "dyn.onnx"
    with contextlib.redirect_stdout(io.StringIO()) as stdout:
        q.main(["--model", str(MODEL), "--out", str(out), "--mode", "dynamic"])
    assert "dynamic" in stdout.getvalue()
    assert len(Detector(out).names) == 80
