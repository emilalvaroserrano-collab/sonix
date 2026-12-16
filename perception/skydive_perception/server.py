"""HTTP front end for the perception analyzer. Loopback only.

POST /analyze  body: PNG bytes, header X-Frame-Key (optional) -> scene JSON
GET  /health   -> {"ok": true, "ocr": true, "detector": bool}
"""
from __future__ import annotations

import argparse
import io
import json
import logging
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from PIL import Image

from .analyzer import Analyzer

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
MAX_BODY = 20 * 1024 * 1024
DEFAULT_PORT = 8788
DEFAULT_MODEL = Path(__file__).resolve().parents[1] / "models" / "yolo26n.onnx"
log = logging.getLogger("skydive.perception")


def make_server(port: int = DEFAULT_PORT, analyzer: Analyzer | None = None) -> ThreadingHTTPServer:
    analyzer = analyzer or Analyzer()
    lock = threading.Lock()  # ONNX sessions are shared; analyze one frame at a time

    class Handler(BaseHTTPRequestHandler):
        server_version = "SkydivePerception/0.1"

        def log_message(self, fmt, *args):
            log.debug(fmt, *args)

        def _json(self, status: int, body: dict):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _host_ok(self) -> bool:
            port = self.server.server_address[1]
            return self.headers.get("Host") in {f"127.0.0.1:{port}", f"localhost:{port}"}

        def do_GET(self):
            if not self._host_ok():
                return self._json(403, {"error": "host not allowed"})
            if self.path == "/health":
                return self._json(200, {"ok": True, "ocr": True, "detector": analyzer.detector is not None})
            return self._json(404, {"error": "not found"})

        def do_POST(self):
            if not self._host_ok():
                return self._json(403, {"error": "host not allowed"})
            if self.path != "/analyze":
                return self._json(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return self._json(400, {"error": "bad Content-Length"})
            if length > MAX_BODY:
                self.close_connection = True
                return self._json(413, {"error": "image too large"})
            body = self.rfile.read(length)
            if not body.startswith(PNG_MAGIC):
                return self._json(400, {"error": "body must be a PNG image"})
            try:
                img = np.asarray(Image.open(io.BytesIO(body)).convert("RGB"))
            except Exception:
                return self._json(400, {"error": "cannot decode PNG"})
            key = self.headers.get("X-Frame-Key", "default")[:64]
            with lock:
                scene = analyzer.analyze(img, key=key)
            return self._json(200, scene.to_dict())

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Sonix Skydive perception service")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL, help="YOLO26 ONNX model (optional)")
    parser.add_argument("--conf", type=float, default=0.35)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")

    detector = None
    if args.model.exists():
        from .detector import Detector

        detector = Detector(args.model, conf=args.conf)
        log.info("YOLO26 detector loaded from %s", args.model)
    else:
        log.warning("no detector model at %s; running OCR only (see scripts/export_yolo26.py)", args.model)

    server = make_server(args.port, Analyzer(detector=detector))
    log.info("perception listening on http://127.0.0.1:%d", server.server_address[1])
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
