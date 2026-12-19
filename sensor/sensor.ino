// Датчик світла й напруги для бота svitlo-bot: ESP32 + PZEM-004T v4 у звичайній розетці квартири.
// Раз на секунду міряє напругу. Пропала напруга (PZEM живиться від мережі і замовкає) = світла немає.
// Раз на 20 с кладе знімок у змінну репозиторію SENSOR, а на подіях ще й будить бота (workflow_dispatch).
// Плата і роутер живляться від ДБЖ, тому під час відключення датчик на зв'язку.
// Оновлення: підняти FW_VER і запустити release.sh - плата сама поставить реліз протягом години, з відкатом.
// Дроти: PZEM 5V -> GPIO4 (живлення з ноги, щоб плата могла перезапустити завислий PZEM; рівні 3.3 В, GPIO ESP32 не терплять 5 В), GND -> GND, PZEM TX -> GPIO16, PZEM RX -> GPIO17.
// Якщо PZEM на 3.3 В не відповідає - живлення на VIN (5 В). Котушка струму не потрібна: міряємо лише напругу.
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <Preferences.h>
#include <esp_ota_ops.h>
#include <PZEM004Tv30.h>
#include <time.h>
#include <WebServer.h>
#include <ESPmDNS.h>
// secrets.h (не в git, шаблон secrets.example.h) лише для прошивки по USB: значення один раз пишуться в пам'ять плати (NVS).
// Збірка для оновлення по повітрю (release.sh, -DOTA_BUILD) секретів не містить: файл лежить у публічному релізі.
#if __has_include("secrets.h") && !defined(OTA_BUILD)
#include "secrets.h"
#endif
#include "certs.h"

#define FW_VER 13 // піднімати перед кожним release.sh: плата ставить реліз, лише якщо його номер більший

const char* API = "https://api.github.com/repos/NoireLab-dev/svitlo-bot";
const String REL = "https://github.com/NoireLab-dev/svitlo-bot/releases/latest/download/";
String tok;
Preferences cfg;
const float LO = 210.5, HI = 249.5; // норма 207-253 В, але попереджаємо раніше: реле ZUBR рве з 255, тож подія з 250 і 210 В

PZEM004Tv30 pzem(Serial2, 16, 17);

// епізоди в секундах аптайму; у JSON переводимо в unix-час, коли NTP вже дав годинник
struct Ep { uint32_t s, e; uint16_t pk; };
const int N = 8;
Ep outs[N], xs[N];
int nOut = 0, nX = 0;
void push(Ep* a, int& n, Ep v) { if (n == N) { memmove(a, a + 1, sizeof(Ep) * (N - 1)); n--; } a[n++] = v; }

uint32_t up() { return esp_timer_get_time() / 1000000ULL; }
uint32_t base = 0; // unix-час у момент старту плати

bool on = true, inX = false, x60 = false, kick = false, dirty = true;
int offCnt = 0, onCnt = 0, badCnt = 0, goodCnt = 0;
float v = 0, recent[5] = {0};
int ri = 0;
uint32_t lastOut = 0, lastPatch = 0, lastDispatch = 0, lastOk = 0, lastSample = 0, lastFw = 0;
bool verified = false;
// початок відключення (unix) живе в NVS, поки світла немає: інтернет у будинку зникає разом зі світлом,
// плата за 30 хв без звіту перезапускається і без цього забула б, з котрої години світла немає (19.12)
uint32_t carry = 0; bool saved = false; // carry: відключення, що почалось до цього старту плати

void endX(uint32_t t) {
  Ep& x = xs[nX - 1];
  x.e = t; inX = false; badCnt = goodCnt = 0; dirty = true;
  if (t - x.s >= 60 || x.pk >= 260 || x.pk <= 190) kick = true;
}

bool sw = false, swok = false, pz = false; int nanCnt = 0, dead = 0; // sw: RX/TX міняні місцями програмно; pz: PZEM відповідає

void pins() { Serial2.end(); Serial2.begin(9600, SERIAL_8N1, sw ? 17 : 16, sw ? 16 : 17); }
const int PZ_PWR = 4;
// PZEM після відключення світла зависає (відповів раз і замовк, оживав лише від перезапуску плати): знімаємо йому живлення
void pzReset() { Serial2.end(); digitalWrite(PZ_PWR, LOW); delay(1500); digitalWrite(PZ_PWR, HIGH); delay(300); pins(); }

// Жива сторінка в домашньому Wi-Fi: http://svitlo.local (або IP з поля ip у SENSOR), щосекунди видно, чи відповідає PZEM.
// Для монтажу: перетикаєш дроти і одразу бачиш результат.
WebServer web(80);
float raw = NAN; uint32_t lastPz = 0;
const char LIVE[] PROGMEM = R"(<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>PZEM</title><style>body{font:20px system-ui;margin:0;display:grid;place-items:center;min-height:100vh;text-align:center;transition:background .2s}
b{display:block;font-size:64px;margin:8px 0}small{opacity:.7}</style><div><div id=s>...</div><b id=v></b><small id=d></small></div>
<script>async function t(){try{const j=await(await fetch('/j',{cache:'no-store'})).json();const ok=j.pz;
document.body.style.background=ok?'#1b5e20':'#b71c1c';document.body.style.color='#fff';
s.textContent=ok?'PZEM на связи':'PZEM молчит';v.textContent=ok?j.v.toFixed(1)+' В':'нет ответа';
d.textContent=(ok?'':'последний ответ '+(j.last<0?'не было с включения':j.last+' с назад')+' · ')+'порядок RX/TX '+(j.sw?'наоборот':'прямой')+' · плата '+j.up+' с'}
catch(e){document.body.style.background='#555';s.textContent='плата не отвечает'}}setInterval(t,1000);t()</script>)";

void sample() {
  float r = raw = pzem.voltage();
  pz = !isnan(r);
  if (pz) lastPz = up();
  // PZEM мовчить - пробуємо інший порядок RX/TX, щоб не перетикати дроти руками; робочий запам'ятовуємо
  // коли порядок уже підтверджено, не перебираємо: часте перемикання ніг могло саме вішати UART
  if (!pz && !swok && ++nanCnt >= 5) { nanCnt = 0; sw = !sw; pins(); }
  if (pz) { nanCnt = 0; dead = 0; if (cfg.getBool("sw", false) != sw) cfg.putBool("sw", sw); if (!swok) cfg.putBool("swok", swok = true); }
  // мовчить 30 с: перезапуск живлення PZEM; під час відключення світла теж нешкідливо
  else if (++dead % 30 == 0) pzReset();
  bool live = !isnan(r) && r > 100;
  v = live ? r : 0;
  if (live) recent[ri++ % 5] = r;

  // світло: два однакові виміри поспіль, щоб не смикатись від одного збою зв'язку з PZEM
  // перші 10 с після старту PZEM ще прокидається: не рахуємо це відключенням
  if (on && !live && up() > 10 && ++offCnt >= 2) {
    // стрибок або просадка за секунди до зникнення = спрацювало реле захисту: зберігаємо крайнє значення
    float mx = 0, mn = 999;
    for (float f : recent) if (f > 0) { mx = max(mx, f); mn = min(mn, f); }
    float pk = mx > HI || mn > LO ? mx : mn;
    if (inX) endX(up() - 2);
    on = false; onCnt = 0; kick = dirty = true;
    push(outs, nOut, {up() - 2, 0, (uint16_t)lroundf(pk)});
    if (!saved && base) { cfg.putUInt("os", base + up() - 2); saved = true; }
  } else if (live) offCnt = 0;
  if (!on && live && ++onCnt >= 2) {
    on = true; offCnt = 0; kick = dirty = true;
    if (nOut && !outs[nOut - 1].e) outs[nOut - 1].e = up() - 2;
    memset(recent, 0, sizeof recent);
  } else if (!live) onCnt = 0;
  if (!on || !live) return;
  if (saved) { cfg.remove("os"); saved = false; } // світло є: збережений початок більше не потрібен

  // напруга поза нормою: початок після 3 с поспіль (одразу будимо бота: до реле лічені секунди), кінець після 60 с у нормі
  bool bad = r > HI || r < LO;
  if (bad) {
    goodCnt = 0; lastOut = up();
    if (!inX && ++badCnt >= 3) { inX = true; x60 = false; dirty = kick = true; push(xs, nX, {up() - 2, 0, (uint16_t)lroundf(r)}); }
    if (inX) {
      Ep& x = xs[nX - 1];
      if (x.pk > HI ? r > x.pk : r < x.pk) x.pk = lroundf(r);
      if (!x60 && up() - x.s >= 60) { x60 = true; kick = true; }
    }
  } else {
    badCnt = 0;
    if (inX && ++goodCnt >= 60) endX(lastOut);
  }
}

String eps(Ep* a, int n) {
  String j = "[";
  for (int i = 0; i < n; i++) j += String(i ? "," : "") + "[" + (a[i].s + base) + "," + (a[i].e ? a[i].e + base : 0) + "," + a[i].pk + "]";
  return j + "]";
}

String snapshot() {
  return String("{\"t\":") + (base + up()) + ",\"up\":" + up() + ",\"on\":" + (on ? 1 : 0) + ",\"v\":" + String(v, 1) +
         ",\"p\":" + eps(outs, nOut) + ",\"x\":" + eps(xs, nX) + ",\"fw\":" + FW_VER + ",\"pz\":" + (pz ? 1 : 0) + ",\"sw\":" + (sw ? 1 : 0) + ",\"ip\":\"" + WiFi.localIP().toString() + "\"" + (carry ? String(",\"c\":") + carry : String("")) + "}";
}

int gh(const char* method, const String& path, const String& body) {
  WiFiClientSecure c;
  c.setCACert(ROOT_CA);
  HTTPClient h;
  h.setTimeout(15000);
  if (!h.begin(c, String(API) + path)) return -1;
  h.addHeader("Authorization", "Bearer " + tok);
  h.addHeader("Accept", "application/vnd.github+json");
  h.addHeader("User-Agent", "svitlo-sensor");
  h.addHeader("Content-Type", "application/json");
  int code = h.sendRequest(method, body);
  if (code >= 300 || code < 0) Serial.printf("%s %s -> %d %s\n", method, path.c_str(), code, h.getString().c_str());
  h.end();
  return code;
}

void report() {
  lastPatch = up(); // і при помилці: наступна спроба не раніше ніж за 10 с
  String s = snapshot();
  s.replace("\"", "\\\"");
  int code = gh("PATCH", "/actions/variables/SENSOR", "{\"name\":\"SENSOR\",\"value\":\"" + s + "\"}");
  if (code == 404) code = gh("POST", "/actions/variables", "{\"name\":\"SENSOR\",\"value\":\"" + s + "\"}"); // першого разу змінної ще немає
  if (code < 200 || code >= 300) return;
  lastOk = up(); dirty = false;
  // нова прошивка дійшла до GitHub = робоча; до цього перезапуск відкотить плату на попередню
  if (!verified) { verified = true; esp_ota_mark_app_valid_cancel_rollback(); }
  // будимо бота не частіше ніж раз на 90 с: черга GitHub однаково тримає лише один запуск
  if (kick && up() - lastDispatch >= 90) {
    int d = gh("POST", "/actions/workflows/monitor.yml/dispatches", "{\"ref\":\"main\"}");
    if (d == 204) { kick = false; lastDispatch = up(); }
  }
  Serial.printf("звіт: %s%s\n", snapshot().c_str(), kick ? " (бота розбуджу пізніше)" : "");
}

// Arduino не підтверджує нову прошивку сам: це робить перший вдалий report()
bool verifyRollbackLater() { return true; }

// Оновлення по повітрю: раз на годину дивимось останній реліз репозиторію (version.txt + sensor.bin).
void checkFw() {
  lastFw = up();
  WiFiClientSecure c;
  c.setCACert(ROOT_CA);
  HTTPClient h;
  h.setTimeout(15000);
  h.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);
  if (!h.begin(c, REL + "version.txt")) return;
  int code = h.GET();
  int ver = code == 200 ? h.getString().toInt() : 0;
  h.end();
  if (ver <= FW_VER || ver == cfg.getInt("bad", 0)) return;
  Serial.printf("оновлення: %d -> %d\n", FW_VER, ver);
  cfg.putInt("try", ver);
  WiFiClientSecure c2;
  c2.setCACert(ROOT_CA);
  httpUpdate.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);
  if (httpUpdate.update(c2, REL + "sensor.bin") == HTTP_UPDATE_FAILED) Serial.printf("оновлення не вдалось: %s\n", httpUpdate.getLastErrorString().c_str());
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  cfg.begin("svitlo");
#ifdef GH_TOKEN
  if (cfg.getString("tok") != GH_TOKEN) cfg.putString("tok", GH_TOKEN);
#endif
  tok = cfg.getString("tok");
  carry = cfg.getUInt("os", 0); saved = carry;
  pinMode(PZ_PWR, OUTPUT); digitalWrite(PZ_PWR, HIGH);
  sw = cfg.getBool("sw", false); swok = cfg.getBool("swok", false);
  delay(300); pins();
  // ставили реліз, а працює старіша версія = реліз відкотився; більше його не пробуємо
  if (cfg.getInt("try", 0) > FW_VER) cfg.putInt("bad", cfg.getInt("try"));
#ifdef WIFI_SSID
  WiFi.begin(WIFI_SSID, WIFI_PASS); // запам'ятовується в NVS
#else
  WiFi.begin(); // мережа, збережена в NVS при попередній прошивці
#endif
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  web.on("/", [] { web.send_P(200, "text/html; charset=utf-8", LIVE); });
  web.on("/j", [] {
    web.send(200, "application/json", String("{\"pz\":") + (pz ? 1 : 0) + ",\"v\":" + (pz ? String(raw, 1) : "0") + ",\"sw\":" + (sw ? 1 : 0) +
             ",\"up\":" + up() + ",\"last\":" + (lastPz ? (int)(up() - lastPz) : -1) + "}");
  });
  web.begin();
  Serial.printf("\nдатчик svitlo: старт, прошивка %d\n", FW_VER);
}

void loop() {
  if (up() - lastSample >= 1) { lastSample = up(); sample(); }
  web.handleClient();
  static bool mdns = false;
  if (!mdns && WiFi.status() == WL_CONNECTED) mdns = MDNS.begin("svitlo");
  if (!base) { time_t t = time(nullptr); if (t > 1700000000) { base = t - up(); Serial.println("час є"); } }
  static uint32_t lastLog = 0;
  if (up() - lastLog >= 5) { lastLog = up(); Serial.printf("V=%.1f світло=%d wifi=%d\n", v, on, WiFi.status() == WL_CONNECTED); }

  if (WiFi.status() == WL_CONNECTED && base && (up() - lastPatch >= 20 || ((kick || dirty) && up() - lastPatch >= 10))) report();
  // оновлення: перша перевірка через 2 хв після старту, далі щогодини, і не посеред події
  if (WiFi.status() == WL_CONNECTED && verified && !kick && !dirty && !inX && up() >= 120 && (!lastFw || up() - lastFw >= 3600)) checkFw();
  // 30 хв без жодного вдалого звіту - перезапуск (Wi-Fi чи TLS могли зависнути)
  if (up() - lastOk > 1800) ESP.restart();
  delay(20);
}
