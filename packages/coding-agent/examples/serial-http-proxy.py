"""Perform HTTP requests received over a Pi serial link.

CPython defaults to COM111 with pyserial. For MicroPython, replace SerialLink
with a machine.UART adapter and open_http_response() with urequests.request().
The framing and CRC code is intentionally limited to bytes, bytearray,
struct, json, and time so it can be copied to ESP32 without third-party modules.
"""

import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request

try:
    import serial
except ImportError:
    serial = None


PROTOCOL_VERSION = 2
SLIP_END = 0xC0
SLIP_ESC = 0xDB
SLIP_ESC_END = 0xDC
SLIP_ESC_ESC = 0xDD

REQUEST_HEAD = 1
REQUEST_DATA = 2
REQUEST_END = 3
RESPONSE_HEAD = 4
RESPONSE_DATA = 5
RESPONSE_END = 6
ERROR = 7
REQUEST_ACK = 8

HEADER_BYTES = 8
CRC_BYTES = 2
CHUNK_BYTES = 4096


class SerialLink:
    def __init__(self, port, baudrate):
        if serial is None:
            raise RuntimeError("pyserial is required on CPython")
        self.port = serial.Serial(port, baudrate=baudrate, timeout=0.5)

    def read_available(self):
        return self.port.read(4096)

    def write(self, data):
        self.port.write(data)


class FrameDecoder:
    def __init__(self):
        self.frame = bytearray()
        self.frames = []
        self.in_frame = False
        self.escaped = False

    def push(self, chunk):
        for byte in chunk:
            if self.escaped:
                self.escaped = False
                if byte == SLIP_ESC_END:
                    self.frame.append(SLIP_END)
                elif byte == SLIP_ESC_ESC:
                    self.frame.append(SLIP_ESC)
                else:
                    self.frame = bytearray()
            elif byte == SLIP_END:
                if self.frame:
                    frame = decode_payload(self.frame)
                    if frame is not None:
                        self.frames.append(frame)
                self.frame = bytearray()
                self.in_frame = True
            elif self.in_frame:
                if byte == SLIP_ESC:
                    self.escaped = True
                else:
                    self.frame.append(byte)


def crc16(data):
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def decode_payload(payload):
    if len(payload) < HEADER_BYTES + CRC_BYTES or payload[0] != PROTOCOL_VERSION:
        return None
    expected_crc = (payload[-2] << 8) | payload[-1]
    if crc16(payload[:-CRC_BYTES]) != expected_crc:
        return None
    version, kind, request_id, sequence = struct.unpack(">BBHI", payload[:HEADER_BYTES])
    if version != PROTOCOL_VERSION:
        return None
    return kind, request_id, sequence, bytes(payload[HEADER_BYTES:-CRC_BYTES])


def encode_frame(kind, request_id, sequence, data=b""):
    payload = struct.pack(">BBHI", PROTOCOL_VERSION, kind, request_id, sequence) + data
    payload += struct.pack(">H", crc16(payload))
    encoded = bytearray([SLIP_END])
    for byte in payload:
        if byte == SLIP_END:
            encoded.extend((SLIP_ESC, SLIP_ESC_END))
        elif byte == SLIP_ESC:
            encoded.extend((SLIP_ESC, SLIP_ESC_ESC))
        else:
            encoded.append(byte)
    encoded.append(SLIP_END)
    return encoded


def send_frame(link, kind, request_id, sequence, data=b""):
    link.write(encode_frame(kind, request_id, sequence, data))


def now_ms():
    return int(time.monotonic() * 1000)


def read_frame(link, decoder, request_id, timeout_ms=300000):
    deadline = now_ms() + timeout_ms
    while now_ms() < deadline:
        kind, frame_id, sequence, data = read_next_frame(link, decoder, max(1, deadline - now_ms()))
        if frame_id != request_id:
            continue
        if kind == ERROR:
            raise RuntimeError(data.decode("utf-8", "replace"))
        return kind, sequence, data
    raise TimeoutError("serial frame timeout")


def open_http_response(method, url, headers, body):
    # MicroPython: return urequests.request(method, url, data=body, headers=headers).
    request = urllib.request.Request(url, data=body if body else None, headers=headers, method=method)
    try:
        return urllib.request.urlopen(request, timeout=300)
    except urllib.error.HTTPError as error:
        return error


def headers_dict(message):
    result = {}
    for name, value in message.items():
        result[name] = value
    return result


def handle_request(link, decoder, request_id, metadata, body):
    response = open_http_response(metadata["method"], metadata["url"], metadata.get("headers", {}), body)
    try:
        status = getattr(response, "status", None) or response.getcode()
        status_text = str(getattr(response, "reason", ""))
        response_headers = headers_dict(response.headers)
        head = json.dumps(
            {"status": status, "statusText": status_text, "headers": response_headers},
            separators=(",", ":"),
        ).encode("utf-8")
        send_frame(link, RESPONSE_HEAD, request_id, 0, head)
        sequence = 0
        while True:
            chunk = response.read(CHUNK_BYTES)
            if not chunk:
                break
            send_frame(link, RESPONSE_DATA, request_id, sequence, chunk)
            sequence += 1
        send_frame(link, RESPONSE_END, request_id, sequence)
        print("HTTP {} {} -> {}".format(metadata["method"], metadata["url"], status))
    finally:
        response.close()


def run(port, baudrate):
    link = SerialLink(port, baudrate)
    decoder = FrameDecoder()
    print("Serial HTTP peer listening on {} at {}".format(port, baudrate))
    while True:
        request_id = 0
        try:
            kind, request_id, sequence, data = read_next_frame(link, decoder)
            if kind != REQUEST_HEAD:
                continue
            metadata = json.loads(data.decode("utf-8"))
            if not isinstance(metadata, dict) or "method" not in metadata or "url" not in metadata:
                raise RuntimeError("invalid request metadata")
            send_frame(link, REQUEST_ACK, request_id, sequence)
            chunks = bytearray()
            while True:
                kind, sequence, data = read_frame(link, decoder, request_id)
                if kind == REQUEST_DATA:
                    chunks.extend(data)
                elif kind == REQUEST_END:
                    send_frame(link, REQUEST_ACK, request_id, sequence)
                    break
                else:
                    raise RuntimeError("unexpected frame before request end")
                send_frame(link, REQUEST_ACK, request_id, sequence)
            handle_request(link, decoder, request_id, metadata, bytes(chunks))
        except KeyboardInterrupt:
            raise
        except Exception as error:
            if request_id:
                send_frame(link, ERROR, request_id, 0, str(error).encode("utf-8"))
            print("Serial HTTP peer error: {}".format(error), file=sys.stderr)


def read_next_frame(link, decoder, timeout_ms=300000):
    deadline = now_ms() + timeout_ms
    while now_ms() < deadline:
        if decoder.frames:
            kind, request_id, sequence, data = decoder.frames.pop(0)
            return kind, request_id, sequence, data
        chunk = link.read_available()
        if not chunk:
            continue
        decoder.push(chunk)
    raise TimeoutError("serial frame timeout")


def main():
    port = os.environ.get("PI_SERIAL_PROXY_PORT", "COM111")
    baudrate = int(os.environ.get("PI_SERIAL_PROXY_BAUD", "921600"))
    if len(sys.argv) > 1:
        port = sys.argv[1]
    if len(sys.argv) > 2:
        baudrate = int(sys.argv[2])
    run(port, baudrate)


if __name__ == "__main__":
    main()
