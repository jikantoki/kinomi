// Kinomi Win32ヘルパー: GUI代理操作の実行部。
// stdin/stdout の JSON Lines プロトコルで Kinomi 本体（src/gui.js）とやり取りする。
//   要求: {"id":1,"cmd":"click","args":{"x":100,"y":200,"button":"left","expectTitle":"メモ帳"}}
//   応答: {"id":1,"ok":true,"result":{...}} / {"id":1,"ok":false,"error":"...","code":"..."}
// コマンド: ping / foreground / screenshot / move / click / type / key / scroll / alarm
// 入力系は expectTitle 指定時、前面ウィンドウのタイトルが部分一致しないと入力せずエラー。
// 外部依存なし（Win32 API + WIC のみ）。ビルドは build.ps1 参照。

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX

#include <windows.h>
#include <wincodec.h>

#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "windowscodecs.lib")

namespace {

// ---------- 文字コード変換 ----------

std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w((size_t)n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n);
  return w;
}

std::string wideToUtf8(const std::wstring& w) {
  if (w.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s((size_t)n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
  return s;
}

void appendUtf8(std::string& out, uint32_t cp) {
  if (cp < 0x80) {
    out += (char)cp;
  } else if (cp < 0x800) {
    out += (char)(0xC0 | (cp >> 6));
    out += (char)(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    out += (char)(0xE0 | (cp >> 12));
    out += (char)(0x80 | ((cp >> 6) & 0x3F));
    out += (char)(0x80 | (cp & 0x3F));
  } else {
    out += (char)(0xF0 | (cp >> 18));
    out += (char)(0x80 | ((cp >> 12) & 0x3F));
    out += (char)(0x80 | ((cp >> 6) & 0x3F));
    out += (char)(0x80 | (cp & 0x3F));
  }
}

// ---------- 最小JSONパーサー ----------

struct Value {
  enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
  bool boolean = false;
  double num = 0;
  std::string str;
  std::vector<Value> arr;
  std::vector<std::pair<std::string, Value>> obj;

  const Value* find(const std::string& key) const {
    if (type != Obj) return nullptr;
    for (const auto& kv : obj) {
      if (kv.first == key) return &kv.second;
    }
    return nullptr;
  }
  std::string getStr(const std::string& key, const std::string& fallback = "") const {
    const Value* v = find(key);
    return (v && v->type == Str) ? v->str : fallback;
  }
  double getNum(const std::string& key, double fallback = 0) const {
    const Value* v = find(key);
    return (v && v->type == Num) ? v->num : fallback;
  }
  bool getBool(const std::string& key, bool fallback = false) const {
    const Value* v = find(key);
    return (v && v->type == Bool) ? v->boolean : fallback;
  }
};

struct Parser {
  const char* p;
  const char* end;
  bool ok = true;

  void skipWs() {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
  }
  bool consume(char c) {
    skipWs();
    if (p < end && *p == c) { p++; return true; }
    return false;
  }
  uint32_t parseHex4() {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
      if (p >= end) { ok = false; return 0; }
      char c = *p++;
      v <<= 4;
      if (c >= '0' && c <= '9') v |= (uint32_t)(c - '0');
      else if (c >= 'a' && c <= 'f') v |= (uint32_t)(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') v |= (uint32_t)(c - 'A' + 10);
      else { ok = false; return 0; }
    }
    return v;
  }
  std::string parseString() {
    std::string out;
    if (!consume('"')) { ok = false; return out; }
    while (p < end && *p != '"') {
      char c = *p++;
      if (c == '\\') {
        if (p >= end) { ok = false; break; }
        char e = *p++;
        switch (e) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            uint32_t cp = parseHex4();
            if (cp >= 0xD800 && cp <= 0xDBFF && p + 1 < end && p[0] == '\\' && p[1] == 'u') {
              p += 2;
              uint32_t lo = parseHex4();
              if (lo >= 0xDC00 && lo <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
              } else {
                appendUtf8(out, cp);
                cp = lo;
              }
            }
            appendUtf8(out, cp);
            break;
          }
          default: ok = false; break;
        }
      } else {
        out += c;
      }
    }
    if (p < end && *p == '"') p++; else ok = false;
    return out;
  }
  Value parseValue() {
    Value v;
    skipWs();
    if (p >= end) { ok = false; return v; }
    char c = *p;
    if (c == '{') {
      p++;
      v.type = Value::Obj;
      if (consume('}')) return v;
      while (true) {
        std::string key = parseString();
        if (!consume(':')) { ok = false; return v; }
        Value val = parseValue();
        v.obj.emplace_back(std::move(key), std::move(val));
        if (consume(',')) continue;
        if (consume('}')) break;
        ok = false;
        return v;
      }
      return v;
    }
    if (c == '[') {
      p++;
      v.type = Value::Arr;
      if (consume(']')) return v;
      while (true) {
        v.arr.push_back(parseValue());
        if (consume(',')) continue;
        if (consume(']')) break;
        ok = false;
        return v;
      }
      return v;
    }
    if (c == '"') {
      v.type = Value::Str;
      v.str = parseString();
      return v;
    }
    if (strncmp(p, "true", 4) == 0 && p + 4 <= end) {
      p += 4; v.type = Value::Bool; v.boolean = true; return v;
    }
    if (strncmp(p, "false", 5) == 0 && p + 5 <= end) {
      p += 5; v.type = Value::Bool; v.boolean = false; return v;
    }
    if (strncmp(p, "null", 4) == 0 && p + 4 <= end) {
      p += 4; v.type = Value::Null; return v;
    }
    char* numEnd = nullptr;
    v.num = strtod(p, &numEnd);
    if (numEnd == p) { ok = false; return v; }
    p = numEnd;
    v.type = Value::Num;
    return v;
  }
};

// ---------- JSON出力 ----------

std::string jsonEscape(const std::string& s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += (char)c;
        }
    }
  }
  out += '"';
  return out;
}

void sendLine(const std::string& line) {
  std::cout << line << "\n";
  std::cout.flush();
}

void sendOk(long long id, const std::string& resultJson) {
  sendLine("{\"id\":" + std::to_string(id) + ",\"ok\":true,\"result\":" + resultJson + "}");
}

void sendError(long long id, const std::string& code, const std::string& message) {
  sendLine("{\"id\":" + std::to_string(id) + ",\"ok\":false,\"code\":" + jsonEscape(code) +
           ",\"error\":" + jsonEscape(message) + "}");
}

std::string base64Encode(const std::vector<unsigned char>& data) {
  static const char* table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((data.size() + 2) / 3) * 4);
  for (size_t i = 0; i < data.size(); i += 3) {
    uint32_t v = (uint32_t)data[i] << 16;
    int remain = (int)(data.size() - i);
    if (remain > 1) v |= (uint32_t)data[i + 1] << 8;
    if (remain > 2) v |= data[i + 2];
    out += table[(v >> 18) & 63];
    out += table[(v >> 12) & 63];
    out += remain > 1 ? table[(v >> 6) & 63] : '=';
    out += remain > 2 ? table[v & 63] : '=';
  }
  return out;
}

// ---------- 前面ウィンドウ ----------

struct ForegroundInfo {
  std::wstring title;
  std::wstring className;
  std::wstring process;
  DWORD pid = 0;
};

ForegroundInfo getForeground() {
  ForegroundInfo info;
  HWND hwnd = GetForegroundWindow();
  if (!hwnd) return info;
  wchar_t buf[1024];
  int n = GetWindowTextW(hwnd, buf, (int)(sizeof(buf) / sizeof(buf[0])));
  if (n > 0) info.title.assign(buf, (size_t)n);
  n = GetClassNameW(hwnd, buf, (int)(sizeof(buf) / sizeof(buf[0])));
  if (n > 0) info.className.assign(buf, (size_t)n);
  GetWindowThreadProcessId(hwnd, &info.pid);
  if (info.pid) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, info.pid);
    if (proc) {
      wchar_t path[MAX_PATH];
      DWORD size = MAX_PATH;
      if (QueryFullProcessImageNameW(proc, 0, path, &size)) {
        std::wstring full(path, size);
        size_t pos = full.find_last_of(L"\\/");
        info.process = (pos == std::wstring::npos) ? full : full.substr(pos + 1);
      }
      CloseHandle(proc);
    }
  }
  return info;
}

std::string foregroundJson(const ForegroundInfo& info) {
  return "{\"title\":" + jsonEscape(wideToUtf8(info.title)) +
         ",\"className\":" + jsonEscape(wideToUtf8(info.className)) +
         ",\"process\":" + jsonEscape(wideToUtf8(info.process)) +
         ",\"pid\":" + std::to_string(info.pid) + "}";
}

// expectTitle が指定されていて前面タイトルに含まれなければ false（入力禁止）。
bool checkExpectTitle(const Value& args, std::string& errMessage) {
  std::string expect = args.getStr("expectTitle");
  if (expect.empty()) return true;
  ForegroundInfo info = getForeground();
  if (info.title.find(utf8ToWide(expect)) == std::wstring::npos) {
    errMessage = "前面ウィンドウが想定と違います（想定: 「" + expect + "」を含む / 実際: 「" +
                 wideToUtf8(info.title) + "」）。入力を中止しました";
    return false;
  }
  return true;
}

// ---------- 入力（SendInput） ----------

bool sendInputs(std::vector<INPUT>& inputs) {
  if (inputs.empty()) return true;
  UINT sent = SendInput((UINT)inputs.size(), inputs.data(), sizeof(INPUT));
  return sent == inputs.size();
}

// 仮想画面全体を 0..65535 に正規化した絶対座標へ変換。
void toAbsolute(int x, int y, LONG& ax, LONG& ay) {
  int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (vw <= 1) vw = 2;
  if (vh <= 1) vh = 2;
  ax = (LONG)((x - vx) * 65535.0 / (vw - 1) + 0.5);
  ay = (LONG)((y - vy) * 65535.0 / (vh - 1) + 0.5);
}

INPUT mouseInput(DWORD flags, int x, int y, DWORD mouseData = 0) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  toAbsolute(x, y, in.mi.dx, in.mi.dy);
  in.mi.dwFlags = flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  in.mi.mouseData = mouseData;
  return in;
}

bool doMove(int x, int y) {
  std::vector<INPUT> inputs{mouseInput(MOUSEEVENTF_MOVE, x, y)};
  return sendInputs(inputs);
}

bool doClick(int x, int y, const std::string& button, bool isDouble) {
  DWORD down = MOUSEEVENTF_LEFTDOWN;
  DWORD up = MOUSEEVENTF_LEFTUP;
  if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
  if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
  if (!doMove(x, y)) return false;
  Sleep(30);
  int times = isDouble ? 2 : 1;
  for (int i = 0; i < times; i++) {
    std::vector<INPUT> inputs{mouseInput(down, x, y), mouseInput(up, x, y)};
    if (!sendInputs(inputs)) return false;
    if (isDouble && i == 0) Sleep(80);
  }
  return true;
}

bool doScroll(int x, int y, int deltaY, int deltaX) {
  if (!doMove(x, y)) return false;
  std::vector<INPUT> inputs;
  if (deltaY != 0) inputs.push_back(mouseInput(MOUSEEVENTF_WHEEL, x, y, (DWORD)deltaY));
  if (deltaX != 0) inputs.push_back(mouseInput(MOUSEEVENTF_HWHEEL, x, y, (DWORD)deltaX));
  return sendInputs(inputs);
}

bool doType(const std::wstring& text) {
  std::vector<INPUT> inputs;
  inputs.reserve(text.size() * 2);
  for (wchar_t ch : text) {
    if (ch == L'\r') continue;
    INPUT down{};
    down.type = INPUT_KEYBOARD;
    if (ch == L'\n') {
      down.ki.wVk = VK_RETURN;
    } else if (ch == L'\t') {
      down.ki.wVk = VK_TAB;
    } else {
      down.ki.wScan = (WORD)ch;
      down.ki.dwFlags = KEYEVENTF_UNICODE;
    }
    INPUT up = down;
    up.ki.dwFlags |= KEYEVENTF_KEYUP;
    inputs.push_back(down);
    inputs.push_back(up);
    if (inputs.size() >= 200) {
      if (!sendInputs(inputs)) return false;
      inputs.clear();
      Sleep(10);
    }
  }
  return sendInputs(inputs);
}

bool isExtendedKey(WORD vk) {
  switch (vk) {
    case VK_RCONTROL: case VK_RMENU: case VK_INSERT: case VK_DELETE:
    case VK_HOME: case VK_END: case VK_PRIOR: case VK_NEXT:
    case VK_LEFT: case VK_RIGHT: case VK_UP: case VK_DOWN:
    case VK_DIVIDE: case VK_NUMLOCK:
      return true;
    default:
      return false;
  }
}

bool keyNameToVk(const std::string& rawName, WORD& vk) {
  std::string name;
  for (char c : rawName) name += (char)tolower((unsigned char)c);
  struct Entry { const char* name; WORD vk; };
  static const Entry table[] = {
    {"ctrl", VK_CONTROL}, {"control", VK_CONTROL}, {"lctrl", VK_LCONTROL}, {"rctrl", VK_RCONTROL},
    {"shift", VK_SHIFT}, {"lshift", VK_LSHIFT}, {"rshift", VK_RSHIFT},
    {"alt", VK_MENU}, {"lalt", VK_LMENU}, {"ralt", VK_RMENU},
    {"win", VK_LWIN}, {"meta", VK_LWIN}, {"super", VK_LWIN},
    {"enter", VK_RETURN}, {"return", VK_RETURN},
    {"esc", VK_ESCAPE}, {"escape", VK_ESCAPE},
    {"tab", VK_TAB}, {"space", VK_SPACE},
    {"backspace", VK_BACK}, {"delete", VK_DELETE}, {"del", VK_DELETE},
    {"insert", VK_INSERT}, {"ins", VK_INSERT},
    {"home", VK_HOME}, {"end", VK_END},
    {"pageup", VK_PRIOR}, {"pgup", VK_PRIOR}, {"pagedown", VK_NEXT}, {"pgdn", VK_NEXT},
    {"left", VK_LEFT}, {"right", VK_RIGHT}, {"up", VK_UP}, {"down", VK_DOWN},
    {"capslock", VK_CAPITAL}, {"printscreen", VK_SNAPSHOT},
    {"f1", VK_F1}, {"f2", VK_F2}, {"f3", VK_F3}, {"f4", VK_F4},
    {"f5", VK_F5}, {"f6", VK_F6}, {"f7", VK_F7}, {"f8", VK_F8},
    {"f9", VK_F9}, {"f10", VK_F10}, {"f11", VK_F11}, {"f12", VK_F12},
  };
  for (const auto& e : table) {
    if (name == e.name) { vk = e.vk; return true; }
  }
  if (name.size() == 1) {
    SHORT scan = VkKeyScanW((wchar_t)(unsigned char)name[0]);
    if (scan != -1) { vk = (WORD)(scan & 0xFF); return true; }
  }
  return false;
}

bool doKey(const std::vector<std::string>& names, std::string& errMessage) {
  std::vector<WORD> vks;
  for (const auto& name : names) {
    WORD vk = 0;
    if (!keyNameToVk(name, vk)) {
      errMessage = "不明なキー名です: " + name;
      return false;
    }
    vks.push_back(vk);
  }
  std::vector<INPUT> inputs;
  for (WORD vk : vks) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wScan = (WORD)MapVirtualKeyW(vk, MAPVK_VK_TO_VSC);
    in.ki.dwFlags = KEYEVENTF_SCANCODE | (isExtendedKey(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
    inputs.push_back(in);
  }
  for (auto it = vks.rbegin(); it != vks.rend(); ++it) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wScan = (WORD)MapVirtualKeyW(*it, MAPVK_VK_TO_VSC);
    in.ki.dwFlags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP |
                    (isExtendedKey(*it) ? KEYEVENTF_EXTENDEDKEY : 0);
    inputs.push_back(in);
  }
  return sendInputs(inputs);
}

// ---------- アラーム（作業完了通知） ----------

// VK_VOLUME_UP を連打してマスター音量を最大化する。
// 1回で2%ずつ上がる環境が多いので、0%からでも届くよう50回送る。
// ミュート中でも音量アップキーで解除されるのが通常のWindowsの挙動。
bool maximizeVolume() {
  std::vector<INPUT> inputs;
  inputs.reserve(100);
  for (int i = 0; i < 50; i++) {
    INPUT down{};
    down.type = INPUT_KEYBOARD;
    down.ki.wVk = VK_VOLUME_UP;
    down.ki.dwFlags = KEYEVENTF_EXTENDEDKEY;
    INPUT up = down;
    up.ki.dwFlags |= KEYEVENTF_KEYUP;
    inputs.push_back(down);
    inputs.push_back(up);
  }
  return sendInputs(inputs);
}

// seconds 秒間、880Hz / 1320Hz を0.4秒間隔で交互に鳴らし続ける。
// Beep() は既定の出力デバイスで鳴るため、音量最大化と組み合わせると
// 寝ていても気づける音量になる。鳴り終わるまで応答を返さない（同期実行）。
bool doAlarm(double seconds, bool maxVolume) {
  if (maxVolume) maximizeVolume();  // 失敗しても鳴らすこと自体は試みる
  const DWORD totalMs = (DWORD)(seconds * 1000.0);
  const ULONGLONG start = GetTickCount64();
  bool high = false;
  while (true) {
    ULONGLONG elapsed = GetTickCount64() - start;
    if (elapsed >= totalMs) break;
    DWORD remain = totalMs - (DWORD)elapsed;
    DWORD dur = remain < 400 ? remain : 400;
    // Beep が失敗する環境（サウンドデバイス無し等）では即座に戻るので、
    // その場合は Sleep で時間を消化して無限ループを防ぐ。
    if (!Beep(high ? 1320 : 880, dur)) Sleep(dur);
    high = !high;
  }
  return true;
}

// ---------- スクリーンショット（GDI + WIC PNG） ----------

template <typename T>
struct ComPtr {
  T* p = nullptr;
  ~ComPtr() { if (p) p->Release(); }
  T** operator&() { return &p; }
  T* operator->() { return p; }
  explicit operator bool() const { return p != nullptr; }
};

bool capturePng(std::vector<unsigned char>& pngOut, int& widthOut, int& heightOut,
                std::string& errMessage) {
  int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  widthOut = vw;
  heightOut = vh;

  HDC screenDc = GetDC(nullptr);
  HDC memDc = CreateCompatibleDC(screenDc);
  HBITMAP bitmap = CreateCompatibleBitmap(screenDc, vw, vh);
  HGDIOBJ old = SelectObject(memDc, bitmap);
  BOOL bltOk = BitBlt(memDc, 0, 0, vw, vh, screenDc, vx, vy, SRCCOPY | CAPTUREBLT);

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = vw;
  bmi.bmiHeader.biHeight = -vh;  // top-down
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  std::vector<unsigned char> pixels((size_t)vw * vh * 4);
  int lines = bltOk ? GetDIBits(memDc, bitmap, 0, (UINT)vh, pixels.data(), &bmi, DIB_RGB_COLORS) : 0;

  SelectObject(memDc, old);
  DeleteObject(bitmap);
  DeleteDC(memDc);
  ReleaseDC(nullptr, screenDc);

  if (!bltOk || lines == 0) {
    errMessage = "画面キャプチャに失敗しました（BitBlt/GetDIBits）";
    return false;
  }
  // GDIの32bppはアルファが0になるため不透明にそろえる
  for (size_t i = 3; i < pixels.size(); i += 4) pixels[i] = 255;

  ComPtr<IWICImagingFactory> factory;
  HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&factory));
  if (FAILED(hr)) { errMessage = "WICファクトリを作成できません"; return false; }

  ComPtr<IWICBitmap> wicBitmap;
  hr = factory->CreateBitmapFromMemory((UINT)vw, (UINT)vh, GUID_WICPixelFormat32bppBGRA,
                                       (UINT)vw * 4, (UINT)pixels.size(), pixels.data(),
                                       &wicBitmap);
  if (FAILED(hr)) { errMessage = "WICビットマップを作成できません"; return false; }

  ComPtr<IStream> stream;
  hr = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
  if (FAILED(hr)) { errMessage = "PNG出力ストリームを作成できません"; return false; }

  ComPtr<IWICBitmapEncoder> encoder;
  hr = factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder);
  if (FAILED(hr)) { errMessage = "PNGエンコーダを作成できません"; return false; }
  hr = encoder->Initialize(stream.p, WICBitmapEncoderNoCache);
  if (FAILED(hr)) { errMessage = "PNGエンコーダを初期化できません"; return false; }

  ComPtr<IWICBitmapFrameEncode> frame;
  ComPtr<IPropertyBag2> props;
  hr = encoder->CreateNewFrame(&frame, &props);
  if (FAILED(hr)) { errMessage = "PNGフレームを作成できません"; return false; }
  hr = frame->Initialize(props.p);
  if (FAILED(hr)) { errMessage = "PNGフレームを初期化できません"; return false; }
  frame->SetSize((UINT)vw, (UINT)vh);
  WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
  frame->SetPixelFormat(&format);
  hr = frame->WriteSource(wicBitmap.p, nullptr);
  if (FAILED(hr)) { errMessage = "PNGへピクセルを書き込めません"; return false; }
  hr = frame->Commit();
  if (FAILED(hr)) { errMessage = "PNGフレームの確定に失敗しました"; return false; }
  hr = encoder->Commit();
  if (FAILED(hr)) { errMessage = "PNGの確定に失敗しました"; return false; }

  HGLOBAL hg = nullptr;
  hr = GetHGlobalFromStream(stream.p, &hg);
  if (FAILED(hr) || !hg) { errMessage = "PNGデータを取得できません"; return false; }
  SIZE_T size = GlobalSize(hg);
  void* ptr = GlobalLock(hg);
  if (!ptr) { errMessage = "PNGデータをロックできません"; return false; }
  pngOut.assign((unsigned char*)ptr, (unsigned char*)ptr + size);
  GlobalUnlock(hg);
  return true;
}

// ---------- コマンド処理 ----------

void handleRequest(const Value& req) {
  long long id = (long long)req.getNum("id", 0);
  std::string cmd = req.getStr("cmd");
  const Value* argsPtr = req.find("args");
  Value emptyArgs;
  emptyArgs.type = Value::Obj;
  const Value& args = argsPtr ? *argsPtr : emptyArgs;

  if (cmd == "ping") {
    sendOk(id, "{\"pong\":true,\"version\":\"0.3.0\",\"pid\":" +
               std::to_string(GetCurrentProcessId()) + "}");
    return;
  }
  if (cmd == "foreground") {
    sendOk(id, foregroundJson(getForeground()));
    return;
  }
  if (cmd == "screenshot") {
    std::vector<unsigned char> png;
    int w = 0, h = 0;
    std::string err;
    if (!capturePng(png, w, h, err)) {
      sendError(id, "screenshot_failed", err);
      return;
    }
    sendOk(id, "{\"format\":\"png\",\"width\":" + std::to_string(w) +
               ",\"height\":" + std::to_string(h) +
               ",\"base64\":" + jsonEscape(base64Encode(png)) + "}");
    return;
  }

  if (cmd == "alarm") {
    double seconds = args.getNum("seconds", 10);
    if (seconds <= 0) {
      sendError(id, "invalid_args", "alarm の seconds は正の数で指定してください");
      return;
    }
    if (seconds > 600) seconds = 600;  // 鳴りっぱなし防止の上限（10分）
    bool maxVolume = args.getBool("maxVolume", true);
    doAlarm(seconds, maxVolume);
    sendOk(id, "{\"done\":true,\"seconds\":" + std::to_string(seconds) +
               ",\"maxVolume\":" + (maxVolume ? "true" : "false") + "}");
    return;
  }

  if (cmd == "move" || cmd == "click" || cmd == "type" || cmd == "key" || cmd == "scroll") {
    std::string err;
    if (!checkExpectTitle(args, err)) {
      sendError(id, "foreground_mismatch", err);
      return;
    }
    bool ok = false;
    if (cmd == "move") {
      ok = doMove((int)args.getNum("x"), (int)args.getNum("y"));
    } else if (cmd == "click") {
      ok = doClick((int)args.getNum("x"), (int)args.getNum("y"),
                   args.getStr("button", "left"), args.getBool("double"));
    } else if (cmd == "scroll") {
      ok = doScroll((int)args.getNum("x"), (int)args.getNum("y"),
                    (int)args.getNum("deltaY"), (int)args.getNum("deltaX"));
    } else if (cmd == "type") {
      ok = doType(utf8ToWide(args.getStr("text")));
    } else if (cmd == "key") {
      std::vector<std::string> names;
      const Value* keys = args.find("keys");
      if (keys && keys->type == Value::Arr) {
        for (const auto& k : keys->arr) {
          if (k.type == Value::Str) names.push_back(k.str);
        }
      }
      ok = doKey(names, err);
      if (!ok && !err.empty()) {
        sendError(id, "invalid_args", err);
        return;
      }
    }
    if (!ok) {
      sendError(id, "input_failed",
                "SendInputに失敗しました。対象が管理者権限で動いている場合（UIPI）や"
                "ロック画面では入力できません");
      return;
    }
    sendOk(id, "{\"done\":true,\"foreground\":" + foregroundJson(getForeground()) + "}");
    return;
  }

  sendError(id, "unknown_cmd", "不明なコマンドです: " + cmd);
}

}  // namespace

int main() {
  // DPIスケーリングに座標を狂わされないよう、プロセス単位でPer-Monitor V2を宣言する。
  // 古いWindowsでも起動できるよう動的解決する。
  using SetCtxFn = BOOL(WINAPI*)(HANDLE);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    auto setCtx = (SetCtxFn)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
    if (setCtx) setCtx((HANDLE)-4);  // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  }
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  std::ios::sync_with_stdio(false);
  std::string line;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;
    Parser parser{line.data(), line.data() + line.size(), true};
    Value req = parser.parseValue();
    if (!parser.ok || req.type != Value::Obj) {
      sendError(0, "parse_error", "JSONの解析に失敗しました");
      continue;
    }
    handleRequest(req);
  }
  CoUninitialize();
  return 0;
}
