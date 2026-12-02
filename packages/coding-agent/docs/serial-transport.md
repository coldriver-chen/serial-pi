# Serial HTTP Transport

Pi can route its HTTP traffic through a serial peer. The peer performs the
actual network request and streams the response back over the same serial
link. Pi itself does not call `fetch()` against the upstream API in this mode.

On Windows, Pi defaults to `COM110` at 921600 baud. The Python peer in
`examples/serial-http-proxy.py` defaults to the paired port `COM111`.

The Bun-compiled `pi` executable does not load the native `serialport` addon
directly. For each request, it starts `serial-http-helper.mjs` with the system
Node.js runtime. The helper owns `serialport`, sends request frames with
acknowledgement, then streams the peer response to Pi over stdout. This avoids
Bun single-file builds embedding a build-machine-specific path to the native
`.node` file.

## Run

Start the Python network peer first:

```powershell
python packages/coding-agent/examples/serial-http-proxy.py COM111 921600
```

Then start Pi normally:

```powershell
pi
```

Use `/login` and select DeepSeek as usual. The login credential is stored
locally. Model requests travel through serial and are sent to DeepSeek by the
Python peer.

The serial transport is enabled by default on Windows. Set
`PI_SERIAL_PORT` to select another port, or set it to `off` to disable the
transport for debugging:

```powershell
$env:PI_SERIAL_PORT = "COM110"
$env:PI_SERIAL_BAUD = "921600"
$env:PI_SERIAL_TIMEOUT_MS = "300000"
```

When serial transport is active, Pi also sets `PI_OFFLINE=1`. Version checks,
remote catalog refreshes, package downloads, telemetry, and other startup
network activity are therefore disabled. Provider HTTP requests are still
available through the serial peer.

The system `node` command must be on `PATH`. Set `PI_NODE_BINARY` to select a
specific Node.js executable. The helper resolves `serialport` from the package
installation; npm installs this dependency automatically.

## ESP32 Arduino peer

`examples/sketch_nov29a` is the ESP32 Arduino peer for board `ESP32 Dev Module`.
It has no compiled-in WiFi credentials and does not print a startup banner. The
serial port enters framed protocol mode as soon as the sketch starts.

Configure WiFi from Pi:

```text
/connect "office wifi" "wifi password"
/status
/scan
```

`/connect` stores the SSID and password in ESP32 NVS, so they survive reboots.
It waits up to 30 seconds for the connection. `/status` reports the saved SSID
and, when connected, the IP address, RSSI, and channel. `/scan` returns up to
64 nearby networks. The sketch does not encrypt NVS, so access to the ESP32
flash is equivalent to access to the saved password.

The WiFi control commands are serial requests to
`pi-serial://wifi/status`, `pi-serial://wifi/scan`, and
`pi-serial://wifi/connect`. They reuse the normal response framing and do not
require a network connection before `/connect` or `/scan`. The Python peer does
not implement these endpoints.

## Diagnostics

Serial and ESP32 activity is recorded in `pi.log` beside the executable. Each
request has a numeric `requestId`; errors include the helper stderr, exit code,
malformed-frame reason, timeout, and response counters. Provider requests that
travel over serial also have a `traceId`, so the provider request, serial
transaction, and parsed SSE events can be matched. If the log file or its
directory is deleted, the next log entry recreates it.

Set `PI_LOG_LEVEL=debug` for helper lifecycle and parsed Wi-Fi responses.
Helper diagnostics appear in `serial.helper_stderr` as `PI_SERIAL_DIAGNOSTIC`
JSON lines. They record port opening, request frame writes, ACK waits and
receipt, request completion, response head/end, and discarded-frame reasons
(short frame, version mismatch, checksum mismatch, invalid escape or unknown
kind). Every 10 seconds, a progress record includes the current phase, request
ID and sequence, time in that phase, received bytes/frames, buffered bytes, and
time since the last read. This distinguishes a blocked write, missing ACK,
invalid incoming data, waiting for the peer response, and blocked stdout.
These diagnostics contain metadata only, not request or response payloads.
Set `PI_LOG_LEVEL=trace` to include provider request bodies and every parsed
SSE event. `PI_LOG_FILE` changes the log path, and `PI_PROVIDER_TRACE=0`
disables provider payload and SSE logging.

## Protocol

Protocol version 2 uses SLIP-delimited frames with this binary payload before
escaping:

| Bytes | Field |
|-------|-------|
| 1 | Protocol version, currently `2` |
| 1 | Frame kind |
| 2 | Request ID, unsigned big-endian |
| 4 | Sequence, unsigned big-endian |
| N | Raw payload |
| 2 | CRC16-CCITT over the preceding bytes |

The frame kinds are request head, request data, request end, response head,
response data, response end, error, and request acknowledgement. The request
head contains a compact JSON object with the HTTP method, URL, and headers.
Request and response bodies stay raw and are split into 8192-byte data frames.

Pi sends one request frame and waits for the peer to acknowledge that frame
before sending the next. The peer acknowledges the request head after
receiving it, each data frame after appending it, and the request end after the
complete body is accepted. This flow control keeps the ESP32 receive buffer from
overflowing when a large conversation produces a request larger than the
buffer. A version mismatch or missing acknowledgement fails the request.

Each transaction is half duplex: Pi receives an acknowledgement for every
request frame, then reads response frames until response end or error.

SSE responses are forwarded as soon as bytes arrive. Pi creates a normal
`Response` object from the serial stream, so the existing OpenAI-compatible
DeepSeek adapter continues to parse SSE and tool calls without provider
specific changes.

## Scope

This transport supports ordinary HTTP methods, headers, request bodies, and
streamed response bodies. It serializes requests and does not support WebSocket
transport, browser-based OAuth, or arbitrary request body streams. Responses
are not compressed because Pi does not send `Accept-Encoding`.

The Python peer stores one request body in memory before calling the HTTP
library. This is sufficient for the normal coding-agent prompt and tool-result
sizes but is not unbounded streaming upload.

## MicroPython

`examples/serial-http-proxy-micropython.py` is the ESP32 peer. It uses UART0
through `sys.stdin.buffer` and `sys.stdout.buffer`, which is the same byte
stream as the standard REPL.

One UART stream cannot be parsed by both the REPL and the proxy at the same
time, so the example switches modes explicitly:

1. Copy the example to the board as `main.py` and keep its baud rate equal to
   `PI_SERIAL_BAUD` on Pi. The default is 115200.
2. Boot starts in proxy mode.
3. Send Ctrl-C while the proxy is idle to end proxy mode and return to the
   standard REPL.
4. Run `import main; main.main()` from the REPL to resume proxy mode.

The peer handles one request at a time, matching MicroPython's smaller memory
budget and avoiding the need for threads or asyncio.
