import json
import threading
import urllib.error
import urllib.request

import pytest

from conftest import to_png
from skydive_perception.analyzer import Analyzer
from skydive_perception.server import make_server


@pytest.fixture
def server():
    srv = make_server(port=0, analyzer=Analyzer())
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def url(srv, path):
    return f"http://127.0.0.1:{srv.server_address[1]}{path}"


def post(srv, body, headers=None):
    req = urllib.request.Request(url(srv, "/analyze"), data=body, method="POST", headers=headers or {})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, None


def test_health(server):
    with urllib.request.urlopen(url(server, "/health")) as res:
        body = json.loads(res.read())
    assert body["ok"] is True and body["ocr"] is True and "detector" in body


def test_analyze_round_trip(server, renderer):
    img, _ = renderer([("Save", (100, 100))])
    status, body = post(server, to_png(img), {"X-Frame-Key": "t"})
    assert status == 200
    assert body["width"] == 800 and body["height"] == 300
    assert isinstance(body["ms"], (int, float))
    [el] = body["elements"]
    assert el["id"] == 1 and el["kind"] == "text" and el["label"] == "Save"
    assert len(el["box"]) == 4 and len(el["center"]) == 2 and 0 < el["conf"] <= 1


def test_rejects_non_png(server):
    assert post(server, b"GIF89a not a png")[0] == 400


def test_rejects_oversized_bodies(server):
    req = urllib.request.Request(url(server, "/analyze"), data=b"\x89PNG", method="POST",
                                 headers={"Content-Length": str(21 * 1024 * 1024)})
    with pytest.raises(urllib.error.HTTPError) as exc:
        urllib.request.urlopen(req)
    assert exc.value.code == 413


def test_rejects_foreign_host(server):
    req = urllib.request.Request(url(server, "/health"), headers={"Host": "evil.example"})
    with pytest.raises(urllib.error.HTTPError) as exc:
        urllib.request.urlopen(req)
    assert exc.value.code == 403


def test_binds_loopback_only(server):
    assert server.server_address[0] == "127.0.0.1"
