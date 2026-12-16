import pytest

from skydive_perception import accel

CPU = "CPUExecutionProvider"
CUDA = "CUDAExecutionProvider"
DML = "DmlExecutionProvider"
COREML = "CoreMLExecutionProvider"


@pytest.fixture(autouse=True)
def no_override(monkeypatch):
    monkeypatch.delenv("SKYDIVE_ORT_PROVIDERS", raising=False)


def test_cpu_only_machine_gets_cpu():
    assert accel.providers([CPU]) == [CPU]


def test_accelerators_come_first_in_preference_order():
    available = [CPU, COREML, "AzureExecutionProvider", DML, CUDA]
    assert accel.providers(available) == [CUDA, DML, COREML, CPU]


def test_unavailable_and_unknown_providers_are_dropped():
    assert accel.providers(["TensorrtExecutionProvider", DML, CPU]) == [DML, CPU]


def test_cpu_is_always_last_even_if_not_reported():
    assert accel.providers([CUDA]) == [CUDA, CPU]
    assert accel.providers([]) == [CPU]


def test_defaults_to_the_installed_onnxruntime(monkeypatch):
    import onnxruntime

    monkeypatch.setattr(onnxruntime, "get_available_providers", lambda: [CPU, CUDA])
    assert accel.providers() == [CUDA, CPU]


def test_env_override_sets_order_and_is_filtered(monkeypatch):
    monkeypatch.setenv("SKYDIVE_ORT_PROVIDERS", f" {DML} ,{CUDA},NopeExecutionProvider,{DML}")
    assert accel.providers([CPU, CUDA, DML]) == [DML, CUDA, CPU]


def test_env_override_can_force_cpu(monkeypatch):
    monkeypatch.setenv("SKYDIVE_ORT_PROVIDERS", CPU)
    assert accel.providers([CUDA, DML, CPU]) == [CPU]


def test_env_override_may_name_providers_outside_the_default_list(monkeypatch):
    monkeypatch.setenv("SKYDIVE_ORT_PROVIDERS", "OpenVINOExecutionProvider")
    assert accel.providers(["OpenVINOExecutionProvider", CPU]) == ["OpenVINOExecutionProvider", CPU]


def test_empty_env_override_is_ignored(monkeypatch):
    monkeypatch.setenv("SKYDIVE_ORT_PROVIDERS", " , ")
    assert accel.providers([CUDA, CPU]) == [CUDA, CPU]


def _spy(monkeypatch, result):
    calls = []
    monkeypatch.setattr(accel, "providers", lambda available=None: calls.append(available) or list(result))
    return calls


def test_detector_sessions_use_the_selected_providers(monkeypatch):
    from pathlib import Path

    from skydive_perception.detector import Detector

    model = Path(__file__).resolve().parents[1] / "models" / "yolo26n.onnx"
    if not model.exists():
        pytest.skip("run scripts/export_yolo26.py to fetch YOLO26")
    seen = {}
    import onnxruntime

    real = onnxruntime.InferenceSession

    def recording(path, *args, providers=None, **kwargs):
        seen["providers"] = providers
        return real(path, *args, providers=[CPU], **kwargs)

    monkeypatch.setattr(onnxruntime, "InferenceSession", recording)
    calls = _spy(monkeypatch, [CUDA, CPU])
    Detector(model)
    assert calls and seen["providers"] == [CUDA, CPU]


def test_ocr_sessions_move_to_an_accelerator(monkeypatch):
    import onnxruntime

    from skydive_perception.ocr import Ocr

    moved = []
    monkeypatch.setattr(onnxruntime.InferenceSession, "set_providers",
                        lambda self, providers=None, provider_options=None: moved.append(providers))
    _spy(monkeypatch, [DML, CPU])
    Ocr()
    # Text detection and recognition (the angle classifier is disabled).
    assert moved == [[DML, CPU], [DML, CPU]]


def test_ocr_stays_on_cpu_without_an_accelerator(monkeypatch):
    import onnxruntime

    from skydive_perception.ocr import Ocr

    moved = []
    monkeypatch.setattr(onnxruntime.InferenceSession, "set_providers",
                        lambda self, providers=None, provider_options=None: moved.append(providers))
    _spy(monkeypatch, [CPU])
    ocr = Ocr()
    assert moved == []
    assert len(ocr.sessions) == 2 and all(s.get_providers() == [CPU] for s in ocr.sessions)
