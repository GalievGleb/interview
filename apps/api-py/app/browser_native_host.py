"""Stdlib-only Chrome native host. Stdout is exclusively binary protocol data."""
import ctypes
import json
import os
import socket
import struct
import sys
import threading
from ctypes import wintypes
from pathlib import Path

EXTENSION_ORIGIN = 'chrome-extension://agollcjfbedfnmplofdidillbgfeaeba/'
MAX_BYTES = 524288

def _exact(stream, size):
    data = bytearray()
    while len(data) < size:
        chunk = stream.read(size - len(data))
        if not chunk:
            raise ValueError('truncated frame')
        data.extend(chunk)
    return bytes(data)

def read_frame(stream):
    first = stream.read(1)
    if not first:
        return None
    size = struct.unpack('<I', first + _exact(stream, 3))[0]
    if not 0 < size <= MAX_BYTES:
        raise ValueError('frame size')
    value = json.loads(_exact(stream, size).decode('utf-8'))
    if not isinstance(value, dict):
        raise ValueError('message object required')
    return value

def write_frame(stream, value):
    data = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError('frame size')
    frame = memoryview(struct.pack('<I', len(data)) + data)
    while frame:
        written = stream.write(frame)
        if not written:
            raise ValueError('transport closed')
        frame = frame[written:]
    stream.flush()

def validate_origin(argv):
    origins = [arg for arg in argv[1:] if arg.startswith('chrome-extension://')]
    if origins != [EXTENSION_ORIGIN]:
        raise ValueError('caller origin rejected')
    return origins[0]

def foreground_chrome():
    if sys.platform != 'win32':
        raise ValueError('Windows Alpha only')
    user = ctypes.WinDLL('user32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    # Each reader thread uses physical coordinates even if the frozen EXE has a DPI manifest.
    user.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
    user.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
    user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    user.GetForegroundWindow.restype = wintypes.HWND
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    hwnd = user.GetForegroundWindow()
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    process = kernel.OpenProcess(0x1000, False, pid.value)
    if not process:
        raise ValueError('foreground unavailable')
    try:
        name = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(name))
        if not kernel.QueryFullProcessImageNameW(process, 0, name, ctypes.byref(size)) or Path(name.value).name.lower() != 'chrome.exe':
            raise ValueError('foreground is not Chrome')
    finally:
        kernel.CloseHandle(process)
    rect = wintypes.RECT()
    if not user.GetWindowRect(hwnd, ctypes.byref(rect)):
        raise ValueError('foreground rectangle unavailable')
    return {'hwnd': str(hwnd), 'pid': pid.value, 'rect': {'x': rect.left, 'y': rect.top, 'width': rect.right-rect.left, 'height': rect.bottom-rect.top}}

def main():
    try:
        origin = validate_origin(sys.argv)
        if sys.platform == 'win32':
            import msvcrt
            msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
            msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
            # Return physical pixels; Electron converts these for mixed-DPI display matching.
            ctypes.windll.user32.SetProcessDPIAware()
        discovery = Path(os.environ['APPDATA']) / 'SkillCue Alpha' / 'browser-task-discovery.json'
        config = json.loads(discovery.read_text(encoding='utf-8'))
        if config.get('version') != 1 or not isinstance(config.get('port'), int) or not 0 < config['port'] < 65536 or len(config.get('capability', '')) != 64:
            raise ValueError('discovery invalid')
        with socket.create_connection(('127.0.0.1', config['port']), timeout=3) as connection:
            connection.settimeout(None)
            wire = connection.makefile('rwb', buffering=0)
            write_frame(wire, {'type': 'bind', 'origin': origin, 'capability': config['capability']})
            del config
            pending = {}
            lock = threading.Lock()
            # A daemon reader must not hold BufferedReader's lock during interpreter shutdown.
            input_stream = os.fdopen(sys.stdin.fileno(), 'rb', buffering=0, closefd=False)
            def send(value):
                with lock:
                    write_frame(wire, value)
            def chrome_reader():
                try:
                    while True:
                        value = read_frame(input_stream)
                        if value is None:
                            break
                        request = pending.pop(value.get('requestId'), None)
                        if request is None or value.get('epoch') != request['epoch']:
                            continue
                        reply = {'type': 'error', 'requestId': request['requestId'], 'epoch': request['epoch']}
                        try:
                            current = foreground_chrome()
                            if current == request['foreground'] and value.get('type') == 'result':
                                reply.update(type='result', document=value.get('document'), foreground=current)
                        except (ValueError, OSError):
                            pass
                        send(reply)
                except (ValueError, OSError, TypeError):
                    pass
                finally:
                    try:
                        connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
            threading.Thread(target=chrome_reader, daemon=True).start()
            while True:
                request = read_frame(wire)
                if request is None:
                    break
                if request.get('type') == 'cancel' and isinstance(request.get('epoch'), int):
                    pending.clear()
                    # Cancellation releases listeners even when Chrome has lost foreground.
                    write_frame(sys.stdout.buffer, {'type': 'cancel', 'epoch': request['epoch']})
                    continue
                if request.get('type') not in ('capture', 'validate') or not isinstance(request.get('requestId'), str):
                    raise ValueError('request invalid')
                try:
                    foreground = foreground_chrome()
                except (ValueError, OSError):
                    send({'type': 'error', 'requestId': request['requestId'], 'epoch': request.get('epoch')})
                    continue
                # Only one active capture operation, never retain old documents or capability.
                pending.clear()
                pending[request['requestId']] = {**request, 'foreground': foreground}
                write_frame(sys.stdout.buffer, request)
    except (ValueError, OSError, KeyError, TypeError):
        print('SkillCue Alpha browser bridge unavailable', file=sys.stderr)
        return 1
    return 0
