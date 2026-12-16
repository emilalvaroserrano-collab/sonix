"""ONNX Runtime execution provider selection: use a GPU or NPU when one is installed, else CPU.

`SKYDIVE_ORT_PROVIDERS` (comma-separated provider names) replaces the preference order, e.g.
`CPUExecutionProvider` to force CPU, or `OpenVINOExecutionProvider` to try a provider that is not
in the default list. Providers that the installed onnxruntime lacks are dropped either way.
"""
from __future__ import annotations

import os

CPU = "CPUExecutionProvider"
PREFERRED = ["CUDAExecutionProvider", "DmlExecutionProvider", "CoreMLExecutionProvider", CPU]
ENV = "SKYDIVE_ORT_PROVIDERS"


def providers(available: list[str] | None = None) -> list[str]:
    """Ordered providers to pass to `onnxruntime.InferenceSession`; CPU is always present and last."""
    if available is None:
        import onnxruntime

        available = onnxruntime.get_available_providers()
    override = [p.strip() for p in os.environ.get(ENV, "").split(",") if p.strip()]
    wanted = override or PREFERRED
    chosen = [p for p in dict.fromkeys(wanted) if p in available and p != CPU]
    return chosen + [CPU]
