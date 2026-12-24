"""Runs the chartbeat command against the local mock API (scripts/mock-server.ts, needs Node 22+).

python3 -m unittest discover -s chartbeat-cli/tests -v   (or: npm run test:cli)
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
CLI = HERE.parent / "chartbeat.py"
REPO = HERE.parent.parent
OWNER = "owner-test-key-0123456789abcdef"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class MockApi:
    def __enter__(self):
        self.port = free_port()
        self.proc = subprocess.Popen(["node", "scripts/mock-server.ts", "--render"], cwd=str(REPO),
                                     env=dict(os.environ, PORT=str(self.port)), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.url = "http://127.0.0.1:%d/v1" % self.port
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                return self
            except OSError:
                time.sleep(0.1)
        self.proc.kill()
        raise RuntimeError("mock server did not start: %s" % self.proc.stdout.read().decode())

    def __exit__(self, *exc):
        self.proc.terminate()
        self.proc.wait(5)
        self.proc.stdout.close()

    def post(self, path, body):
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode(), method="POST", headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())

    def collect(self, start):
        """Polls once, as the screen would after approval, so the screen row gets its token."""
        return self.post("/pair/poll", {"userCode": start["userCode"], "deviceCode": start["deviceCode"]})


def run(args, url, key=OWNER, stdin=None, env=None):
    e = {k: v for k, v in os.environ.items() if not k.startswith("CHARTBEAT_")}
    e.update({"CHARTBEAT_URL": url, "CHARTBEAT_RETRY_SCALE": "0.01", "CHARTBEAT_CONFIG": "/nonexistent/config.ini"})
    if key:
        e["CHARTBEAT_KEY"] = key
    e.update(env or {})
    p = subprocess.run([sys.executable, str(CLI)] + args, input=stdin, capture_output=True, env=e, timeout=60)
    return p.returncode, p.stdout.decode(), p.stderr.decode()


class CliAgainstMock(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mock = MockApi().__enter__()
        cls.url = cls.mock.url
        cls.tmp = tempfile.TemporaryDirectory()

    @classmethod
    def tearDownClass(cls):
        cls.mock.__exit__(None, None, None)
        cls.tmp.cleanup()

    def file(self, name, text):
        p = Path(self.tmp.name) / name
        p.write_text(text)
        return str(p)

    def test_01_pair_then_list(self):
        start = self.mock.post("/pair/start", {"width": 1920, "height": 1080, "browser": "Chromium"})
        code, out, _ = run(["pair", "list"], self.url)
        self.assertEqual(code, 0)
        self.assertIn(start["userCode"], out)
        wrong = 10 if start["number"] != 10 else 11
        code, _, err = run(["pair", "approve", start["userCode"], str(wrong), "--name", "tv"], self.url)
        self.assertEqual(code, 8, err)
        code, out, err = run(["pair", "approve", start["userCode"], str(start["number"]), "--name", "tv", "--title", "Living room"], self.url)
        self.assertEqual(code, 0, err)
        self.assertIn("tv paired in room main (1920x1080, Chromium", out)
        self.assertIn("screenToken", self.mock.collect(start))
        code, out, _ = run(["screens", "--json"], self.url)
        self.assertEqual(json.loads(out)["screens"][0]["name"], "tv")

    def test_02_push_text_file_and_stdin(self):
        code, out, err = run(["push", "--text", "**Build green**", "--title", "CI", "--json"], self.url)
        self.assertEqual(code, 0, err)
        pushed = json.loads(out)
        self.assertEqual(pushed["priority"], "info")
        time.sleep(2.1)
        code, out, err = run(["alert", self.file("note.md", "# Disk 91%"), "--json"], self.url, key="agent-test-key-0123456789abcdef")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["priority"], "warning")
        time.sleep(2.1)
        code, _, err = run(["push", "-", "--code", "--priority", "immediate", "--seconds", "20", "--expires", "5m"], self.url, stdin=b"print('hi')\n")
        self.assertEqual(code, 0, err)
        code, out, err = run(["dismiss", pushed["id"], "--json"], self.url)
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["dismissed"], [pushed["id"]])
        code, _, err = run(["dismiss"], self.url)
        self.assertEqual(code, 0, err)

    def test_03_usage_and_content_errors(self):
        self.assertEqual(run(["push", "-"], self.url, stdin=b"x")[0], 2, "stdin needs --md, --html, --svg or --code")
        self.assertEqual(run(["push", self.file("x.gif", "GIF89a")], self.url)[0], 2)
        self.assertEqual(run(["push", "--text", "x" * 25000], self.url)[0], 5)
        self.assertEqual(run(["push", "--text", "x", "--room", "nowhere"], self.url)[0], 8)

    def test_04_dashboard_items(self):
        code, out, err = run(["item", "set", "weather", "--text", "# Sunny", "--title", "Weather", "--order", "2", "--stale-after", "1h", "--json"], self.url)
        self.assertEqual(code, 0, err)
        self.assertTrue(json.loads(out)["created"])
        code, out, err = run(["item", "set", "weather", "--disable", "--json"], self.url)
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["enabled"])
        self.assertEqual(run(["item", "set", "wether", "--text", "x", "--must-exist"], self.url)[0], 4)
        code, out, _ = run(["item", "list"], self.url)
        self.assertIn("weather", out)
        self.assertEqual(run(["item", "rm", "weather"], self.url)[0], 2, "rm asks first; without a terminal it needs --yes")
        self.assertEqual(run(["item", "rm", "weather", "--yes"], self.url)[0], 0)
        self.assertEqual(run(["item", "rm", "weather", "--yes"], self.url)[0], 4)

    def test_05_rooms_and_screens(self):
        self.assertEqual(run(["room", "set", "office", "--title", "Office", "--rotate", "20"], self.url)[0], 0)
        code, out, _ = run(["rooms"], self.url)
        self.assertIn("office", out)
        start = self.mock.post("/pair/start", {"width": 1280, "height": 720})
        self.assertEqual(run(["pair", "approve", start["userCode"], str(start["number"]), "--name", "desk", "--room", "office"], self.url)[0], 0)
        self.mock.collect(start)
        self.assertEqual(run(["screen", "set", "desk", "--title", "Desk", "--theme", "light"], self.url)[0], 0)
        self.assertEqual(run(["screen", "move", "desk", "main"], self.url)[0], 0)
        self.assertEqual(run(["screen", "identify", "desk"], self.url)[0], 0)
        self.assertEqual(run(["screen", "next", "--room", "main"], self.url)[0], 0)
        self.assertEqual(run(["screen", "unpair", "desk", "--yes"], self.url)[0], 0)
        self.assertEqual(run(["screen", "move", "desk", "main"], self.url)[0], 4)
        self.assertEqual(run(["room", "rm", "office", "--yes"], self.url)[0], 0)

    def test_06_render_writes_a_png(self):
        out_png = os.path.join(self.tmp.name, "preview.png")
        code, _, err = run(["render", self.file("r.md", "# Preview\n\n- one\n- two"), "-o", out_png, "--size", "1280x720"], self.url)
        self.assertEqual(code, 0, err)
        data = Path(out_png).read_bytes()
        self.assertEqual(data[1:4], b"PNG")
        self.assertEqual(int.from_bytes(data[16:20], "big"), 1280)

    def test_06b_svg_is_drawn_and_what_was_left_out_is_said(self):
        svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><path d="M0 0h9v9"/>%s</svg>'
        out_png = os.path.join(self.tmp.name, "drawing.png")
        code, _, err = run(["render", self.file("d.svg", svg % ""), "-o", out_png, "--size", "1280x720"], self.url)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(int.from_bytes(Path(out_png).read_bytes()[16:20], "big"), 1280)
        code, out, err = run(["render", "-", "--svg", "--json", "-o", out_png], self.url, stdin=(svg % '<image href="x.png"/><text>\u2300</text>').encode())
        self.assertEqual(code, 0, err)
        self.assertEqual(len(json.loads(out)["warnings"]), 2)
        self.assertIn("Note: Left out 1 picture", err)
        self.assertIn("U+2300", err)
        code, _, err = run(["item", "set", "part", self.file("d.svg", svg % '<image href="x.png"/>')], self.url)
        self.assertEqual(code, 0, err)
        self.assertIn("Note: Left out 1 picture", err)
        code, _, err = run(["item", "set", "part", self.file("bad.svg", "<svg><g></svg>")], self.url)
        self.assertEqual(code, 5)
        self.assertIn("</svg> closes <g>", err)
        self.assertEqual(run(["item", "rm", "part", "--yes"], self.url)[0], 0)

    def test_07_bad_or_missing_key(self):
        self.assertEqual(run(["screens"], self.url, key="wrong-key-0123456789abcdef")[0], 3)
        self.assertEqual(run(["screens"], self.url, key=None)[0], 3)

    def test_08_rate_limit_waits_once_then_succeeds(self):
        time.sleep(2.1)
        self.assertEqual(run(["push", "--text", "a"], self.url)[0], 0)
        code, _, err = run(["push", "--text", "b"], self.url)
        self.assertEqual(code, 0, "the 429 with Retry-After: 2 is waited out once: " + err)


class ConfigFile(unittest.TestCase):
    def test_config_must_be_private(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.ini"
            cfg.write_text("[chartbeat]\nkey = abc\nurl = http://127.0.0.1:9/v1\n")
            os.chmod(cfg, 0o644)
            code, _, err = run(["screens"], "", key=None, env={"CHARTBEAT_CONFIG": str(cfg), "CHARTBEAT_URL": ""})
            self.assertEqual(code, 3)
            self.assertIn("chmod 600", err)

    def test_no_api_address_means_no_request(self):
        code, _, err = run(["screens"], "", env={"CHARTBEAT_URL": ""})
        self.assertEqual(code, 3)
        self.assertIn("No API address", err)

    def test_config_file_is_read(self):
        with MockApi() as mock, tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.ini"
            cfg.write_text("[chartbeat]\nkey = %s\nurl = %s\n" % (OWNER, mock.url))
            os.chmod(cfg, 0o600)
            code, out, err = run(["rooms", "--json"], "", key=None, env={"CHARTBEAT_CONFIG": str(cfg), "CHARTBEAT_URL": ""})
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(out)["rooms"][0]["name"], "main")


class Retries(unittest.TestCase):
    def test_server_errors_are_retried_twice(self):
        hits = []

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(1)
                if len(hits) < 3:
                    self.send_response(502); self.end_headers(); return
                body = b'{"rooms": []}'
                self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)

            def log_message(self, *a):
                pass

        srv = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            code, _, err = run(["rooms"], "http://127.0.0.1:%d/v1" % srv.server_port)
            self.assertEqual(code, 0, err)
            self.assertEqual(len(hits), 3)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_unreachable_server_exits_7(self):
        code, _, err = run(["rooms"], "http://127.0.0.1:%d/v1" % free_port())
        self.assertEqual(code, 7, err)


if __name__ == "__main__":
    unittest.main()
