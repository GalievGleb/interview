import io
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from app.browser_native_host import EXTENSION_ORIGIN, read_frame, validate_origin, write_frame


class NativeFramingTests(unittest.TestCase):
    def test_cancel_relay_does_not_require_foreground_or_disconnect(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(prefix='skillcue-native-cancel-') as owned, socket.socket() as server:
            server.bind(('127.0.0.1', 0))
            server.listen(1)
            server.settimeout(5)
            profile = Path(owned) / 'SkillCue Alpha'
            profile.mkdir()
            (profile / 'browser-task-discovery.json').write_text(json.dumps({'version': 1, 'port': server.getsockname()[1], 'capability': 'b' * 64}), encoding='utf-8')
            code = "import sys;from app import browser_native_host as h;h.foreground_chrome=lambda:(_ for _ in ()).throw(ValueError('not foreground'));sys.argv=['host.exe',h.EXTENSION_ORIGIN];sys.exit(h.main())"
            process = subprocess.Popen([sys.executable, '-B', '-c', code], cwd=root, env={**os.environ, 'APPDATA': owned, 'PYTHONDONTWRITEBYTECODE': '1'}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                connection, _ = server.accept()
                with connection:
                    connection.settimeout(5)
                    wire = connection.makefile('rwb', buffering=0)
                    self.assertEqual(read_frame(wire)['type'], 'bind')
                    write_frame(wire, {'type': 'cancel', 'epoch': 2})
                    self.assertEqual(read_frame(process.stdout), {'type': 'cancel', 'epoch': 2})
                    write_frame(wire, {'type': 'capture', 'requestId': 'after-cancel', 'captureId': 'c2', 'epoch': 2})
                    self.assertEqual(read_frame(wire), {'type': 'error', 'requestId': 'after-cancel', 'epoch': 2})
                    self.assertIsNone(process.poll())
                    connection.shutdown(socket.SHUT_RDWR)
                self.assertEqual(process.wait(timeout=5), 0)
            finally:
                if process.poll() is None:
                    process.kill()
                process.communicate(timeout=5)
    def test_real_tcp_stdio_relay_keeps_capability_out_of_chrome(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(prefix='skillcue-native-') as owned, socket.socket() as server:
            server.bind(('127.0.0.1', 0))
            server.listen(1)
            server.settimeout(5)
            profile = Path(owned) / 'SkillCue Alpha'
            profile.mkdir()
            capability = 'a' * 64
            (profile / 'browser-task-discovery.json').write_text(json.dumps({'version': 1, 'port': server.getsockname()[1], 'capability': capability}), encoding='utf-8')
            # Only the external Windows foreground boundary is synthetic.
            code = "import sys;from app import browser_native_host as h;h.foreground_chrome=lambda:{'hwnd':'123','pid':42,'rect':{'x':0,'y':0,'width':1920,'height':1080}};sys.argv=['host.exe',h.EXTENSION_ORIGIN];sys.exit(h.main())"
            env = {**os.environ, 'APPDATA': owned, 'PYTHONDONTWRITEBYTECODE': '1'}
            process = subprocess.Popen([sys.executable, '-B', '-c', code], cwd=root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                connection, _ = server.accept()
                with connection:
                    connection.settimeout(5)
                    wire = connection.makefile('rwb', buffering=0)
                    self.assertEqual(read_frame(wire), {'type': 'bind', 'origin': EXTENSION_ORIGIN, 'capability': capability})
                    request = {'type': 'capture', 'requestId': 'r1', 'captureId': 'c1', 'epoch': 2}
                    write_frame(wire, request)
                    outbound = read_frame(process.stdout)
                    self.assertEqual(outbound, request)
                    self.assertNotIn(capability, json.dumps(outbound))
                    write_frame(process.stdin, {'type': 'result', 'requestId': 'r1', 'epoch': 2, 'document': {'captureId': 'c1'}})
                    response = read_frame(wire)
                    self.assertEqual(response['foreground']['pid'], 42)
                    self.assertEqual(response['document']['captureId'], 'c1')
                    connection.shutdown(socket.SHUT_RDWR)
                self.assertEqual(process.wait(timeout=5), 0)
                self.assertEqual(process.stderr.read(), b'')
            finally:
                if process.poll() is None:
                    process.kill()
                process.communicate(timeout=5)
    def test_write_handles_partial_transport_writes(self):
        class ShortWriter(io.BytesIO):
            def write(self, data):
                return super().write(data[:2])
        stream = ShortWriter()
        write_frame(stream, {'text': 'complete'})
        self.assertEqual(read_frame(io.BytesIO(stream.getvalue())), {'text': 'complete'})

    def test_origin_argv_precedes_app_imports(self):
        root = Path(__file__).resolve().parents[1]
        code = "import builtins,runpy,sys; old=builtins.__import__; builtins.__import__=lambda name,*a,**k: (_ for _ in ()).throw(AssertionError('APP_IMPORTED')) if name in ('uvicorn','app.main') else old(name,*a,**k); sys.argv=['run_server.py','chrome-extension://wrong/']; runpy.run_path('run_server.py',run_name='__main__')"
        result = subprocess.run([sys.executable, '-B', '-c', code], cwd=root, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b'')
        self.assertNotIn(b'APP_IMPORTED', result.stderr)
        self.assertIn(b'bridge unavailable', result.stderr)
    def test_unicode_binary_roundtrip(self):
        stream = io.BytesIO()
        write_frame(stream, {"text": "В😀"})
        data = stream.getvalue()
        self.assertEqual(struct.unpack("<I", data[:4])[0], len(data[4:]))
        self.assertEqual(read_frame(io.BytesIO(data)), {"text": "В😀"})

    def test_rejects_malformed_oversized_and_truncated_frames(self):
        for data in [b"\x01", struct.pack("<I", 0), struct.pack("<I", 524289), struct.pack("<I", 2)+b"{", struct.pack("<I", 1)+b"\xff"]:
            with self.assertRaises(ValueError):
                read_frame(io.BytesIO(data))
        with self.assertRaises(ValueError):
            write_frame(io.BytesIO(), {"text": "В"*270000})
        self.assertIsNone(read_frame(io.BytesIO()))

    def test_origin_is_exact_and_unique(self):
        self.assertEqual(validate_origin(["host.exe", EXTENSION_ORIGIN, "--parent-window=4"]), EXTENSION_ORIGIN)
        for argv in [["host.exe"], ["host.exe", "chrome-extension://wrong/"], ["host.exe", EXTENSION_ORIGIN, EXTENSION_ORIGIN]]:
            with self.assertRaises(ValueError):
                validate_origin(argv)

if __name__ == "__main__":
    unittest.main()
