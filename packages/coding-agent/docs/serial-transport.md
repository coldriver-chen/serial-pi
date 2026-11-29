# Serial HTTP Transport

Pi can route its HTTP traffic through a serial peer. The peer performs the
actual network request and streams the response back over the same serial
link. Pi itself does not call `fetch()` against the upstream API in this mode.

On Windows, Pi defaults to `COM110` at 921600 baud. The Python peer in
`examples/serial-http-proxy.py` defaults to the paired port `COM111`.

The Bun-compiled `pi` executable does not load the native `serialport` addon
directly. For each request, it starts `serial-http-helper.mjs` with the system
Node.js runtime. The helper owns `serialport`, writes one complete request,
then streams the peer response to Pi over stdout. This avoids Bun single-file
builds embedding a build-machine-specific path to the native `.node` file.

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

## Protocol

Each frame is SLIP-delimited and has this binary payload before escaping:

| Bytes | Field |
|-------|-------|
| 1 | Protocol version, currently `1` |
| 1 | Frame kind |
| 2 | Request ID, unsigned big-endian |
| 4 | Sequence, unsigned big-endian |
| N | Raw payload |
| 2 | CRC16-CCITT over the preceding bytes |

The frame kinds are request head, request data, request end, response head,
response data, response end, and error. The request head contains a compact
JSON object with the HTTP method, URL, and headers. Request and response bodies
stay raw and are split into 8192-byte data frames.

Each transaction is half duplex: Pi writes all request frames, then reads
response frames until response end or error. Serial links are reliable and the
request writer already respects OS backpressure, so per-chunk ACKs would add
round trips without improving correctness. This also avoids a pending serial
read competing with the request write in USB virtual-port drivers.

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
