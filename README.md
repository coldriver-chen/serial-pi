<p align="center">
  <a href="https://pi.dev">
    <img alt="pi logo" src="https://pi.dev/logo-auto.svg" width="128">
  </a>
</p>
<p align="center">
  <a href="https://discord.com/invite/3cU7Bz4UPx"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent"><img alt="npm" src="https://img.shields.io/npm/v/@earendil-works/pi-coding-agent?style=flat-square" /></a>
</p>

> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](CONTRIBUTING.md).

# Pi

Pi is a minimal, extensible agent harness that you can make your own.

Adapt Pi to your workflows, not the other way around. Customize Pi with [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), and [themes](packages/coding-agent/docs/themes.md). Bundle them as [Pi packages](packages/coding-agent/docs/packages.md) and share via npm or git.

Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to build what you want, or install a package that does it your way.

Use Pi [interactively](packages/coding-agent/docs/usage.md), automate it in [print or JSON mode](packages/coding-agent/docs/cli.md), control it over [RPC](packages/coding-agent/docs/rpc.md), or build apps with the [Pi TypeScript SDK](packages/coding-agent/docs/sdk.md). See [OpenClaw](https://github.com/OpenClaw/OpenClaw) for a real-world integration.

This checkout also adds a Windows serial transport for DeepSeek. Pi keeps its normal terminal interface, but DeepSeek model traffic can travel from Pi over USB serial to an ESP32, which connects to DeepSeek and streams the response back. WiFi control commands such as `/connect`, `/status`, and `/scan` use the same serial link.

## DeepSeek over serial

The serial transport is intended for setups where the machine running Pi should not make the provider request directly. The host writes framed DeepSeek requests to the serial port. The ESP32 peer performs the HTTPS request, then streams the DeepSeek SSE response back to Pi, where the existing OpenAI-compatible adapter continues to parse text, reasoning, and tool calls.

```text
Pi DeepSeek adapter -> serial helper -> USB serial -> ESP32 -> api.deepseek.com
                                                         |
Pi DeepSeek adapter <- serial frames <- SSE response <---+
```

When serial transport is active, Pi disables version checks, catalog refreshes, package downloads, telemetry, and other startup network activity. The system `node` command starts the serial helper, and the helper loads the native `serialport` dependency. Only DeepSeek is configured as the provider that uses this path in the steps below.

See [Serial HTTP Transport](packages/coding-agent/docs/serial-transport.md) for the frame format and implementation details.

### Prerequisites

For a real ESP32 connection you need:

- Node.js 22.19 or newer and Bun.
- An ESP32 Dev Module connected over USB.
- The USB serial port name, for example `COM3`.
- A 2.4 GHz WiFi network reachable by the ESP32.

The Python virtual serial peer also needs Python and `pyserial`:

```powershell
node --version
bun --version
python --version
python -m pip show pyserial
[System.IO.Ports.SerialPort]::GetPortNames()
```

`GetPortNames()` must list the ESP32 port or the paired virtual ports. If `pyserial` is missing, install it with `python -m pip install pyserial`.

### Build the Windows executable

Older `.artifacts` executables do not include serial transport changes. Build a fresh binary from the repository root:

```powershell
cd C:\path\to\pi
npm ci --ignore-scripts
npm run build:offline

& "C:\Program Files\Git\bin\bash.exe" scripts/build-binaries.sh `
  --skip-install `
  --skip-build `
  --platform windows-x64 `
  --out .artifacts/serial-build
```

Use the resulting executable:

```text
.artifacts\serial-build\windows-x64\pi.exe
```

Verify that the helper and serial native dependency were copied next to it:

```powershell
Test-Path .artifacts\serial-build\windows-x64\serial-http-helper.mjs
Test-Path .artifacts\serial-build\windows-x64\node_modules\serialport
Test-Path .artifacts\serial-build\windows-x64\node_modules\@serialport\bindings-cpp
```

All three commands must return `True`.

For source-level testing, the built Node bundle can be run without creating another standalone binary:

```powershell
node packages\coding-agent\dist\bundle\cli.js
```

### Flash the ESP32 peer

Open [sketch_nov29a.ino](packages/coding-agent/examples/sketch_nov29a/sketch_nov29a.ino) in Arduino IDE, select `ESP32 Dev Module`, select the ESP32 USB port, and upload it.

The firmware does not print a startup banner. After the serial port opens, it enters framed protocol mode and waits for Pi requests. WiFi credentials are not compiled into the sketch. Configure them from Pi after the serial link is running.

The current protocol version is `2`. Rebuild the Pi executable and reflash the ESP32 together; a version `2` host waits for a request-frame acknowledgement from the peer.

### Start Pi with the ESP32

Open a PowerShell window and select the real ESP32 serial port:

```powershell
$env:PI_SERIAL_PORT = "COM3"
$env:PI_SERIAL_BAUD = "921600"
$env:PI_SERIAL_TIMEOUT_MS = "300000"
$env:PI_LOG_LEVEL = "debug"

cd C:\path\to\pi\.artifacts\serial-build\windows-x64
.\pi.exe
```

On Windows, Pi defaults to `COM110` when `PI_SERIAL_PORT` is unset. Set `PI_SERIAL_PORT=off` to disable serial transport for debugging. Set `PI_NODE_BINARY` when the required Node.js executable is not the system `node`.

Inside Pi, configure WiFi on the first connection or after changing networks:

```text
/connect "WIFI_SSID" "WIFI_PASSWORD"
/status
/scan
```

Use quotes when the SSID or password contains spaces. `/connect` waits up to 30 seconds for the ESP32 to connect. The credentials are stored in ESP32 NVS and survive reboots. NVS is not encrypted, so anyone who can read the ESP32 flash can read the WiFi password.

Log in to DeepSeek as usual:

```text
/login
```

Select `DeepSeek`, choose API key login, paste the key, and then choose the model:

```text
/model
```

Select `deepseek/deepseek-flash`, then start a task. The API key is stored locally by Pi; model requests and streamed responses use the serial link.

### Optional: test with a virtual serial pair

For host-only testing, create a paired virtual serial port with a tool such as SerialLoom, for example `COM110` and `COM111`. Set Pi to one side of the pair:

```powershell
$env:PI_SERIAL_PORT = "COM110"
```

Start the Python peer on the other side in a separate PowerShell window:

```powershell
cd C:\path\to\pi
python -u packages\coding-agent\examples\serial-http-proxy.py COM111 921600
```

Wait for:

```text
Serial HTTP peer listening on COM111 at 921600
```

Keep that window running, then start Pi with the same environment variables shown above. The Python peer performs the actual DeepSeek network request. It does not implement `/connect`, `/status`, or `/scan`; those commands require the ESP32 firmware.

If a request fails with `connection refused`, check `/status`, confirm the ESP32 still has internet access, and verify that the selected serial port is the ESP32 port rather than an unrelated Bluetooth or virtual port. The ESP32 firmware retries a failed initial network connection once after reconnecting WiFi.

## Diagnostics and logs

Pi writes structured pino logs to `~/.pi/agent/pi.log`. On Windows this is `%USERPROFILE%\.pi\agent\pi.log`. Logs stay off stdout so interactive, print, JSON, and RPC output keep their normal format.

```powershell
$env:PI_LOG_LEVEL = "info"    # fatal, error, warn, info, debug, trace, or silent
$env:PI_LOG_FILE = "C:\logs\pi.log"
$env:PI_PROVIDER_TRACE = "0"  # disable provider request-body and SSE event logs
```

The default `info` level records CLI startup and mode, provider request metadata and response status, DeepSeek failures and retries, serial request/frame/helper events, ESP32 Wi-Fi command results, diagnostics, and uncaught errors. `debug` adds serial helper details and parsed ESP32 responses. `trace` adds provider request bodies and every parsed SSE event.

Provider request bodies and SSE events can contain conversation and tool content. Authentication headers and fields named `authorization`, `apiKey`, `api_key`, or `password` are redacted.

Useful PowerShell queries:

```powershell
Get-Content "$env:USERPROFILE\.pi\agent\pi.log" | Select-String '"level":(50|60)'
Get-Content "$env:USERPROFILE\.pi\agent\pi.log" | Select-String 'deepseek|serial\.|esp32|provider\.'
Get-Content "$env:USERPROFILE\.pi\agent\pi.log" | ConvertFrom-Json |
  Where-Object { $_.event -match 'provider|serial' } |
  Select-Object time, level, event, traceId, requestId, status, err
```

## Getting started

Install the command-line interface:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

On Windows:

```shell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

The installer pins all dependencies and updates Pi with `pi update`. Alternatively, install directly with npm, which does not pin transitive dependencies:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Pi requires Node.js 22.19 or newer. The macOS, Linux, and Windows installers can install it if needed. Pi does not require dependency lifecycle scripts for a normal npm installation.

Start Pi in the directory where you want it to work:

```bash
cd /path/to/project
pi
```

For a built-in AI provider, run `/login` inside Pi to connect a subscription or API key. Then give Pi a task.

See the [documentation](https://pi.dev/docs/latest) for full setup and usage instructions, or [visit pi.dev](https://pi.dev) for demos.

## Run with Nix

```bash
nix run github:earendil-works/pi/stable
```

`stable` points at the latest release. Install it with `nix profile add github:earendil-works/pi/stable` and update with `nix profile upgrade pi`. Use a release tag such as `github:earendil-works/pi/v1.0.0` to pin a version, or `github:earendil-works/pi` for unreleased changes on `main`. Nix builds Pi from source.

Supports ARM64 and x86-64 on Linux and macOS. Use `nix build .` or `nix run .` to build or run your checkout.

Nix builds are offline, so the bundled model data comes from a pi.dev model catalog revision pinned in `nix/model-catalog.json`. At runtime, Pi still overlays newer catalog data from pi.dev as usual. The Nix workflow replaces the pin on `main` when it no longer matches the checkout, for example after a provider is added or gains a new model type. To refresh it by hand:

```bash
npm run update:model-catalog-pin
```

## Packages

This monorepo contains the Pi CLI and its supporting libraries.

| Package                                                           | Description                                                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **[@earendil-works/chord](packages/chord)**                  | Object runtime for apps across processes: contracts, documents, a store, links, plugins with hot reload, HTTP, workers, web and terminal clients |
| **[@earendil-works/pi-telemetry](packages/telemetry)**       | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas                                                      |
| **[@earendil-works/pi-ai](packages/ai)**                     | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.)                                                                                 |
| **[@earendil-works/pi-durable](packages/durable)**           | Durable conversation, task, and document runtime                                                                                                 |
| **[@earendil-works/pi-agent-core](packages/agent)**          | Agent runtime with tool calling and state management                                                                                             |
| **[@earendil-works/pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI                                                                                                                     |
| **[@earendil-works/pi-tui](packages/tui)**                   | Terminal UI library with differential rendering                                                                                                  |

For Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).  Longer term plans for Pi can also be found in [RFCs](https://rfc.earendil.com/keyword/pi).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run pi from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This refreshes model data before building `pi-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Pi dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-durable \
  --package @earendil-works/pi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Pi source.

## Building standalone binaries from release source

GitHub releases include a versioned source archive covered by the release's `SHA256SUMS` file. Extract it and run the same build script used for the official standalone binaries:

```bash
VERSION="<release-version>"
tar -xzf "pi-${VERSION}-source.tar.gz"
cd "pi-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The archive includes release model data and native prebuilds. `--offline-model-data` uses that model data without refreshing provider catalogs. The script installs dependencies and builds the executable with its runtime assets; pass `--skip-install` if dependencies are already provided.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- The pi.dev installer installs from `packages/coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- Local release smoke tests and npm publication use the same tarball packer; npm publishes the validated tarballs rather than repacking workspace directories.
- Local release installs, documented npm installs, and `pi update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use Pi or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
