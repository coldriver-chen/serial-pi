当前 [pi.exe](C:/Users/chen/Desktop/pi/.artifacts/pi-windows-x64/pi.exe) 是旧产物，不包含串口修改，不能直接用于这次验证。需要先重新构建。

## 1. 准备构建环境

确认以下命令可用：

```powershell
node --version
python --version
python -m pip show pyserial
[System.IO.Ports.SerialPort]::GetPortNames()
```

串口列表应包含需要的串口（无论是虚拟串口还是真实串口）。另外需要一个可用的 Bun：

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

## 3.1 启动 Python虚拟串口代理（仅用于测试）

先使用SerialLoom创建pair串口，设为`COM110`和`COM111`

```PowerShell
$env:PI_SERIAL_PORT = "COM110" # 改为虚拟串口
```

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

Python 代理不实现 `/connect`、`/status` 和 `/scan`，这些命令需要下面的 ESP32 固件。

## 3.2 连接ESP32 USB（实际运行）

烧录ESP32 USB的固件，在`packages\coding-agent\examples\sketch_nov29a`下（选择`ESP32 Dev Module`烧录）。

连接ESP32 USB。固件不输出启动文本，串口建立后直接进入帧协议。

```PowerShell
$env:PI_SERIAL_PORT = "COM3" # 改为真实的串口
```

## 4. 启动串口版 Pi

打开第二个 PowerShell 窗口：

```powershell
$env:PI_SERIAL_BAUD = "921600"
$env:PI_SERIAL_TIMEOUT_MS = "300000"
$env:PI_RESPONSE_API_TRACE = "0"

cd C:\Users\chen\Desktop\pi\.artifacts\serial-build\windows-x64
.\pi.exe
```

## 5. 配置 ESP32 Wi-Fi

首次连接或更换网络时，在 Pi 中执行：

```text
/connect "WIFI_SSID" "WIFI_PASSWORD"
```

SSID 或密码包含空格时必须使用引号。凭据保存在 ESP32 NVS 中，重启后继续使用；该 NVS 数据未加密，能读取 ESP32 flash 的人也能读取密码。

查看当前连接状态或扫描附近网络：

```text
/status
/scan
```

## 6. 登录 DeepSeek

只有Deepseek是实际转发到串口的。

在 Pi 中执行：

```text
/login
```

然后：

1. 选择 `DeepSeek`。
2. 选择 API key 登录方式。
3. 粘贴 DeepSeek API key。
4. 执行 `/model`，选择 `deepseek/deepseek-flash`。
5. 开始vibe coding！
