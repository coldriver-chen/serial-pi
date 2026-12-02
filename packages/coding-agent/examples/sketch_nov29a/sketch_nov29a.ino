// ESP32 Arduino serial HTTP peer for the Pi serial transport.
// Board: ESP32 Dev Module.

#include <Arduino.h>
#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <Preferences.h>
#include <WiFi.h>
#include <vector>


const uint32_t SERIAL_BAUD = 921600;
const uint32_t SERIAL_RX_BUFFER_BYTES = 32768;
const uint32_t SERIAL_TX_BUFFER_BYTES = 8192;

const uint32_t WIFI_CONNECT_TIMEOUT_MS = 30000;
const uint16_t WIFI_SCAN_STATE_DELAY_MS = 100;
const uint16_t WIFI_SCAN_RETRY_DELAY_MS = 250;
const uint32_t WIFI_SCAN_COMPLETION_TIMEOUT_MS = 15000;
const size_t WIFI_SSID_MAX_BYTES = 32;
const size_t WIFI_PASSWORD_MAX_BYTES = 64;
const int WIFI_SCAN_RESULT_LIMIT = 64;
const int32_t HTTP_CONNECT_TIMEOUT_MS = 30000;
const uint16_t HTTP_IDLE_TIMEOUT_MS = 60000;
const uint32_t HTTP_BODY_IDLE_TIMEOUT_MS = 300000;
const uint32_t REQUEST_TIMEOUT_MS = 300000;
const size_t RESPONSE_READ_BUFFER_BYTES = 4096;

static NetworkClientSecure tlsClient;
static Preferences wifiPreferences;
static String wifiSsid;
static String wifiPassword;
static bool wifiConfigured = false;
static uint32_t wifiConnectionStartedAt = 0;


// Protocol constants shared with packages/coding-agent/src/core/serial-protocol.ts.
static const uint8_t PROTOCOL_VERSION = 2;
static const uint8_t SLIP_END = 0xC0;
static const uint8_t SLIP_ESC = 0xDB;
static const uint8_t SLIP_ESC_END = 0xDC;
static const uint8_t SLIP_ESC_ESC = 0xDD;

static const uint8_t REQUEST_HEAD = 1;
static const uint8_t REQUEST_DATA = 2;
static const uint8_t REQUEST_END = 3;
static const uint8_t RESPONSE_HEAD = 4;
static const uint8_t RESPONSE_DATA = 5;
static const uint8_t RESPONSE_END = 6;
static const uint8_t ERROR = 7;
static const uint8_t REQUEST_ACK = 8;

static const size_t HEADER_BYTES = 8;
static const size_t CRC_BYTES = 2;
static const size_t MAX_FRAME_DATA_BYTES = 8192;
static const size_t MAX_RECEIVE_FRAME_BYTES = HEADER_BYTES + MAX_FRAME_DATA_BYTES + CRC_BYTES;
static const size_t TX_FRAME_CAPACITY = (MAX_RECEIVE_FRAME_BYTES * 2) + 2;

static const uint16_t CRC16_TABLE[16] = {
  0x0000, 0x1021, 0x2042, 0x3063, 0x4084, 0x50A5, 0x60C6, 0x70E7,
  0x8108, 0x9129, 0xA14A, 0xB16B, 0xC18C, 0xD1AD, 0xE1CE, 0xF1EF,
};

static uint8_t txFrameBuffer[TX_FRAME_CAPACITY];
static uint8_t responseReadBuffer[RESPONSE_READ_BUFFER_BYTES];


struct Frame {
  uint8_t kind = 0;
  uint16_t requestId = 0;
  uint32_t sequence = 0;
  std::vector<uint8_t> data;
};


struct RequestHeader {
  String name;
  String value;
};


struct RequestMetadata {
  String method;
  String url;
  std::vector<RequestHeader> headers;
};


class BodyBuffer {
 public:
  ~BodyBuffer() {
    release();
  }

  uint8_t *data() {
    return data_;
  }

  size_t size() const {
    return size_;
  }

  bool append(const uint8_t *chunk, size_t length) {
    if (length == 0) {
      return true;
    }
    if (length > static_cast<size_t>(-1) - size_) {
      return false;
    }

    const size_t required = size_ + length;
    if (required > capacity_ && !grow(required)) {
      return false;
    }

    memcpy(data_ + size_, chunk, length);
    size_ += length;
    return true;
  }

  void release() {
    free(data_);
    data_ = nullptr;
    size_ = 0;
    capacity_ = 0;
  }

 private:
  bool grow(size_t required) {
    size_t newCapacity = capacity_ < 16384 ? 16384 : capacity_;
    while (newCapacity < required) {
      if (newCapacity > static_cast<size_t>(-1) / 2) {
        newCapacity = required;
        break;
      }
      newCapacity *= 2;
    }

    uint8_t *newData = static_cast<uint8_t *>(realloc(data_, newCapacity));
    if (newData == nullptr) {
      return false;
    }
    data_ = newData;
    capacity_ = newCapacity;
    return true;
  }

  uint8_t *data_ = nullptr;
  size_t size_ = 0;
  size_t capacity_ = 0;
};


uint16_t crc16Update(uint16_t crc, uint8_t byte) {
  crc = (crc << 4) ^ CRC16_TABLE[((crc >> 12) ^ (byte >> 4)) & 0x0F];
  crc = (crc << 4) ^ CRC16_TABLE[((crc >> 12) ^ (byte & 0x0F)) & 0x0F];
  return crc;
}


class FrameDecoder {
 public:
  bool push(uint8_t byte) {
    if (escaped_) {
      escaped_ = false;
      if (byte == SLIP_ESC_END) {
        append(SLIP_END);
      } else if (byte == SLIP_ESC_ESC) {
        append(SLIP_ESC);
      } else {
        discardFrame();
      }
      return false;
    }

    if (byte == SLIP_END) {
      if (!discarding_ && frame_.size() >= HEADER_BYTES + CRC_BYTES) {
        finishFrame();
      }
      if (!complete_) {
        resetFrame();
      }
      inFrame_ = true;
      return complete_;
    }

    if (!inFrame_) {
      return false;
    }
    if (byte == SLIP_ESC) {
      escaped_ = true;
    } else {
      append(byte);
    }
    return false;
  }

  bool take(Frame &out) {
    if (!complete_) {
      return false;
    }

    out.kind = pendingKind_;
    out.requestId = pendingRequestId_;
    out.sequence = pendingSequence_;
    out.data.assign(frame_.begin() + HEADER_BYTES, frame_.end() - CRC_BYTES);
    resetFrame();
    return true;
  }

 private:
  void append(uint8_t byte) {
    if (discarding_) {
      return;
    }
    if (frame_.size() >= MAX_RECEIVE_FRAME_BYTES) {
      discardFrame();
      return;
    }

    frame_.push_back(byte);
    if (crcDelay0_ < 0) {
      crcDelay0_ = byte;
    } else if (crcDelay1_ < 0) {
      crcDelay1_ = byte;
    } else {
      crc_ = crc16Update(crc_, static_cast<uint8_t>(crcDelay0_));
      crcDelay0_ = crcDelay1_;
      crcDelay1_ = byte;
    }
  }

  void finishFrame() {
    const uint16_t expectedCrc =
        (static_cast<uint16_t>(frame_[frame_.size() - 2]) << 8) | frame_[frame_.size() - 1];
    if (frame_[0] != PROTOCOL_VERSION || crc_ != expectedCrc) {
      return;
    }

    const uint8_t kind = frame_[1];
    if (kind < REQUEST_HEAD || kind > REQUEST_ACK) {
      return;
    }

    pendingKind_ = kind;
    pendingRequestId_ = (static_cast<uint16_t>(frame_[2]) << 8) | frame_[3];
    pendingSequence_ = (static_cast<uint32_t>(frame_[4]) << 24) | (static_cast<uint32_t>(frame_[5]) << 16) |
                       (static_cast<uint32_t>(frame_[6]) << 8) | frame_[7];
    complete_ = true;
  }

  void discardFrame() {
    frame_.clear();
    crc_ = 0xFFFF;
    crcDelay0_ = -1;
    crcDelay1_ = -1;
    discarding_ = true;
  }

  void resetFrame() {
    frame_.clear();
    crc_ = 0xFFFF;
    crcDelay0_ = -1;
    crcDelay1_ = -1;
    discarding_ = false;
    complete_ = false;
  }

  std::vector<uint8_t> frame_;
  bool inFrame_ = false;
  bool escaped_ = false;
  bool discarding_ = false;
  bool complete_ = false;
  uint16_t crc_ = 0xFFFF;
  int crcDelay0_ = -1;
  int crcDelay1_ = -1;
  uint8_t pendingKind_ = 0;
  uint16_t pendingRequestId_ = 0;
  uint32_t pendingSequence_ = 0;
};


static FrameDecoder decoder;
static Frame responseFrame;
static BodyBuffer requestBody;


size_t writeSerial(const uint8_t *data, size_t length) {
  size_t written = 0;
  while (written < length) {
    const size_t result = Serial.write(data + written, length - written);
    if (result == 0) {
      delay(1);
      continue;
    }
    written += result;
  }
  return written;
}


void appendEscaped(uint8_t byte, size_t &offset) {
  if (byte == SLIP_END) {
    txFrameBuffer[offset++] = SLIP_ESC;
    txFrameBuffer[offset++] = SLIP_ESC_END;
  } else if (byte == SLIP_ESC) {
    txFrameBuffer[offset++] = SLIP_ESC;
    txFrameBuffer[offset++] = SLIP_ESC_ESC;
  } else {
    txFrameBuffer[offset++] = byte;
  }
}


bool sendFrame(uint8_t kind, uint16_t requestId, uint32_t sequence, const uint8_t *data, size_t length) {
  if (length > MAX_FRAME_DATA_BYTES) {
    return false;
  }

  uint8_t header[HEADER_BYTES] = {
    PROTOCOL_VERSION,
    kind,
    static_cast<uint8_t>(requestId >> 8),
    static_cast<uint8_t>(requestId),
    static_cast<uint8_t>(sequence >> 24),
    static_cast<uint8_t>(sequence >> 16),
    static_cast<uint8_t>(sequence >> 8),
    static_cast<uint8_t>(sequence),
  };

  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < HEADER_BYTES; i++) {
    crc = crc16Update(crc, header[i]);
  }
  for (size_t i = 0; i < length; i++) {
    crc = crc16Update(crc, data[i]);
  }

  size_t offset = 0;
  txFrameBuffer[offset++] = SLIP_END;
  for (size_t i = 0; i < HEADER_BYTES; i++) {
    appendEscaped(header[i], offset);
  }
  for (size_t i = 0; i < length; i++) {
    appendEscaped(data[i], offset);
  }
  appendEscaped(static_cast<uint8_t>(crc >> 8), offset);
  appendEscaped(static_cast<uint8_t>(crc), offset);
  txFrameBuffer[offset++] = SLIP_END;

  return writeSerial(txFrameBuffer, offset) == offset;
}


bool sendError(uint16_t requestId, const String &message) {
  const size_t length = min(message.length(), MAX_FRAME_DATA_BYTES);
  return sendFrame(ERROR, requestId, 0, reinterpret_cast<const uint8_t *>(message.c_str()), length);
}


bool sendControlResponse(uint16_t requestId, const String &body) {
  const String head = F("{\"status\":200,\"statusText\":\"OK\",\"headers\":{\"Content-Type\":\"application/json\"}}");
  if (!sendFrame(RESPONSE_HEAD, requestId, 0, reinterpret_cast<const uint8_t *>(head.c_str()), head.length())) {
    return false;
  }

  uint32_t sequence = 0;
  size_t offset = 0;
  while (offset < body.length()) {
    const size_t chunkSize = min(body.length() - offset, MAX_FRAME_DATA_BYTES);
    if (!sendFrame(RESPONSE_DATA, requestId, sequence, reinterpret_cast<const uint8_t *>(body.c_str()) + offset,
                   chunkSize)) {
      return false;
    }
    sequence++;
    offset += chunkSize;
  }
  return sendFrame(RESPONSE_END, requestId, sequence, nullptr, 0);
}


bool readNextFrame(Frame &out, uint32_t timeoutMs = REQUEST_TIMEOUT_MS) {
  const uint32_t startedAt = millis();
  while (millis() - startedAt < timeoutMs) {
    if (decoder.take(out)) {
      return true;
    }
    if (Serial.available() > 0) {
      const int value = Serial.read();
      if (value >= 0) {
        decoder.push(static_cast<uint8_t>(value));
      }
    } else {
      delay(1);
    }
  }
  return decoder.take(out);
}


bool readRequestFrame(Frame &out, uint16_t requestId, uint32_t timeoutMs = REQUEST_TIMEOUT_MS) {
  const uint32_t startedAt = millis();
  while (millis() - startedAt < timeoutMs) {
    const uint32_t elapsed = millis() - startedAt;
    if (!readNextFrame(out, timeoutMs - elapsed)) {
      return false;
    }
    if (out.requestId == requestId) {
      return true;
    }
  }
  return false;
}


void loadWifiCredentials() {
  wifiPreferences.begin("pi_wifi", true);
  wifiSsid = wifiPreferences.getString("ssid", "");
  wifiPassword = wifiPreferences.getString("password", "");
  wifiPreferences.end();
  wifiConfigured = wifiSsid.length() > 0;
}


void saveWifiCredentials(const String &ssid, const String &password) {
  wifiPreferences.begin("pi_wifi", false);
  wifiPreferences.putString("ssid", ssid);
  wifiPreferences.putString("password", password);
  wifiPreferences.end();
  wifiSsid = ssid;
  wifiPassword = password;
  wifiConfigured = true;
}


void startWifiConnection() {
  if (!wifiConfigured) {
    return;
  }
  WiFi.disconnect(false, false);
  WiFi.begin(wifiSsid.c_str(), wifiPassword.c_str());
  wifiConnectionStartedAt = millis();
}


bool waitForWifiConnection() {
  const uint32_t elapsed = millis() - wifiConnectionStartedAt;
  if (elapsed >= WIFI_CONNECT_TIMEOUT_MS) {
    return WiFi.status() == WL_CONNECTED;
  }

  while (WiFi.status() != WL_CONNECTED && millis() - wifiConnectionStartedAt < WIFI_CONNECT_TIMEOUT_MS) {
    delay(100);
  }
  return WiFi.status() == WL_CONNECTED;
}


bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }
  if (!wifiConfigured) {
    return false;
  }

  if (wifiConnectionStartedAt == 0 || millis() - wifiConnectionStartedAt >= WIFI_CONNECT_TIMEOUT_MS) {
    startWifiConnection();
  }
  return waitForWifiConnection();
}


bool connectWifi(const String &ssid, const String &password) {
  saveWifiCredentials(ssid, password);
  startWifiConnection();
  const bool connected = waitForWifiConnection();
  if (connected) {
    WiFi.setSleep(false);
  }
  return connected;
}


void appendJsonString(String &output, const String &value) {
  output += '"';
  for (size_t i = 0; i < value.length(); i++) {
    const uint8_t byte = static_cast<uint8_t>(value[i]);
    if (byte == '"' || byte == '\\') {
      output += '\\';
      output += static_cast<char>(byte);
    } else if (byte == '\b') {
      output += F("\\b");
    } else if (byte == '\f') {
      output += F("\\f");
    } else if (byte == '\n') {
      output += F("\\n");
    } else if (byte == '\r') {
      output += F("\\r");
    } else if (byte == '\t') {
      output += F("\\t");
    } else if (byte < 0x20) {
      char escaped[7];
      snprintf(escaped, sizeof(escaped), "\\u%04x", byte);
      output += escaped;
    } else {
      output += static_cast<char>(byte);
    }
  }
  output += '"';
}


const char *wifiStatusText() {
  switch (WiFi.status()) {
    case WL_IDLE_STATUS: return "idle";
    case WL_NO_SSID_AVAIL: return "no SSID available";
    case WL_SCAN_COMPLETED: return "scan completed";
    case WL_CONNECTED: return "connected";
    case WL_CONNECT_FAILED: return "connection failed";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED: return "disconnected";
    case WL_NO_SHIELD: return "unavailable";
    default: return "unknown";
  }
}


String buildWifiStatusJson() {
  String result;
  result.reserve(384);
  result += F("{\"configured\":");
  result += wifiConfigured ? F("true") : F("false");
  result += F(",\"connected\":");
  result += WiFi.status() == WL_CONNECTED ? F("true") : F("false");
  result += F(",\"status\":");
  appendJsonString(result, String(wifiStatusText()));

  if (wifiConfigured) {
    result += F(",\"ssid\":");
    appendJsonString(result, wifiSsid);
  }
  if (WiFi.status() == WL_CONNECTED) {
    result += F(",\"ip\":");
    appendJsonString(result, WiFi.localIP().toString());
    result += F(",\"rssi\":");
    result += WiFi.RSSI();
    result += F(",\"channel\":");
    result += WiFi.channel();
  }
  result += '}';
  return result;
}


int16_t scanWifiNetworks() {
  int16_t networkCount = WiFi.scanNetworks(false, true);
  if (networkCount == WIFI_SCAN_RUNNING) {
    const uint32_t startedAt = millis();
    while (networkCount == WIFI_SCAN_RUNNING && millis() - startedAt < WIFI_SCAN_COMPLETION_TIMEOUT_MS) {
      delay(50);
      networkCount = WiFi.scanComplete();
    }
  }
  return networkCount;
}


String buildWifiScanJson() {
  WiFi.mode(WIFI_STA);
  const bool wasConnected = WiFi.status() == WL_CONNECTED;
  bool interruptedConnection = false;

  // A station that is reconnecting can reject a scan with WIFI_SCAN_FAILED.
  WiFi.setAutoReconnect(false);
  if (!wasConnected) {
    WiFi.disconnect(false, false);
    delay(WIFI_SCAN_STATE_DELAY_MS);
  }

  int16_t networkCount = scanWifiNetworks();

  if (networkCount < 0) {
    delay(WIFI_SCAN_RETRY_DELAY_MS);
    if (wasConnected) {
      WiFi.disconnect(false, false);
      interruptedConnection = true;
      delay(WIFI_SCAN_STATE_DELAY_MS);
    }
    networkCount = scanWifiNetworks();
  }

  const int includedCount =
      networkCount > 0 ? min(static_cast<int>(networkCount), WIFI_SCAN_RESULT_LIMIT) : 0;

  String result;
  result.reserve(256 + (includedCount * 96));
  result += F("{\"networks\":[");
  for (int i = 0; i < includedCount; i++) {
    if (i > 0) {
      result += ',';
    }
    result += F("{\"ssid\":");
    appendJsonString(result, WiFi.SSID(i));
    result += F(",\"rssi\":");
    result += WiFi.RSSI(i);
    result += F(",\"channel\":");
    result += WiFi.channel(i);
    result += F(",\"secure\":");
    result += WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? F("false") : F("true");
    result += '}';
  }
  result += F("],\"truncated\":");
  result += networkCount > WIFI_SCAN_RESULT_LIMIT ? F("true") : F("false");
  if (networkCount < 0) {
    result += F(",\"error\":");
    appendJsonString(result, networkCount == WIFI_SCAN_RUNNING ? F("Wi-Fi scan timed out") : F("Wi-Fi scan failed"));
  }
  result += '}';

  WiFi.scanDelete();
  WiFi.setAutoReconnect(true);
  if (wifiConfigured && (!wasConnected || interruptedConnection)) {
    startWifiConnection();
  }
  return result;
}


const char *statusTextFor(int status) {
  switch (status) {
    case 200: return "OK";
    case 201: return "Created";
    case 202: return "Accepted";
    case 204: return "No Content";
    case 301: return "Moved Permanently";
    case 302: return "Found";
    case 304: return "Not Modified";
    case 307: return "Temporary Redirect";
    case 308: return "Permanent Redirect";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 408: return "Request Timeout";
    case 409: return "Conflict";
    case 413: return "Payload Too Large";
    case 422: return "Unprocessable Entity";
    case 429: return "Too Many Requests";
    case 500: return "Internal Server Error";
    case 502: return "Bad Gateway";
    case 503: return "Service Unavailable";
    case 504: return "Gateway Timeout";
    default: return "";
  }
}


String buildResponseHead(int status, HTTPClient &http) {
  String result;
  result.reserve(512);
  result += F("{\"status\":");
  result += status;
  result += F(",\"statusText\":");
  appendJsonString(result, String(statusTextFor(status)));
  result += F(",\"headers\":{");

  bool first = true;
  for (int i = 0; i < http.headers(); i++) {
    const String name = http.headerName(i);
    if (name.length() == 0) {
      continue;
    }
    if (!first) {
      result += ',';
    }
    first = false;
    appendJsonString(result, name);
    result += ':';
    appendJsonString(result, http.header(i));
  }

  result += F("}}");
  return result;
}


void skipJsonWhitespace(const String &text, size_t &position) {
  while (position < text.length()) {
    const char value = text[position];
    if (value != ' ' && value != '\t' && value != '\r' && value != '\n') {
      break;
    }
    position++;
  }
}


int jsonHexValue(char value) {
  if (value >= '0' && value <= '9') {
    return value - '0';
  }
  if (value >= 'a' && value <= 'f') {
    return value - 'a' + 10;
  }
  if (value >= 'A' && value <= 'F') {
    return value - 'A' + 10;
  }
  return -1;
}


bool parseJsonHex4(const String &text, size_t &position, uint32_t &value) {
  if (position + 4 > text.length()) {
    return false;
  }
  value = 0;
  for (size_t i = 0; i < 4; i++) {
    const int digit = jsonHexValue(text[position++]);
    if (digit < 0) {
      return false;
    }
    value = (value << 4) | static_cast<uint32_t>(digit);
  }
  return true;
}


void appendUtf8(String &output, uint32_t codePoint) {
  if (codePoint <= 0x7F) {
    output += static_cast<char>(codePoint);
  } else if (codePoint <= 0x7FF) {
    output += static_cast<char>(0xC0 | (codePoint >> 6));
    output += static_cast<char>(0x80 | (codePoint & 0x3F));
  } else if (codePoint <= 0xFFFF) {
    output += static_cast<char>(0xE0 | (codePoint >> 12));
    output += static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F));
    output += static_cast<char>(0x80 | (codePoint & 0x3F));
  } else {
    output += static_cast<char>(0xF0 | (codePoint >> 18));
    output += static_cast<char>(0x80 | ((codePoint >> 12) & 0x3F));
    output += static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F));
    output += static_cast<char>(0x80 | (codePoint & 0x3F));
  }
}


bool parseJsonString(const String &text, size_t &position, String &output) {
  if (position >= text.length() || text[position++] != '"') {
    return false;
  }

  while (position < text.length()) {
    const char value = text[position++];
    if (value == '"') {
      return true;
    }
    if (value != '\\') {
      if (static_cast<uint8_t>(value) < 0x20) {
        return false;
      }
      output += value;
      continue;
    }
    if (position >= text.length()) {
      return false;
    }

    const char escaped = text[position++];
    switch (escaped) {
      case '"': output += '"'; break;
      case '\\': output += '\\'; break;
      case '/': output += '/'; break;
      case 'b': output += '\b'; break;
      case 'f': output += '\f'; break;
      case 'n': output += '\n'; break;
      case 'r': output += '\r'; break;
      case 't': output += '\t'; break;
      case 'u': {
        uint32_t codePoint = 0;
        if (!parseJsonHex4(text, position, codePoint)) {
          return false;
        }
        if (codePoint >= 0xD800 && codePoint <= 0xDBFF && position + 6 <= text.length() &&
            text[position] == '\\' && text[position + 1] == 'u') {
          position += 2;
          uint32_t lowSurrogate = 0;
          if (!parseJsonHex4(text, position, lowSurrogate) || lowSurrogate < 0xDC00 || lowSurrogate > 0xDFFF) {
            return false;
          }
          codePoint = 0x10000 + ((codePoint - 0xD800) << 10) + (lowSurrogate - 0xDC00);
        }
        appendUtf8(output, codePoint);
        break;
      }
      default:
        return false;
    }
  }
  return false;
}


bool skipJsonString(const String &text, size_t &position) {
  String ignored;
  return parseJsonString(text, position, ignored);
}


bool skipJsonValue(const String &text, size_t &position) {
  skipJsonWhitespace(text, position);
  if (position >= text.length()) {
    return false;
  }

  const char first = text[position];
  if (first == '"') {
    return skipJsonString(text, position);
  }
  if (first == '{') {
    position++;
    skipJsonWhitespace(text, position);
    if (position < text.length() && text[position] == '}') {
      position++;
      return true;
    }
    while (position < text.length()) {
      if (!skipJsonString(text, position)) {
        return false;
      }
      skipJsonWhitespace(text, position);
      if (position >= text.length() || text[position++] != ':') {
        return false;
      }
      if (!skipJsonValue(text, position)) {
        return false;
      }
      skipJsonWhitespace(text, position);
      if (position < text.length() && text[position] == '}') {
        position++;
        return true;
      }
      if (position >= text.length() || text[position++] != ',') {
        return false;
      }
      skipJsonWhitespace(text, position);
    }
    return false;
  }
  if (first == '[') {
    position++;
    skipJsonWhitespace(text, position);
    if (position < text.length() && text[position] == ']') {
      position++;
      return true;
    }
    while (position < text.length()) {
      if (!skipJsonValue(text, position)) {
        return false;
      }
      skipJsonWhitespace(text, position);
      if (position < text.length() && text[position] == ']') {
        position++;
        return true;
      }
      if (position >= text.length() || text[position++] != ',') {
        return false;
      }
      skipJsonWhitespace(text, position);
    }
    return false;
  }

  const size_t startedAt = position;
  while (position < text.length()) {
    const char value = text[position];
    if (value == ',' || value == '}' || value == ']' || value == ' ' || value == '\t' || value == '\r' ||
        value == '\n') {
      break;
    }
    position++;
  }
  return position > startedAt;
}


bool parseHeaders(const String &text, size_t &position, std::vector<RequestHeader> &headers) {
  skipJsonWhitespace(text, position);
  if (position >= text.length() || text[position++] != '{') {
    return false;
  }
  skipJsonWhitespace(text, position);
  if (position < text.length() && text[position] == '}') {
    position++;
    return true;
  }

  while (position < text.length()) {
    RequestHeader header;
    if (!parseJsonString(text, position, header.name)) {
      return false;
    }
    skipJsonWhitespace(text, position);
    if (position >= text.length() || text[position++] != ':') {
      return false;
    }
    skipJsonWhitespace(text, position);
    if (!parseJsonString(text, position, header.value)) {
      return false;
    }
    headers.push_back(header);

    skipJsonWhitespace(text, position);
    if (position < text.length() && text[position] == '}') {
      position++;
      return true;
    }
    if (position >= text.length() || text[position++] != ',') {
      return false;
    }
    skipJsonWhitespace(text, position);
  }
  return false;
}


bool parseRequestMetadata(const String &text, RequestMetadata &metadata) {
  size_t position = 0;
  skipJsonWhitespace(text, position);
  if (position >= text.length() || text[position++] != '{') {
    return false;
  }
  skipJsonWhitespace(text, position);
  if (position < text.length() && text[position] == '}') {
    return false;
  }

  while (position < text.length()) {
    String key;
    if (!parseJsonString(text, position, key)) {
      return false;
    }
    skipJsonWhitespace(text, position);
    if (position >= text.length() || text[position++] != ':') {
      return false;
    }
    skipJsonWhitespace(text, position);

    bool parsed = false;
    if (key == "method") {
      parsed = parseJsonString(text, position, metadata.method);
    } else if (key == "url") {
      parsed = parseJsonString(text, position, metadata.url);
    } else if (key == "headers") {
      parsed = parseHeaders(text, position, metadata.headers);
    } else {
      parsed = skipJsonValue(text, position);
    }
    if (!parsed) {
      return false;
    }

    skipJsonWhitespace(text, position);
    if (position < text.length() && text[position] == '}') {
      position++;
      break;
    }
    if (position >= text.length() || text[position++] != ',') {
      return false;
    }
    skipJsonWhitespace(text, position);
  }

  skipJsonWhitespace(text, position);
  return position == text.length() && metadata.method.length() > 0 && metadata.url.length() > 0;
}


bool parseWifiCredentials(const String &text, String &ssid, String &password) {
  size_t position = 0;
  bool hasSsid = false;
  bool hasPassword = false;

  skipJsonWhitespace(text, position);
  if (position >= text.length() || text[position++] != '{') {
    return false;
  }
  skipJsonWhitespace(text, position);
  if (position < text.length() && text[position] == '}') {
    return false;
  }

  while (position < text.length()) {
    String key;
    if (!parseJsonString(text, position, key)) {
      return false;
    }
    skipJsonWhitespace(text, position);
    if (position >= text.length() || text[position++] != ':') {
      return false;
    }
    skipJsonWhitespace(text, position);

    bool parsed = false;
    if (key == "ssid") {
      parsed = parseJsonString(text, position, ssid);
      hasSsid = parsed;
    } else if (key == "password") {
      parsed = parseJsonString(text, position, password);
      hasPassword = parsed;
    } else {
      parsed = skipJsonValue(text, position);
    }
    if (!parsed) {
      return false;
    }

    skipJsonWhitespace(text, position);
    if (position < text.length() && text[position] == '}') {
      position++;
      break;
    }
    if (position >= text.length() || text[position++] != ',') {
      return false;
    }
    skipJsonWhitespace(text, position);
  }

  skipJsonWhitespace(text, position);
  return position == text.length() && hasSsid && hasPassword && ssid.length() > 0 &&
         ssid.length() <= WIFI_SSID_MAX_BYTES && password.length() <= WIFI_PASSWORD_MAX_BYTES;
}


class SerialFrameStream : public Stream {
 public:
  void begin(uint16_t requestId) {
    requestId_ = requestId;
    sequence_ = 0;
  }

  uint32_t sequence() const {
    return sequence_;
  }

  int available() override {
    return 0;
  }

  int read() override {
    return -1;
  }

  int peek() override {
    return -1;
  }

  void flush() override {
    Serial.flush();
  }

  size_t write(uint8_t byte) override {
    return write(&byte, 1);
  }

  size_t write(const uint8_t *buffer, size_t size) override {
    size_t offset = 0;
    while (offset < size) {
      const size_t chunkSize = min(size - offset, MAX_FRAME_DATA_BYTES);
      if (!sendFrame(RESPONSE_DATA, requestId_, sequence_, buffer + offset, chunkSize)) {
        setWriteError();
        return offset;
      }
      sequence_++;
      offset += chunkSize;
    }
    return size;
  }

  using Print::write;

 private:
  uint16_t requestId_ = 0;
  uint32_t sequence_ = 0;
};


static SerialFrameStream responseStream;


bool responseIsChunked(HTTPClient &http) {
  for (int i = 0; i < http.headers(); i++) {
    if (http.headerName(i).equalsIgnoreCase("Transfer-Encoding")) {
      String value = http.header(i);
      value.toLowerCase();
      if (value.indexOf("chunked") >= 0) {
        return true;
      }
    }
  }
  return false;
}


bool waitForNetworkData(NetworkClient *client, uint32_t &lastDataAt) {
  while (true) {
    const int available = client->available();
    if (available > 0) {
      return true;
    }
    if (available < 0 || !client->connected()) {
      return false;
    }
    if (millis() - lastDataAt >= HTTP_BODY_IDLE_TIMEOUT_MS) {
      return false;
    }
    delay(1);
  }
}


bool readNetworkByte(NetworkClient *client, uint32_t &lastDataAt, uint8_t &value) {
  if (!waitForNetworkData(client, lastDataAt)) {
    return false;
  }
  const int readValue = client->read();
  if (readValue < 0) {
    return false;
  }
  value = static_cast<uint8_t>(readValue);
  lastDataAt = millis();
  return true;
}


int readNetworkBodyBlock(
    NetworkClient *client,
    uint32_t &lastDataAt,
    size_t maximum,
    size_t &expectedRemaining) {
  if (!waitForNetworkData(client, lastDataAt)) {
    return millis() - lastDataAt >= HTTP_BODY_IDLE_TIMEOUT_MS ? HTTPC_ERROR_READ_TIMEOUT
                                                               : HTTPC_ERROR_CONNECTION_LOST;
  }

  const int available = client->available();
  size_t count = min(static_cast<size_t>(available), maximum);
  if (expectedRemaining != static_cast<size_t>(-1)) {
    count = min(count, expectedRemaining);
  }
  if (count == 0) {
    return 0;
  }

  const int received = client->read(responseReadBuffer, count);
  if (received <= 0) {
    return HTTPC_ERROR_CONNECTION_LOST;
  }
  lastDataAt = millis();
  if (expectedRemaining != static_cast<size_t>(-1)) {
    expectedRemaining -= static_cast<size_t>(received);
  }
  if (responseStream.write(responseReadBuffer, received) != static_cast<size_t>(received)) {
    return HTTPC_ERROR_STREAM_WRITE;
  }
  return received;
}


bool readChunkLine(NetworkClient *client, uint32_t &lastDataAt, String &line) {
  line = "";
  while (line.length() < 256) {
    uint8_t value = 0;
    if (!readNetworkByte(client, lastDataAt, value)) {
      return false;
    }
    if (value == '\n') {
      if (line.endsWith("\r")) {
        line.remove(line.length() - 1);
      }
      return true;
    }
    line += static_cast<char>(value);
  }
  return false;
}


int streamChunkedResponse(NetworkClient *client) {
  uint32_t lastDataAt = millis();
  int total = 0;

  while (true) {
    String chunkLine;
    if (!readChunkLine(client, lastDataAt, chunkLine)) {
      return millis() - lastDataAt >= HTTP_BODY_IDLE_TIMEOUT_MS ? HTTPC_ERROR_READ_TIMEOUT
                                                                : HTTPC_ERROR_CONNECTION_LOST;
    }

    const int extension = chunkLine.indexOf(';');
    if (extension >= 0) {
      chunkLine.remove(extension);
    }
    chunkLine.trim();
    if (chunkLine.length() == 0) {
      return HTTPC_ERROR_READ_TIMEOUT;
    }

    char *end = nullptr;
    const unsigned long chunkSize = strtoul(chunkLine.c_str(), &end, 16);
    if (end == chunkLine.c_str() || *end != '\0') {
      return HTTPC_ERROR_ENCODING;
    }
    if (chunkSize == 0) {
      while (true) {
        String trailer;
        if (!readChunkLine(client, lastDataAt, trailer)) {
          return HTTPC_ERROR_CONNECTION_LOST;
        }
        if (trailer.length() == 0) {
          return total;
        }
      }
    }

    size_t remaining = chunkSize;
    while (remaining > 0) {
      const int result =
          readNetworkBodyBlock(client, lastDataAt, min(remaining, RESPONSE_READ_BUFFER_BYTES), remaining);
      if (result < 0) {
        return result;
      }
      total += result;
    }

    uint8_t carriageReturn = 0;
    uint8_t lineFeed = 0;
    if (!readNetworkByte(client, lastDataAt, carriageReturn) ||
        !readNetworkByte(client, lastDataAt, lineFeed) || carriageReturn != '\r' || lineFeed != '\n') {
      return HTTPC_ERROR_ENCODING;
    }
  }
}


int streamIdentityResponse(NetworkClient *client, int contentLength) {
  uint32_t lastDataAt = millis();
  size_t remaining = contentLength >= 0 ? static_cast<size_t>(contentLength) : static_cast<size_t>(-1);
  int total = 0;

  while (remaining != 0) {
    if (remaining == static_cast<size_t>(-1) && client->available() <= 0 && !client->connected()) {
      return total;
    }
    const int result =
        readNetworkBodyBlock(client, lastDataAt, RESPONSE_READ_BUFFER_BYTES, remaining);
    if (result < 0) {
      if (result == HTTPC_ERROR_CONNECTION_LOST && remaining == static_cast<size_t>(-1)) {
        return total;
      }
      return result;
    }
    total += result;
  }
  return total;
}


int streamHttpResponse(HTTPClient &http, bool chunked) {
  NetworkClient *client = http.getStreamPtr();
  if (client == nullptr) {
    return HTTPC_ERROR_NOT_CONNECTED;
  }
  return chunked ? streamChunkedResponse(client) : streamIdentityResponse(client, http.getSize());
}


String httpErrorText(int error) {
  if (error == HTTPC_ERROR_READ_TIMEOUT) {
    return F("HTTP response idle timeout");
  }
  return HTTPClient::errorToString(error);
}


bool handleWifiControlRequest(uint16_t requestId, const RequestMetadata &metadata) {
  static const char WIFI_URL_PREFIX[] = "pi-serial://wifi/";
  if (!metadata.url.startsWith(WIFI_URL_PREFIX)) {
    return false;
  }

  const String command = metadata.url.substring(sizeof(WIFI_URL_PREFIX) - 1);
  if (command == "status") {
    if (metadata.method != "GET") {
      sendError(requestId, F("Wi-Fi status requires GET"));
      return true;
    }
    sendControlResponse(requestId, buildWifiStatusJson());
    return true;
  }

  if (command == "scan") {
    if (metadata.method != "GET") {
      sendError(requestId, F("Wi-Fi scan requires GET"));
      return true;
    }
    sendControlResponse(requestId, buildWifiScanJson());
    return true;
  }

  if (command == "connect") {
    if (metadata.method != "POST") {
      sendError(requestId, F("Wi-Fi connect requires POST"));
      return true;
    }
    String ssid;
    String password;
    const String body =
        requestBody.size() > 0
            ? String(reinterpret_cast<const char *>(requestBody.data()), requestBody.size())
            : String();
    if (!parseWifiCredentials(body, ssid, password)) {
      sendError(requestId, F("invalid Wi-Fi credentials"));
      return true;
    }
    connectWifi(ssid, password);
    sendControlResponse(requestId, buildWifiStatusJson());
    return true;
  }

  sendError(requestId, F("unknown Wi-Fi command"));
  return true;
}


bool handleRequest(uint16_t requestId, const Frame &headFrame) {
  String metadataText(reinterpret_cast<const char *>(headFrame.data.data()), headFrame.data.size());

  RequestMetadata metadata;
  if (!parseRequestMetadata(metadataText, metadata)) {
    sendError(requestId, F("invalid request metadata"));
    return false;
  }
  if (handleWifiControlRequest(requestId, metadata)) {
    requestBody.release();
    return true;
  }
  if (!ensureWifi()) {
    sendError(requestId, F("Wi-Fi is not connected; use /connect to configure it"));
    requestBody.release();
    return false;
  }

  HTTPClient http;
  http.setReuse(false);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_IDLE_TIMEOUT_MS);
  http.collectAllHeaders(true);
  if (!http.begin(tlsClient, metadata.url)) {
    sendError(requestId, F("HTTP URL or TLS setup failed"));
    return false;
  }

  for (const RequestHeader &header : metadata.headers) {
    http.addHeader(header.name, header.value);
  }

  uint8_t *payload = requestBody.size() > 0 ? requestBody.data() : nullptr;
  const int status = http.sendRequest(metadata.method.c_str(), payload, requestBody.size());
  requestBody.release();
  if (status < 0) {
    sendError(requestId, httpErrorText(status));
    http.end();
    return false;
  }

  const String responseHead = buildResponseHead(status, http);
  if (!sendFrame(RESPONSE_HEAD, requestId, 0, reinterpret_cast<const uint8_t *>(responseHead.c_str()),
                 responseHead.length())) {
    http.end();
    return false;
  }

  responseStream.begin(requestId);
  int bodyResult = 0;
  if (metadata.method != "HEAD" && status != 204 && status != 304) {
    bodyResult = streamHttpResponse(http, responseIsChunked(http));
  }

  if (bodyResult < 0) {
    sendError(requestId, httpErrorText(bodyResult));
    http.end();
    return false;
  }

  const bool ended = sendFrame(RESPONSE_END, requestId, responseStream.sequence(), nullptr, 0);
  http.end();
  return ended;
}


void setup() {
  Serial.setRxBufferSize(SERIAL_RX_BUFFER_BYTES);
  Serial.setTxBufferSize(SERIAL_TX_BUFFER_BYTES);
  Serial.begin(SERIAL_BAUD, SERIAL_8N1);

  tlsClient.useBuiltinCACertBundle();
  tlsClient.setHandshakeTimeout(30);

  loadWifiCredentials();
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);
  WiFi.setSleep(false);
  if (wifiConfigured) {
    startWifiConnection();
  }
}


void loop() {
  Frame headFrame;
  while (true) {
    if (!readNextFrame(headFrame)) {
      continue;
    }
    if (headFrame.kind == REQUEST_HEAD) {
      break;
    }
  }

  if (!sendFrame(REQUEST_ACK, headFrame.requestId, headFrame.sequence, nullptr, 0)) {
    return;
  }

  requestBody.release();
  while (true) {
    if (!readRequestFrame(responseFrame, headFrame.requestId)) {
      sendError(headFrame.requestId, F("serial frame timeout"));
      return;
    }
    if (responseFrame.kind == REQUEST_DATA) {
      if (!requestBody.append(responseFrame.data.data(), responseFrame.data.size())) {
        sendError(headFrame.requestId, F("request body exceeds available memory"));
        requestBody.release();
        return;
      }
    } else if (responseFrame.kind == REQUEST_END) {
      if (!sendFrame(REQUEST_ACK, headFrame.requestId, responseFrame.sequence, nullptr, 0)) {
        return;
      }
      break;
    } else {
      sendError(headFrame.requestId, F("unexpected frame before request end"));
      return;
    }
    if (!sendFrame(REQUEST_ACK, headFrame.requestId, responseFrame.sequence, nullptr, 0)) {
      return;
    }
  }

  handleRequest(headFrame.requestId, headFrame);
  requestBody.release();
}
