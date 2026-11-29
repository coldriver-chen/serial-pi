当前 [pi.exe](C:/Users/chen/Desktop/pi/.artifacts/pi-windows-x64/pi.exe) 是旧产物，不包含串口修改，不能直接用于这次验证。需要先重新构建。

## 1. 准备构建环境

确认以下命令可用：

```powershell
node --version
python --version
python -m pip show pyserial
[System.IO.Ports.SerialPort]::GetPortNames()
```

串口列表应至少包含 `COM110` 和 `COM111`。另外需要一个可用的 Bun：

```powershell
bun --version
```

## 2. 构建新的 Windows 产物

在仓库根目录执行：

```powershell
cd C:\Users\chen\Desktop\pi
npm ci --ignore-scripts
npm run build:offline

& "C:\Program Files\Git\bin\bash.exe" scripts/build-binaries.sh `
  --skip-install `
  --skip-build `
  --platform windows-x64 `
  --out .artifacts/serial-build
```

构建完成后使用：

```text
C:\Users\chen\Desktop\pi\.artifacts\serial-build\windows-x64\pi.exe
```

确认 helper 和串口依赖已经复制：

```powershell
Test-Path .artifacts\serial-build\windows-x64\serial-http-helper.mjs
Test-Path .artifacts\serial-build\windows-x64\node_modules\serialport
Test-Path .artifacts\serial-build\windows-x64\node_modules\@serialport\bindings-cpp
```

三个结果都应为 `True`。

如果只想快速验证源码构建，不重新生成 exe，也可以运行已经构建好的 Node bundle：

```powershell
node C:\Users\chen\Desktop\pi\packages\coding-agent\dist\bundle\cli.js
```

## 3. 先启动 Python 网络端

打开第一个 PowerShell 窗口：

```powershell
cd C:\Users\chen\Desktop\pi
python -u packages\coding-agent\examples\serial-http-proxy.py COM111 921600
```

看到：

```text
Serial HTTP peer listening on COM111 at 921600
```

保持窗口运行。Python 端现在负责所有实际 HTTP 请求。

## 4. 启动串口版 Pi

打开第二个 PowerShell 窗口：

```powershell
cd C:\Users\chen\Desktop\pi\.artifacts\serial-build\windows-x64

$env:PI_SERIAL_PORT = "COM110"
$env:PI_SERIAL_BAUD = "921600"
$env:PI_SERIAL_TIMEOUT_MS = "300000"
$env:PI_RESPONSE_API_TRACE = "0"

.\pi.exe
```

Windows 上默认就是 `COM110`，显式设置是为了避免之前误设成 `off`。`PI_OFFLINE=1` 会由程序自动设置，禁用版本检查、远程目录、包下载等启动网络操作。

## 5. 登录 DeepSeek

在 Pi 中执行：

```text
/login
```

然后：

1. 选择 `DeepSeek`。
2. 选择 API key 登录方式。
3. 粘贴 DeepSeek API key。
4. 执行 `/model`，选择 `deepseek/deepseek-v4-pro`。
5. 发送：

```text
Reply with exactly SERIAL_OK and nothing else.
```

DeepSeek 的 API key 会保存在本机 Pi 凭据文件中；真正的模型 HTTP 请求会经过 `COM110 -> COM111 -> Python`。

## 6. 如何确认走的是串口

发送第一条消息后，第一个 Python 窗口应出现：

```text
HTTP POST https://api.deepseek.com/chat/completions -> 200
```

这行是 Python 发出的实际网络请求，说明 DeepSeek 请求不是由 `pi.exe` 直接发送的。

还可以让 Pi 执行一次工具调用：

```text
读取 package.json，然后用一句话告诉我项目名。
```

Python 窗口通常会连续出现多次：

```text
HTTP POST https://api.deepseek.com/chat/completions -> 200
HTTP POST https://api.deepseek.com/chat/completions -> 200
```

第一次是模型决定调用工具，后面是工具结果回传后的模型请求。对话、读文件和后续对话都经过同一条串口链路。

请求过程中还可以查看串口桥进程：

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -like "*serial-http-helper.mjs*" } |
  Select-Object ProcessId, CommandLine
```

能看到类似：

```text
serial-http-helper.mjs COM110 921600
```

该 helper 每个模型请求启动一次，请求结束后退出，所以要在请求进行时查看。

## 7. 最可靠的反向验证

先停止 Python 端，或者关闭第一个 PowerShell 窗口。

然后在 Pi 中再次发送：

```text
Reply with TEST.
```

此时 Pi 必须失败，典型错误包括：

```text
Serial peer did not answer request
Serial helper exited with code ...
```

如果 Python 已停止但 Pi 仍然成功返回模型内容，才说明存在网络旁路。只要 Python 停止后模型立即失败，而 Python 运行时每个模型请求都能在 Python 窗口看到 DeepSeek 日志，就可以确认当前对话、工具调用和后续回复全部走串口透传。

`pi-response-api.jsonl` 只是 Pi 本地生成的请求日志，不能单独证明网络链路；决定性证据是 Python 窗口中的 `HTTP POST https://api.deepseek.com/...`，以及停止 Python 后模型请求失败。

详细协议和限制见 [serial-transport.md](C:/Users/chen/Desktop/pi/packages/coding-agent/docs/serial-transport.md)。
