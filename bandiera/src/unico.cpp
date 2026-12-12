// Airsoft Conflict — FIRMWARE UNICO (per Workbench)
//
// Un solo programma con tutti i ruoli. Il ruolo si sceglie da Workbench (cavo USB o Bluetooth, comando "ruolo bandiera")
// oppure col tasto: tienilo premuto all'accensione, premi = avanti, tieni premuto = conferma.
//
//   BANDIERA    conquista pura: conta i tag Bluetooth di blu e rossi vicini, avanza chi è di più (differenza), luce e cicalino
//   HQ          riceve tutto via LoRa e lo passa all'app (USB o Bluetooth), manda i messaggi della chat
//   PATTUGLIA   LoRa del caposquadra: manda la posizione GPS, fa da ponte per la chat del telefono
//   RIPETITORE  solo ponte: ripete i messaggi degli altri. Niente GPS, schermo spento
//   PROG BEACON programma i tag DX-SMART (UUID, fazione, numero) via Bluetooth
//
// Workbench parla con righe di testo; le risposte sono righe JSON che iniziano con {"wb":...}:
//   info                  tutto: ruolo, versione, batteria, radio, impostazioni
//   schema                l'elenco delle impostazioni del ruolo (tipo, minimo, massimo, valore di fabbrica)
//   set <chiave> <valore> cambia e salva un'impostazione (risponde con info, per il controllo)
//   ripristina            impostazioni di fabbrica del ruolo (il ruolo resta)
//   ruolo <nome>          cambia ruolo e riavvia (nessuno, bandiera, hq, pattuglia, ripetitore, prog)
//   riavvia
// Le impostazioni restano nella scheda (memoria "wb"); si perdono solo con "erase device" quando si carica il firmware.

#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <Preferences.h>
#include <RadioLib.h>
#include <XPowersLib.h>
#include <TinyGPSPlus.h>
#include <Adafruit_SSD1306.h>
#include <Adafruit_NeoPixel.h>
#include <NimBLEDevice.h>
#include <Fonts/TomThumb.h>
#include <Fonts/FreeSans9pt7b.h>
#include <Fonts/FreeSansBold9pt7b.h>
#include <Fonts/FreeSansBold12pt7b.h>
#include "config.h"

#define VERSIONE "2.3.3"

// ---- pin del T-Beam
#define LORA_SCK   5
#define LORA_MISO  19
#define LORA_MOSI  27
#define LORA_CS    18
#define LORA_RST   23
#define LORA_DIO0  26
#define LORA_DIO1  33
#define GPS_RX     34
#define GPS_TX     12
#define I2C_SDA    21
#define I2C_SCL    22
#define PULSANTE   38

enum { R_NESSUNO = 0, R_BANDIERA, R_HQ, R_PATTUGLIA, R_RIPETITORE, R_PROG, N_RUOLI };
const char *RUOLO_K[] = { "nessuno", "bandiera", "hq", "pattuglia", "ripetitore", "prog" };
const char *RUOLO_T[] = { "NON CONFIGURATO", "BANDIERA", "HQ", "PATTUGLIA", "RIPETITORE", "PROG BEACON" };
uint8_t ruolo = R_NESSUNO;
bool conLoRa() { return ruolo == R_BANDIERA || ruolo == R_HQ || ruolo == R_PATTUGLIA || ruolo == R_RIPETITORE; }

XPowersLibInterface *PMU = nullptr;
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
Preferences pref;
bool haOled = false;
const char *pmuNome = "nessuno";
uint16_t mioId = 0;

// ---------------------------------------------------------------- alimentazione
bool accendiPMU() {
  PMU = new XPowersAXP2101(Wire);
  if (!PMU->init()) { delete PMU; PMU = nullptr; }
  if (!PMU) { PMU = new XPowersAXP192(Wire); if (!PMU->init()) { delete PMU; PMU = nullptr; } }
  if (!PMU) return false;
  if (PMU->getChipModel() == XPOWERS_AXP2101) {
    PMU->setPowerChannelVoltage(XPOWERS_ALDO2, 3300); PMU->enablePowerOutput(XPOWERS_ALDO2);   // LoRa
    PMU->setPowerChannelVoltage(XPOWERS_ALDO3, 3300); PMU->enablePowerOutput(XPOWERS_ALDO3);   // GPS
  } else {
    PMU->setPowerChannelVoltage(XPOWERS_LDO2, 3300); PMU->enablePowerOutput(XPOWERS_LDO2);     // LoRa
    PMU->setPowerChannelVoltage(XPOWERS_LDO3, 3300); PMU->enablePowerOutput(XPOWERS_LDO3);     // GPS
    PMU->enablePowerOutput(XPOWERS_DCDC1);                                                      // display
  }
  pmuNome = PMU->getChipModel() == XPOWERS_AXP2101 ? "AXP2101" : "AXP192";
  delay(200);
  PMU->enableBattDetection();
  PMU->enableBattVoltageMeasure();
  return true;
}
void spegniGps() {
  if (!PMU) return;
  if (PMU->getChipModel() == XPOWERS_AXP2101) PMU->disablePowerOutput(XPOWERS_ALDO3); else PMU->disablePowerOutput(XPOWERS_LDO3);
}
void spegniRadio() {
  if (!PMU) return;
  if (PMU->getChipModel() == XPOWERS_AXP2101) PMU->disablePowerOutput(XPOWERS_ALDO2); else PMU->disablePowerOutput(XPOWERS_LDO2);
}
uint8_t batteria() {
  if (!PMU || !PMU->isBatteryConnect()) return 255;     // 255 = senza batteria (alimentata da USB)
  int p = PMU->getBatteryPercent();
  return p < 0 ? 255 : (uint8_t)constrain(p, 0, 100);
}
// tensione della batteria in millivolt (0 = niente batteria)
int battMv() { return PMU && PMU->isBatteryConnect() ? (int)PMU->getBattVoltage() : 0; }
String voltTesto() { int mv = battMv(); return mv ? String(mv / 1000.0, 2) + "V" : String(""); }
String battTesto(uint8_t b) { return b == 255 ? String("USB") : String(b) + "%"; }
String idTesto(uint16_t id) { char b[6]; snprintf(b, sizeof(b), "%04X", id); return String(b); }
const char *nomeFaz(uint8_t f) { return f == 1 ? "blu" : f == 2 ? "rossa" : "nessuna"; }
String jsonFaz(uint8_t f) { return f == 1 ? "\"blu\"" : f == 2 ? "\"rossa\"" : "null"; }
String pulito(String t) { t.replace("\\", "/"); t.replace("\"", "'"); t.replace("\t", " "); t.replace("\r", " "); t.replace("\n", " "); return t; }
// nome Bluetooth: WB- + il nome dato da Workbench (solo lettere, numeri e trattini), se no WB- + codice della scheda
String impStr(const char *k);
String nomeBle() {
  String n = impStr("nome"), o = "";
  for (int i = 0; i < (int)n.length() && o.length() < 16; i++) { char c = n[i]; if (isAlphaNumeric(c)) o += c; else if ((c == ' ' || c == '-' || c == '_') && o.length() && !o.endsWith("-")) o += '-'; }
  while (o.endsWith("-")) o.remove(o.length() - 1);
  return "WB-" + (o.length() ? o : idTesto(mioId));
}

// ---------------------------------------------------------------- uscita: USB e (se collegato) Bluetooth
#define NUS_SERV "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
#define NUS_RX   "6e400002-b5a3-f393-e0a9-e50e24dcca9e"
#define NUS_TX   "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
NimBLECharacteristic *bleTx = nullptr;
volatile bool bleConnesso = false;
String daBle = "";
portMUX_TYPE muxBle = portMUX_INITIALIZER_UNLOCKED;
class ServerCb : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *s) override { bleConnesso = true; }
  void onDisconnect(NimBLEServer *s) override { bleConnesso = false; NimBLEDevice::startAdvertising(); }
};
class RxCb : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *c) override { std::string v = c->getValue(); portENTER_CRITICAL(&muxBle); daBle += String(v.c_str()); portEXIT_CRITICAL(&muxBle); }
};
// tutto quello che passa da Out va su USB e, una riga alla volta, al Bluetooth (a pezzi da 20 byte)
class Uscita : public Print {
  String riga;
 public:
  size_t write(uint8_t c) override {
    Serial.write(c);
    if (c == '\r') return 1;
    riga += (char)c;
    if (c == '\n' || riga.length() > 400) {
      if (bleConnesso && bleTx) for (int i = 0; i < (int)riga.length(); i += 20) {
        String pz = riga.substring(i, min((int)riga.length(), i + 20));
        bleTx->setValue((uint8_t *)pz.c_str(), pz.length()); bleTx->notify(); delay(4);
      }
      riga = "";
    }
    return 1;
  }
};
Uscita Out;
void esci(const String &s) { Out.println(s); }
void registro(const String &s) { esci("{\"log\":\"" + pulito(s) + "\"}"); }

// nome cambiato: il Bluetooth si presenta subito col nome nuovo
void rinominaBle() {
  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  adv->stop(); adv->setName(nomeBle().c_str()); adv->start();
}
void avviaBle() {
  NimBLEDevice::init(nomeBle().c_str());
  NimBLEServer *srv = NimBLEDevice::createServer();
  srv->setCallbacks(new ServerCb());
  NimBLEService *s = srv->createService(NUS_SERV);
  bleTx = s->createCharacteristic(NUS_TX, NIMBLE_PROPERTY::NOTIFY);
  NimBLECharacteristic *rx = s->createCharacteristic(NUS_RX, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  rx->setCallbacks(new RxCb());
  s->start();
  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  adv->addServiceUUID(NUS_SERV); adv->setScanResponse(true);
  adv->setMinInterval(800); adv->setMaxInterval(1600);   // 0,5-1 s: si trova lo stesso e consuma meno
  adv->start();
}

// ---------------------------------------------------------------- IMPOSTAZIONI (le legge e le scrive Workbench)
enum { I_INT, I_BOOL, I_STR, I_FLOAT, I_SCELTA };
#define BIT_R(r) (1 << (r))
#define IMP_TUTTI (BIT_R(R_NESSUNO) | BIT_R(R_BANDIERA) | BIT_R(R_HQ) | BIT_R(R_PATTUGLIA) | BIT_R(R_RIPETITORE) | BIT_R(R_PROG))
#define IMP_RADIO (BIT_R(R_BANDIERA) | BIT_R(R_HQ) | BIT_R(R_PATTUGLIA) | BIT_R(R_RIPETITORE))
struct Imp { const char *k; uint8_t ruoli, tipo; float mn, mx; const char *def, *nome, *scelte; };
const Imp IMP[] = {
  { "nome",       IMP_TUTTI,         I_STR,    0,    16,   "",        "Nome",                       nullptr },
  { "freq",       IMP_RADIO,         I_FLOAT,  400,  960,  "869.525", "Frequenza LoRa (MHz)",       nullptr },
  { "salti",      IMP_RADIO,         I_INT,    1,    10,   "3",       "Salti della rete",           nullptr },
  { "soglia",     BIT_R(R_BANDIERA),   I_INT,    -120, -20,  "-80",     "Soglia tag (dBm)",           nullptr },
  { "tempo",      BIT_R(R_BANDIERA),   I_INT,    5,    3600, "60",      "Tempo di conquista (s)",     nullptr },
  { "uscita",     BIT_R(R_BANDIERA),   I_INT,    2,    60,   "8",       "Tag perso dopo (s)",         nullptr },
  { "luce",       BIT_R(R_BANDIERA),   I_INT,    5,    255,  "120",     "Luminosita' LED",            nullptr },
  { "muto",       BIT_R(R_BANDIERA),   I_BOOL,   0,    1,    "0",       "Cicalino muto",              nullptr },
  { "buzinv",     BIT_R(R_BANDIERA),   I_BOOL,   0,    1,    "0",       "Cicalino col segnale basso", nullptr },
  { "ogni",       BIT_R(R_BANDIERA),   I_INT,    5,    120,  "20",      "Stato all'HQ ogni (s)",      nullptr },
  { "team",       BIT_R(R_PATTUGLIA),  I_STR,    0,    16,   "",        "Team",                       nullptr },
  { "squadra",    BIT_R(R_PATTUGLIA),  I_STR,    0,    16,   "",        "Squadra",                    nullptr },
  { "fazione",    BIT_R(R_PATTUGLIA),  I_SCELTA, 0,    2,    "0",       "Fazione",                    "nessuna|blu|rossa" },
  { "capo",       BIT_R(R_PATTUGLIA),  I_STR,    0,    16,   "",        "Callsign del capo",          nullptr },
  { "posogni",    BIT_R(R_PATTUGLIA),  I_INT,    5,    300,  "15",      "Posizione ogni (s)",         nullptr },
  { "schermo",    BIT_R(R_PATTUGLIA),  I_INT,    10,   600,  "30",      "Schermo acceso per (s)",     nullptr },
  { "notte",      BIT_R(R_PATTUGLIA),  I_BOOL,   0,    1,    "0",       "Schermo da notte",           nullptr },
  { "pwd",        BIT_R(R_PROG),       I_STR,    0,    12,   "dx1234",  "Password dei tag",           nullptr },
  { "pot",        BIT_R(R_PROG),       I_INT,    0,    7,    "7",       "Potenza dei tag (0-7)",      nullptr },
  { "intervallo", BIT_R(R_PROG),       I_INT,    1,    10,   "5",       "Intervallo dei tag (x100 ms)", nullptr },
  { "vicino",     BIT_R(R_PROG),       I_INT,    -100, -20,  "-60",     "Tag in mano sopra (dBm)",    nullptr },
};
const int N_IMP = sizeof(IMP) / sizeof(IMP[0]);
const Imp *impDi(const String &k) { for (int i = 0; i < N_IMP; i++) if (k == IMP[i].k) return &IMP[i]; return nullptr; }
bool delRuolo(const Imp &m) { return m.ruoli & BIT_R(ruolo); }
float impNum(const char *k) {
  const Imp *m = impDi(k); if (!m) return 0;
  if (m->tipo == I_BOOL) return pref.getBool(k, atoi(m->def)) ? 1 : 0;
  if (m->tipo == I_FLOAT) return pref.getFloat(k, atof(m->def));
  return pref.getInt(k, atoi(m->def));
}
String impStr(const char *k) { const Imp *m = impDi(k); return pref.getString(k, m ? m->def : ""); }
String scelta(const Imp &m, int i) {
  String s = m.scelte; int k = 0, da = 0;
  while (k < i) { int p = s.indexOf('|', da); if (p < 0) return ""; da = p + 1; k++; }
  int p = s.indexOf('|', da); return p < 0 ? s.substring(da) : s.substring(da, p);
}
String impJson(const Imp &m) {
  switch (m.tipo) {
    case I_STR: return "\"" + pulito(impStr(m.k)) + "\"";
    case I_BOOL: return impNum(m.k) ? "true" : "false";
    case I_FLOAT: return String(impNum(m.k), 3);
    case I_SCELTA: return "\"" + scelta(m, (int)impNum(m.k)) + "\"";
    default: return String((int)impNum(m.k));
  }
}
// valida e salva; in err il motivo se non va
bool impImposta(const Imp &m, String v, String &err) {
  v.trim(); String l = v; l.toLowerCase();
  switch (m.tipo) {
    case I_STR: {
      if (v == "-") v = "";
      if ((int)v.length() > (int)m.mx) { err = "al massimo " + String((int)m.mx) + " caratteri"; return false; }
      if (strcmp(m.k, "pwd") != 0) v.toUpperCase();
      pref.putString(m.k, v); return true;
    }
    case I_BOOL: {
      bool b;
      if (l == "1" || l == "si" || l == "true" || l == "on") b = true;
      else if (l == "0" || l == "no" || l == "false" || l == "off") b = false;
      else { err = "serve 1 o 0"; return false; }
      pref.putBool(m.k, b); return true;
    }
    case I_FLOAT: {
      float f = v.toFloat();
      if (!v.length() || f < m.mn || f > m.mx) { err = "tra " + String(m.mn, 0) + " e " + String(m.mx, 0); return false; }
      pref.putFloat(m.k, f); return true;
    }
    case I_SCELTA: {
      for (int i = 0; i <= (int)m.mx; i++) if (l == scelta(m, i) || l == String(i)) { pref.putInt(m.k, i); return true; }
      err = String("scegli tra: ") + m.scelte; return false;
    }
    default: {
      bool num = v.length() > 0; for (int i = 0; i < (int)v.length(); i++) if (!isDigit(v[i]) && !(i == 0 && v[i] == '-')) num = false;
      int n = v.toInt();
      if (!num || n < (int)m.mn || n > (int)m.mx) { err = "numero tra " + String((int)m.mn) + " e " + String((int)m.mx); return false; }
      pref.putInt(m.k, n); return true;
    }
  }
}
String nomeDispositivo() { String n = impStr("nome"); return n.length() ? n : String(RUOLO_T[ruolo]) + " " + idTesto(mioId); }

// ---------------------------------------------------------------- display
void scrivi(const String &r1, const String &r2, const String &r3 = "", const String &r4 = "", const String &r5 = "") {
  if (!haOled) return;
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setTextWrap(false); oled.setFont(nullptr);
  oled.setTextSize(1); oled.setCursor(0, 0); oled.println(r1);
  oled.setTextSize(2); oled.setCursor(0, 12); oled.println(r2);
  oled.setTextSize(1); oled.setCursor(0, 32); oled.println(r3); oled.setCursor(0, 42); oled.println(r4); oled.setCursor(0, 52); oled.println(r5);
  oled.display();
}
void centra(const String &t, int y, int sz) { oled.setFont(nullptr); oled.setTextSize(sz); int w = t.length() * 6 * sz; oled.setCursor(max(0, (128 - w) / 2), y); oled.print(t); }
void destra(const String &t, int y) { oled.setFont(nullptr); oled.setTextSize(1); oled.setCursor(max(0, 128 - (int)t.length() * 6), y); oled.print(t); }
// scritta piccolissima (font 3x5) con la base della riga a y
void piccolo(const String &t, int x, int y, bool aDestra = false) {
  oled.setFont(&TomThumb); oled.setTextSize(1);
  int16_t x1, y1; uint16_t w, h; oled.getTextBounds(t, 0, 0, &x1, &y1, &w, &h);
  oled.setCursor(aDestra ? 128 - w - x1 : x, y); oled.print(t);
  oled.setFont(nullptr);
}
void versioneAngolo() { piccolo("v" VERSIONE, 0, 63, true); }
// testo centrato, il carattere più grande che ci sta in larghezza e in altezza (dall'alto a yTop, alto al massimo hMax)
void testoAdatto(const String &t, int yTop, int hMax) {
  const GFXfont *F[] = { &FreeSansBold12pt7b, &FreeSansBold9pt7b, &FreeSans9pt7b };
  for (auto *f : F) {
    oled.setFont(f); oled.setTextSize(1);
    int16_t x1, y1; uint16_t w, h; oled.getTextBounds(t, 0, 0, &x1, &y1, &w, &h);
    if (w <= 126 && h <= hMax) { oled.setCursor((128 - w) / 2 - x1, yTop - y1 + (hMax - h) / 2); oled.print(t); oled.setFont(nullptr); return; }
  }
  oled.setFont(nullptr);
  int sz = (int)t.length() * 12 <= 128 && hMax >= 14 ? 2 : 1;
  centra(t, yTop + (hMax - 8 * sz) / 2, sz);
}
// batteria: icona (+ percentuale). Ritorna la larghezza usata
int iconaBatt(int x, int y, bool conTesto = true) {
  uint8_t b = batteria();
  oled.drawRect(x, y, 16, 8, SSD1306_WHITE); oled.fillRect(x + 16, y + 2, 2, 4, SSD1306_WHITE);
  if (b != 255) oled.fillRect(x + 2, y + 2, (12 * min<int>(b, 100)) / 100, 4, SSD1306_WHITE); else oled.drawLine(x + 4, y + 4, x + 12, y + 4, SSD1306_WHITE);
  if (!conTesto) return 18;
  String t = battTesto(b); oled.setFont(nullptr); oled.setTextSize(1); oled.setCursor(x + 21, y); oled.print(t);
  return 21 + t.length() * 6;
}
// batteria in alto a destra
void battAltoDestra() { String t = battTesto(batteria()); iconaBatt(128 - 21 - t.length() * 6, 0); }
void scrittaGrande(const String &a, const String &b, bool inverti) {
  if (!haOled) return;
  oled.ssd1306_command(0xAF); oled.invertDisplay(inverti); oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr);
  oled.setTextSize(2); oled.setCursor(max(0, (128 - (int)a.length() * 12) / 2), 8); oled.print(a);
  oled.setTextSize(b.length() <= 2 ? 3 : 2); int w = b.length() <= 2 ? 18 : 12; oled.setCursor(max(0, (128 - (int)b.length() * w) / 2), 36); oled.print(b);
  oled.display();
}

// ---------------------------------------------------------------- spegnimento chiaro (tasto PWR tenuto premuto)
void (*avvisoSpegni)(int passo) = nullptr;
void preparaSpegnimento() {
  if (!PMU) return;
  PMU->setPowerKeyPressOffTime(XPOWERS_POWEROFF_10S);
  PMU->enableIRQ(PMU->getChipModel() == XPOWERS_AXP2101 ? XPOWERS_AXP2101_PKEY_LONG_IRQ : XPOWERS_AXP192_PKEY_LONG_IRQ);
  PMU->getIrqStatus(); PMU->clearIrqStatus();
}
void spegniOra() {
  esci("{\"spegnimento\":true}");
  for (int k = 3; k > 0; k--) { scrittaGrande("SPENGO", String(k), false); if (avvisoSpegni) avvisoSpegni(k); delay(500); }
  scrittaGrande("SPENTO", "OFF", true); if (avvisoSpegni) avvisoSpegni(0);
  delay(1500);
  if (haOled) { oled.invertDisplay(false); oled.clearDisplay(); oled.display(); oled.ssd1306_command(0xAE); }
  if (PMU) PMU->shutdown();
  esp_deep_sleep_start();
}
void controllaSpegnimento() {
  static uint32_t t = 0;
  if (!PMU || millis() - t < 150) return;
  t = millis();
  PMU->getIrqStatus();
  bool lungo = PMU->isPekeyLongPressIrq();
  PMU->clearIrqStatus();
  if (lungo && millis() > 5000) spegniOra();
}

// pulsante: 1 = premuto corto, 2 = premuto lungo (dopo 1,5 s, senza aspettare il rilascio)
int pulsante() {
  static bool giu = false, lungoFatto = false; static uint32_t da = 0;
  bool p = digitalRead(PULSANTE) == LOW;
  if (p && !giu) { giu = true; lungoFatto = false; da = millis(); }
  if (p && giu && !lungoFatto && millis() - da > 1500) { lungoFatto = true; return 2; }
  if (!p && giu) { giu = false; if (!lungoFatto && millis() - da > 40) return 1; }
  return 0;
}

bool trovaIbeacon(const uint8_t *p, size_t n, uint8_t *u, uint16_t &maj, uint16_t &min_) {
  for (size_t i = 0; i + 1 < n;) {
    uint8_t l = p[i]; if (!l || i + 1 + l > n) break;
    if (p[i + 1] == 0xFF && l >= 26 && p[i + 2] == 0x4C && p[i + 3] == 0x00 && p[i + 4] == 0x02 && p[i + 5] == 0x15) {
      memcpy(u, p + i + 6, 16); maj = (p[i + 22] << 8) | p[i + 23]; min_ = (p[i + 24] << 8) | p[i + 25];
      return true;
    }
    i += 1 + l;
  }
  return false;
}
bool leggiUuid(const char *s, uint8_t *out) {
  int k = 0;
  for (int i = 0; s[i] && k < 32; i++) {
    char c = s[i]; if (c == '-') continue;
    int v = (c >= '0' && c <= '9') ? c - '0' : (c >= 'a' && c <= 'f') ? c - 'a' + 10 : (c >= 'A' && c <= 'F') ? c - 'A' + 10 : -1;
    if (v < 0) return false;
    if (k % 2 == 0) out[k / 2] = v << 4; else out[k / 2] |= v;
    k++;
  }
  return k == 32;
}

// ---------------------------------------------------------------- coordinate UTM (WGS84)
struct Utm { int zona; char banda; double E, N; };
Utm aUtm(double lat, double lon) {
  Utm u; u.zona = (int)((lon + 180) / 6) + 1;
  const char *bande = "CDEFGHJKLMNPQRSTUVWX"; u.banda = bande[constrain((int)((lat + 80) / 8), 0, 19)];
  const double a = 6378137.0, f = 1 / 298.257223563, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  double phi = lat * DEG_TO_RAD, lam = lon * DEG_TO_RAD, lam0 = ((u.zona - 1) * 6 - 180 + 3) * DEG_TO_RAD;
  double sp = sin(phi), cp = cos(phi), tp = tan(phi);
  double Nn = a / sqrt(1 - e2 * sp * sp), T = tp * tp, C = ep2 * cp * cp, A = cp * (lam - lam0);
  double M = a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256) * phi - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 * e2 * e2 / 1024) * sin(2 * phi)
                  + (15 * e2 * e2 / 256 + 45 * e2 * e2 * e2 / 1024) * sin(4 * phi) - (35 * e2 * e2 * e2 / 3072) * sin(6 * phi));
  u.E = k0 * Nn * (A + (1 - T + C) * A * A * A / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * pow(A, 5) / 120) + 500000;
  u.N = k0 * (M + Nn * tp * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * pow(A, 4) / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * pow(A, 6) / 720));
  if (lat < 0) u.N += 10000000;
  return u;
}
// "32T 372412 4991234"
String utmTesto(double la, double lo) { Utm u = aUtm(la, lo); char b[24]; snprintf(b, sizeof(b), "%d%c %06ld %07ld", u.zona, u.banda, (long)lround(u.E), (long)lround(u.N)); return String(b); }

// ---------------------------------------------------------------- LoRa
SX1276 r78 = new Module(LORA_CS, LORA_DIO0, LORA_RST, LORA_DIO1, SPI);
SX1262 r62 = new Module(LORA_CS, LORA_DIO1, LORA_RST, 32, SPI);
SX1268 r68 = new Module(LORA_CS, LORA_DIO1, LORA_RST, 32, SPI);
SX126x *r6 = nullptr;
bool is68 = false;
const char *chipRadio = "nessuno";
struct Radio {
  int transmit(uint8_t *p, size_t n) { return is68 ? r6->transmit(p, n) : r78.transmit(p, n); }
  int startReceive() { return is68 ? r6->startReceive() : r78.startReceive(); }
  size_t getPacketLength() { return is68 ? r6->getPacketLength() : r78.getPacketLength(); }
  int readData(uint8_t *p, size_t n) { return is68 ? r6->readData(p, n) : r78.readData(p, n); }
  float getRSSI() { return is68 ? r6->getRSSI() : r78.getRSSI(); }
  float getSNR() { return is68 ? r6->getSNR() : r78.getSNR(); }
} radio;
volatile bool arrivato = false;
volatile uint32_t nIrq = 0;
int statoLoRa = -999, ultimoTx = 1;
void IRAM_ATTR suArrivo() { arrivato = true; nIrq++; }
String diagnosi = "";
String leggiDiagnosi() {
  bool on = false; int mv = 0;
  if (PMU) {
    uint8_t ch = PMU->getChipModel() == XPOWERS_AXP2101 ? (uint8_t)XPOWERS_ALDO2 : (uint8_t)XPOWERS_LDO2;
    on = PMU->isPowerChannelEnable(ch); mv = PMU->getPowerChannelVoltage(ch);
  }
  pinMode(LORA_CS, OUTPUT); digitalWrite(LORA_CS, HIGH);
  pinMode(LORA_RST, OUTPUT); digitalWrite(LORA_RST, LOW); delay(5); digitalWrite(LORA_RST, HIGH); delay(20);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(LORA_CS, LOW); SPI.transfer(0x42); uint8_t v = SPI.transfer(0x00); digitalWrite(LORA_CS, HIGH);
  SPI.endTransaction();
  char b[48]; snprintf(b, sizeof(b), "V%s %d r42=%02X", on ? "on" : "OFF", mv, v);
  return String(b);
}
float frequenza = LORA_FREQ; int potenzaLoRa = LORA_POTENZA;
bool accendiLoRa() {
  frequenza = impNum("freq");
  // potenza secondo la banda (regole europee): 869,4-869,65 MHz fino a 500 mW; resto della 868 fino a 25 mW -> 14 dBm; 433 -> 10 dBm
  potenzaLoRa = (frequenza >= 869.4 && frequenza <= 869.65) ? LORA_POTENZA : (frequenza >= 863 && frequenza < 870) ? 14 : 10;
  if (PMU) {
    uint8_t ch = PMU->getChipModel() == XPOWERS_AXP2101 ? (uint8_t)XPOWERS_ALDO2 : (uint8_t)XPOWERS_LDO2;
    PMU->disablePowerOutput(ch); delay(250);
    PMU->setPowerChannelVoltage(ch, 3300); PMU->enablePowerOutput(ch); delay(250);
  }
  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI);
  diagnosi = leggiDiagnosi();
  Serial.println("Diagnosi radio: " + diagnosi);
  int st = -1;
  for (int k = 0; k < (diagnosi.endsWith("=12") ? 3 : 1) && st != RADIOLIB_ERR_NONE; k++) { if (k) delay(300); st = r78.begin(frequenza, LORA_BW, LORA_SF, LORA_CR, LORA_SYNC, potenzaLoRa, 8, 0); }
  if (st == RADIOLIB_ERR_NONE) {
    is68 = false; chipRadio = "SX1276";
    r78.setCRC(true); r78.setPacketReceivedAction(suArrivo);
  } else {
    struct Prova { SX126x *m; const char *nome; float tcxo; } prove[] = {
      { &r62, "SX1262", 1.6 }, { &r68, "SX1268", 1.6 }, { &r62, "SX1262", 1.8 }, { &r68, "SX1268", 1.8 }, { &r62, "SX1262", 0 }, { &r68, "SX1268", 0 } };
    for (auto &q : prove) {
      if (q.m == &r62) st = r62.begin(frequenza, LORA_BW, LORA_SF, LORA_CR, LORA_SYNC, potenzaLoRa, 8, q.tcxo);
      else st = r68.begin(frequenza, LORA_BW, LORA_SF, LORA_CR, LORA_SYNC, potenzaLoRa, 8, q.tcxo);
      if (st == RADIOLIB_ERR_NONE) { is68 = true; r6 = q.m; chipRadio = q.nome; r6->setDio2AsRfSwitch(true); r6->setCRC(2); r6->setPacketReceivedAction(suArrivo); break; }
    }
  }
  statoLoRa = st;
  Serial.printf("LoRa %.3f MHz, %d dBm, radio %s: %s (%d)\n", frequenza, potenzaLoRa, chipRadio, st == RADIOLIB_ERR_NONE ? "ok" : "NON partita", st);
  return st == RADIOLIB_ERR_NONE;
}
uint32_t ultimoRx = 0; int txFalliti = 0; uint32_t nRiavviiRadio = 0, nTrasmessi = 0;
int trasmetti(const uint8_t *p, size_t n) {
  int st = radio.transmit((uint8_t *)p, n);
  ultimoTx = st; txFalliti = st == RADIOLIB_ERR_NONE ? 0 : txFalliti + 1; nTrasmessi++;
  arrivato = false;
  radio.startReceive();
  return st;
}
// guardiano della radio: la riaccende se non è partita, se due invii falliscono o se il chip non risponde più
void vigilaRadio() {
  static uint32_t ultimo = 0, ultimoAscolto = 0; uint32_t ora = millis();
  if (ora - ultimo < 15000) return; ultimo = ora;
  bool rotta = statoLoRa != 0 || txFalliti >= 2;
  if (!rotta && !is68) {
    SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
    digitalWrite(LORA_CS, LOW); SPI.transfer(0x42); uint8_t v = SPI.transfer(0x00); digitalWrite(LORA_CS, HIGH);
    SPI.endTransaction();
    if (v != 0x12) rotta = true;
  }
  if (rotta) {
    Serial.println("RADIO: non risponde, la riaccendo");
    accendiLoRa(); txFalliti = 0; nRiavviiRadio++;
    if (statoLoRa == 0) radio.startReceive();
    return;
  }
  if (ora - ultimoRx > 120000 && ora - ultimoAscolto > 120000) { ultimoAscolto = ora; radio.startReceive(); }
}

// ---------------------------------------------------------------- pacchetti LoRa (stesso formato del firmware 1.x)
//  T_STATO stato di una bandiera: 3-4 id · 5 progressivo · 6 batteria · 7 blu · 8 rossi · 9 quanti tag seguono · 10-13 lat · 14-17 lon
//          18 chi tiene l'area · 19 chi sta conquistando · 20 % · 21 bit (0 contesa, 1 posizione fissa, 2 spostata) · 22 soglia · 23-24 tempo
//          poi 4 byte per tag: minor (2), major (1), rssi (1)
//  T_PAT   posizione di una pattuglia: 3-4 id · 5 progressivo · 6 batteria · 7-10 lat · 11-14 lon · 15 satelliti · 16 hdop×10 · 17 bit0 valida
//  T_MSG   chat · T_ANN annuncio (nome, ruolo, batteria) · T_RISP risposta
#define T_STATO 2
#define T_PAT 3
#define T_MSG 4
#define T_ANN 5
#define T_CMD 0x10
#define T_RISP 0x11
#define TESTA 25
#define CHAT_TTL 2
#define CHAT_MAX 160

// ---- chat
struct ChatVisto { uint16_t da; uint8_t tipo, seq; };
ChatVisto chatVisti[48]; int chatVi = 0;
bool chatGiaVisto(uint16_t da, uint8_t tipo, uint8_t seq) {
  for (auto &v : chatVisti) if (v.da == da && v.tipo == tipo && v.seq == seq) return true;
  chatVisti[chatVi] = { da, tipo, seq }; chatVi = (chatVi + 1) % 48; return false;
}
uint8_t chatRip[16 + CHAT_MAX]; size_t chatRipN = 0; uint32_t chatRipAlle = 0;
void (*chatCb)(const uint8_t *p, size_t n, float rssi) = nullptr;
bool chatRipete = false;
bool chatGiaVistoUltimo = false;
uint32_t nRipetuti = 0;
bool chatRicevi(uint8_t *p, size_t n, float rssi) {
  if (n < 9 || p[0] != 'A' || p[1] != 'C' || (p[2] != T_MSG && p[2] != T_ANN)) return false;
  uint16_t da = (p[3] << 8) | p[4];
  if (da == mioId) return true;
  uint8_t tipo = p[2] == T_ANN ? 9 : (n > 7 ? p[7] : 0);
  bool giaVisto = chatGiaVisto(da, tipo, p[5]);
  if (!giaVisto && chatRipete && p[6] > 0 && !chatRipN && n <= sizeof(chatRip)) { memcpy(chatRip, p, n); chatRip[6]--; chatRipN = n; chatRipAlle = millis() + random(200, 1400); }
  chatGiaVistoUltimo = giaVisto;
  if (chatCb && (!giaVisto || (p[2] == T_MSG && tipo == 2))) chatCb(p, n, rssi);
  return true;
}
void chatLoop() { if (chatRipN && millis() >= chatRipAlle) { trasmetti(chatRip, chatRipN); chatRipN = 0; nRipetuti++; } }
uint8_t chatSeq = 0;
uint8_t chatInvia(uint8_t tipo, uint8_t faz, uint16_t a, uint8_t seqConf, const String &nome, const String &testo, uint8_t *copia = nullptr, size_t *copiaN = nullptr) {
  String t2 = testo; if (t2.length() > 60) { int k = 60; while (k > 0 && ((uint8_t)t2[k] & 0xC0) == 0x80) k--; t2 = t2.substring(0, k); }   // max 60 caratteri di testo
  String corpo = nome.substring(0, 16) + "\t" + t2; int n = min((int)corpo.length(), CHAT_MAX);
  while (n > 0 && n < (int)corpo.length() && ((uint8_t)corpo[n] & 0xC0) == 0x80) n--;
  uint8_t p[12 + CHAT_MAX]; chatSeq++;
  p[0] = 'A'; p[1] = 'C'; p[2] = T_MSG; p[3] = mioId >> 8; p[4] = mioId & 0xFF; p[5] = chatSeq; p[6] = CHAT_TTL; p[7] = tipo; p[8] = faz;
  p[9] = a >> 8; p[10] = a & 0xFF; p[11] = seqConf; memcpy(p + 12, corpo.c_str(), n);
  chatGiaVisto(mioId, tipo, chatSeq);
  trasmetti(p, 12 + n);
  if (copia) { memcpy(copia, p, 12 + n); *copiaN = 12 + n; }
  return chatSeq;
}
// annuncio: chi sono (nome), che ruolo ho, fazione e batteria. Byte 7: fazione nei 4 bit bassi, ruolo nei 4 alti
void annuncia(uint8_t faz) {
  String nome = nomeDispositivo();
  uint8_t p[9 + 32]; int n = min((int)nome.length(), 32); static uint8_t sq = 0; sq++;
  p[0] = 'A'; p[1] = 'C'; p[2] = T_ANN; p[3] = mioId >> 8; p[4] = mioId & 0xFF; p[5] = sq; p[6] = CHAT_TTL; p[7] = (faz & 0x0F) | (ruolo << 4); p[8] = batteria(); memcpy(p + 9, nome.c_str(), n);
  chatGiaVisto(mioId, 9, sq);
  trasmetti(p, 9 + n);
}
const char *chatTipo(uint8_t t) { return t == 0 ? "globale" : t == 1 ? "fazione" : t == 2 ? "diretto" : "conferma"; }
String chatJson(const uint8_t *p, size_t n, float rssi) {
  uint16_t da = (p[3] << 8) | p[4];
  if (p[2] == T_ANN) {
    String nome = pulito(String((const char *)p + 9).substring(0, n - 9));
    uint8_t r = p[7] >> 4;
    return "{\"lora\":{\"id\":\"" + idTesto(da) + "\",\"nome\":\"" + nome + "\",\"ruolo\":\"" + (r < N_RUOLI ? RUOLO_K[r] : "?") + "\",\"f\":\"" + nomeFaz(p[7] & 0x0F) + "\",\"batt\":" + String(p[8]) + ",\"rssi\":" + String((int)rssi) + ",\"hop\":" + String(CHAT_TTL - p[6]) + "}}";
  }
  char buf[CHAT_MAX + 1]; int m = min((int)n - 12, CHAT_MAX); if (m < 0) m = 0; memcpy(buf, p + 12, m); buf[m] = 0;
  String corpo = buf; int tab = corpo.indexOf('\t');
  String nome = pulito(tab >= 0 ? corpo.substring(0, tab) : String("?")), testo = pulito(tab >= 0 ? corpo.substring(tab + 1) : corpo);
  return "{\"chat\":{\"da\":\"" + idTesto(da) + "\",\"seq\":" + String(p[5]) + ",\"nome\":\"" + nome + "\",\"f\":\"" + nomeFaz(p[8]) + "\",\"tipo\":\"" + chatTipo(p[7]) + "\",\"a\":\"" + idTesto((p[9] << 8) | p[10]) +
         "\",\"testo\":\"" + testo + "\",\"rssi\":" + String((int)rssi) + ",\"hop\":" + String(CHAT_TTL - p[6]) + "}}";
}
struct ChatAttesa { bool on; uint8_t p[16 + CHAT_MAX]; size_t n; uint8_t seq; uint16_t a; int tent; uint32_t prox; } chatAtt = { false };
void chatRiprova() {
  if (!chatAtt.on || millis() < chatAtt.prox) return;
  if (chatAtt.tent >= 3) { chatAtt.on = false; esci("{\"fallito\":{\"seq\":" + String(chatAtt.seq) + ",\"a\":\"" + idTesto(chatAtt.a) + "\"}}"); return; }
  chatAtt.tent++; chatAtt.prox = millis() + 7000 + random(0, 2000); trasmetti(chatAtt.p, chatAtt.n);
}
// "chat g|f|d <id destinatario o -> <testo>" dall'app
void chatDaApp(const String &c, uint8_t faz, const String &nome) {
  String r = c.substring(4); r.trim();
  int sp = r.indexOf(' '); if (sp < 0) return; String tt = r.substring(0, sp); r = r.substring(sp + 1);
  sp = r.indexOf(' '); if (sp < 0) return; String dest = r.substring(0, sp), testo = r.substring(sp + 1); testo.trim();
  if (!testo.length()) return;
  uint8_t tipo = tt == "f" ? 1 : tt == "d" ? 2 : 0;
  if (tipo == 1 && !faz) { registro("Per il canale di fazione serve la fazione (impostala da Workbench)"); return; }
  uint16_t a = tipo == 2 ? (uint16_t)strtoul(dest.c_str(), nullptr, 16) : 0;
  uint8_t sq = chatInvia(tipo, faz, a, 0, nome, testo, chatAtt.p, &chatAtt.n);
  if (tipo == 2) { chatAtt.on = true; chatAtt.seq = sq; chatAtt.a = a; chatAtt.tent = 1; chatAtt.prox = millis() + 7000 + random(0, 2000); }
  esci("{\"inviato\":{\"seq\":" + String(sq) + ",\"tipo\":\"" + chatTipo(tipo) + "\",\"a\":\"" + idTesto(a) + "\",\"da\":\"" + idTesto(mioId) + "\",\"testo\":\"" + pulito(testo) + "\"}}");
}
bool chatPerMe(const uint8_t *p, uint8_t miaFaz) {
  if (p[2] == T_ANN) return true;
  uint8_t tipo = p[7]; uint16_t a = (p[9] << 8) | p[10];
  return tipo == 0 || (tipo == 1 && miaFaz && p[8] == miaFaz) || ((tipo == 2 || tipo == 3) && a == mioId);
}
bool chatConferme(const uint8_t *p, uint8_t faz, const String &nome) {
  if (p[2] != T_MSG) return false;
  uint16_t da = (p[3] << 8) | p[4], a = (p[9] << 8) | p[10];
  if (p[7] == 3 && a == mioId) {
    if (chatAtt.on && chatAtt.a == da && chatAtt.seq == p[11]) chatAtt.on = false;
    esci("{\"ok\":{\"seq\":" + String(p[11]) + ",\"da\":\"" + idTesto(da) + "\"}}");
    return true;
  }
  if (p[7] == 2 && a == mioId) { delay(random(30, 250)); chatInvia(3, faz, da, p[5], nome, ""); }
  return false;
}

// ---- rete a maglia: ripetono bandiere, pattuglie e ripetitori (da 1 a 10 salti, impostazione "salti")
// Primo byte: 'A' = originale; 0xE0 + n = copia a cui restano n salti. Ognuno ripete lo stesso messaggio al massimo una volta;
// se ne sente già 2 copie da altri, lascia perdere.
struct RelVisto { uint32_t h, t; uint8_t copie; bool fatto; } relVisti[40]; int relN = 0;
struct RelCoda { uint8_t b[120]; uint8_t n; uint32_t quando, h; } relCoda[4]; int relNc = 0;
int saltiRete = 3;
uint32_t relHash(const uint8_t *p, size_t n) { uint32_t h = 2166136261u; for (size_t i = 1; i < n; i++) { h ^= p[i]; h *= 16777619u; } return h ^ n; }
RelVisto *relCerca(uint32_t h, bool crea) {
  uint32_t ora = millis();
  for (int i = 0; i < relN; i++) if (relVisti[i].h == h && ora - relVisti[i].t < 90000) return &relVisti[i];
  if (!crea) return nullptr;
  int k = relN < 40 ? relN++ : (int)(ora % 40); relVisti[k] = { h, ora, 0, false }; return &relVisti[k];
}
int relNormalizza(uint8_t *p, size_t n) {
  if (n < 3 || p[1] != 'C') return -1;
  int resta;
  if (p[0] == 'A') return -1;
  else if (p[0] == 'a') resta = 0;
  else if ((p[0] & 0xF0) == 0xE0) resta = p[0] & 0x0F;
  else return -1;
  p[0] = 'A';
  RelVisto *v = relCerca(relHash(p, n), true); if (v->copie < 250) v->copie++;
  return resta;
}
void relAccoda(const uint8_t *p, size_t n, int resta) {
  if (n < 5 || n > 120 || p[0] != 'A' || p[1] != 'C') return;
  uint8_t t = p[2]; if (t != T_STATO && t != T_PAT && t != T_CMD && t != T_RISP && t != 6) return;
  if ((((uint16_t)p[3] << 8) | p[4]) == mioId) return;
  int budget = resta < 0 ? saltiRete - 1 : resta - 1;
  if (budget < 0) return;
  uint32_t h = relHash(p, n); RelVisto *v = relCerca(h, true);
  if (v->fatto || relNc >= 4) return;
  v->fatto = true;
  RelCoda &c = relCoda[relNc++]; memcpy(c.b, p, n); c.b[0] = 0xE0 | (uint8_t)min(budget, 15); c.n = n; c.h = h; c.quando = millis() + random(300, 1500);
}
void relLoop() {
  if (!relNc || millis() < relCoda[0].quando) return;
  RelVisto *v = relCerca(relCoda[0].h, false);
  if (!(v && v->copie >= 2)) { trasmetti(relCoda[0].b, relCoda[0].n); nRipetuti++; }
  for (int i = 1; i < relNc; i++) relCoda[i - 1] = relCoda[i];
  relNc--; if (relNc) relCoda[0].quando = max<uint32_t>(relCoda[0].quando, millis() + (uint32_t)random(200, 700));
}
// legge un pacchetto arrivato; true se c'è (in p, n, rssi, snr). Lo mette anche in coda per la ripetizione se "ripeti"
bool leggiPacchetto(uint8_t *p, size_t cap, size_t &n, float &rs, float &sn, bool ripeti, bool &eraCopia) {
  if (!arrivato) return false;
  arrivato = false;
  size_t len = radio.getPacketLength();
  int st = radio.readData(p, min(len, cap));
  rs = radio.getRSSI(); sn = radio.getSNR();
  radio.startReceive();
  if (st != RADIOLIB_ERR_NONE) { n = 0; eraCopia = false; return true; }
  ultimoRx = millis();
  n = min(len, cap);
  int resta = relNormalizza(p, n); eraCopia = resta >= 0;
  if (ripeti) relAccoda(p, n, resta);
  return true;
}

// ================================================================ comandi comuni (Workbench)
String infoJson() {
  String s = "{\"wb\":\"info\",\"fw\":\"" VERSIONE "\",\"id\":\"" + idTesto(mioId) + "\",\"ble\":\"" + nomeBle() + "\",\"ruolo\":\"" + RUOLO_K[ruolo] + "\",\"nome\":\"" + pulito(nomeDispositivo()) +
             "\",\"batt\":" + String(batteria()) + ",\"mv\":" + String(battMv()) + ",\"pmu\":\"" + pmuNome + "\",\"oled\":" + (haOled ? "true" : "false");
  if (conLoRa()) s += ",\"radio\":\"" + String(chipRadio) + "\",\"lora\":" + String(statoLoRa) + ",\"dbm\":" + String(potenzaLoRa) + ",\"ripetuti\":" + String(nRipetuti);
  s += ",\"cfg\":{"; bool primo = true;
  for (int i = 0; i < N_IMP; i++) { if (!delRuolo(IMP[i])) continue; s += String(primo ? "" : ",") + "\"" + IMP[i].k + "\":" + impJson(IMP[i]); primo = false; }
  return s + "}}";
}
String schemaJson() {
  const char *TIPI[] = { "int", "bool", "testo", "decimale", "scelta" };
  String s = "{\"wb\":\"schema\",\"ruolo\":\"" + String(RUOLO_K[ruolo]) + "\",\"ruoli\":[\"bandiera\",\"hq\",\"pattuglia\",\"ripetitore\",\"prog\"],\"imp\":[";
  bool primo = true;
  for (int i = 0; i < N_IMP; i++) {
    const Imp &m = IMP[i]; if (!delRuolo(m)) continue;
    s += String(primo ? "" : ",") + "{\"k\":\"" + m.k + "\",\"tipo\":\"" + TIPI[m.tipo] + "\",\"nome\":\"" + m.nome + "\",\"min\":" + String(m.mn, m.tipo == I_FLOAT ? 3 : 0) + ",\"max\":" + String(m.mx, m.tipo == I_FLOAT ? 3 : 0) + ",\"def\":\"" + m.def + "\"";
    if (m.scelte) { s += ",\"scelte\":[\""; String x = m.scelte; x.replace("|", "\",\""); s += x + "\"]"; }
    s += "}"; primo = false;
  }
  return s + "]}";
}
void ricaricaRuolo();      // ogni ruolo rilegge le sue impostazioni
bool comandoRuolo(const String &c);   // comandi propri del ruolo
void comandoGenerale(String c) {
  c.trim(); if (!c.length()) return;
  String low = c; low.toLowerCase();
  int sp = low.indexOf(' '); String k = sp < 0 ? low : low.substring(0, sp), resto = sp < 0 ? "" : c.substring(sp + 1); resto.trim();
  if (k == "info" || k == "get") { esci(infoJson()); return; }
  if (k == "schema") { esci(schemaJson()); return; }
  if (k == "ruolo") {
    String r = resto; r.toLowerCase(); if (r == "iniettore" || r == "beacon") r = "prog";
    for (int i = 0; i < N_RUOLI; i++) if (r == RUOLO_K[i]) {
      pref.putUChar("ruolo", i);
      esci("{\"wb\":\"ruolo\",\"ruolo\":\"" + r + "\",\"riavvio\":true}");
      scrittaGrande("RUOLO", String(RUOLO_T[i]).substring(0, 10), false);
      delay(800); ESP.restart();
    }
    esci("{\"wb\":\"errore\",\"testo\":\"ruolo sconosciuto: bandiera, hq, pattuglia, ripetitore, prog, nessuno\"}");
    return;
  }
  if (k == "set") {
    int s2 = resto.indexOf(' '); String kk = s2 < 0 ? resto : resto.substring(0, s2), v = s2 < 0 ? "" : resto.substring(s2 + 1); kk.toLowerCase();
    const Imp *m = impDi(kk);
    if (!m || !delRuolo(*m)) { esci("{\"wb\":\"errore\",\"k\":\"" + pulito(kk) + "\",\"testo\":\"impostazione che questo ruolo non ha\"}"); return; }
    String err;
    if (!impImposta(*m, v, err)) { esci("{\"wb\":\"errore\",\"k\":\"" + kk + "\",\"testo\":\"" + pulito(err) + "\"}"); return; }
    esci("{\"wb\":\"ok\",\"k\":\"" + kk + "\",\"v\":" + impJson(*m) + "}");
    if (kk == "nome") rinominaBle();
    ricaricaRuolo();
    esci(infoJson());
    return;
  }
  if (k == "ripristina") {
    for (int i = 0; i < N_IMP; i++) pref.remove(IMP[i].k);
    rinominaBle();
    esci("{\"wb\":\"ok\",\"k\":\"ripristina\"}");
    ricaricaRuolo();
    esci(infoJson());
    return;
  }
  if (k == "riavvia") { esci("{\"wb\":\"riavvio\"}"); delay(300); ESP.restart(); }
  if (k == "gpsreset") {
    // u-blox: impostazioni di fabbrica (CFG-CFG: cancella e ricarica tutto) + partenza a freddo (CFG-RST, cancella effemeridi/almanacco)
    if (ruolo != R_PATTUGLIA && ruolo != R_BANDIERA) { esci("{\"wb\":\"errore\",\"testo\":\"solo pattuglia e bandiera hanno il GPS acceso\"}"); return; }
    auto ubx = [](uint8_t cl, uint8_t id, const uint8_t *pl, uint16_t n) {
      uint8_t a = 0, b = 0; uint8_t h[4] = { cl, id, (uint8_t)(n & 0xFF), (uint8_t)(n >> 8) };
      for (int i = 0; i < 4; i++) { a += h[i]; b += a; }
      for (int i = 0; i < n; i++) { a += pl[i]; b += a; }
      Serial1.write(0xB5); Serial1.write(0x62); Serial1.write(h, 4); Serial1.write(pl, n); Serial1.write(a); Serial1.write(b); Serial1.flush();
    };
    const uint8_t cfg[13] = { 0x1F, 0x1F, 0, 0,  0, 0, 0, 0,  0x1F, 0x1F, 0, 0,  0x17 };
    const uint8_t rst[4] = { 0xFF, 0xFF, 0x02, 0 };
    ubx(0x06, 0x09, cfg, 13); delay(300);
    ubx(0x06, 0x04, rst, 4);
    esci("{\"wb\":\"ok\",\"k\":\"gpsreset\",\"testo\":\"GPS riportato ai valori di fabbrica e ripartito a freddo: lascialo all'aperto 5-15 minuti\"}");
    return;
  }
  if (comandoRuolo(c)) return;
  esci("{\"wb\":\"errore\",\"testo\":\"comando sconosciuto: " + pulito(c.substring(0, 40)) + "\"}");
}
// righe da USB e da Bluetooth
bool usbVisto = false;
void leggiComandi() {
  static String buf;
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\r') continue;
    if (ch == '\n') { String r = buf; buf = ""; usbVisto = true; comandoGenerale(r); continue; }
    if (buf.length() < 220) buf += ch;
  }
  String bl; portENTER_CRITICAL(&muxBle); bl = daBle; daBle = ""; portEXIT_CRITICAL(&muxBle);
  // il Bluetooth arriva a pezzi da 20 byte: un comando è finito solo con l'"a capo".
  // Senza "a capo" (qualche app) vale dopo 1,5 s di silenzio, non prima: prima tagliava i messaggi lunghi della chat
  static String bb; static uint32_t ultimoPezzo = 0;
  if (bl.length()) { bb += bl; ultimoPezzo = millis(); }
  int nl; while ((nl = bb.indexOf('\n')) >= 0) { String r = bb.substring(0, nl); bb = bb.substring(nl + 1); comandoGenerale(r); }
  if (bb.length() && millis() - ultimoPezzo > 1500) { String r = bb; bb = ""; comandoGenerale(r); }
  if (bb.length() > 400) bb = "";
}

// ================================================================ NESSUN RUOLO
namespace Nessuno {
void schermo() {
  if (!haOled) return;
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE);
  oled.setFont(nullptr); oled.setTextSize(1); oled.setCursor(0, 0); oled.print(nomeBle());
  battAltoDestra();
  testoAdatto("NON", 11, 14); testoAdatto("CONFIGURATO", 26, 14);
  centra("tieni il tasto: ruolo", 44, 1);
  piccolo("BT: " + nomeBle(), 0, 63);
  versioneAngolo();
  oled.display();
}
void setup() { spegniRadio(); spegniGps(); avviaBle(); schermo(); }
void menu();
void loop() {
  if (pulsante() == 2) menu();
  static uint32_t t = 0; if (millis() - t > 2000) { t = millis(); schermo(); }
  delay(20);
}
}

// ================================================================ BANDIERA (conquista pura)
namespace Ban {
TinyGPSPlus gps;
#define POS_N 60
double mLat = 0, mLon = 0; int nPos = 0, fuori = 0; uint32_t spostataDa = 0;
bool posFissa() { return nPos >= 10; }
bool spostata() { return spostataDa && millis() - spostataDa < 600000UL; }
void aggiornaPos() {
  if (!gps.location.isUpdated()) return;
  double la = gps.location.lat(), lo = gps.location.lng();
  if (!gps.hdop.isValid() || gps.hdop.hdop() > 2.5 || gps.satellites.value() < 5) return;
  if (posFissa()) {
    double d = TinyGPSPlus::distanceBetween(la, lo, mLat, mLon);
    if (d > 25) { if (++fuori >= 20) { nPos = 0; fuori = 0; spostataDa = millis() | 1; } return; }
    fuori = 0;
  }
  if (nPos < POS_N) { nPos++; mLat += (la - mLat) / nPos; mLon += (lo - mLon) / nPos; }
  else { mLat += (la - mLat) / POS_N; mLon += (lo - mLon) / POS_N; }
}
Adafruit_NeoPixel led(NUM_LED, PIN_LED, NEO_GRB + NEO_KHZ800);
struct Tag { uint16_t minor; uint8_t major; float rssi; uint32_t visto; };
#define MAX_TAG 64
Tag tags[MAX_TAG]; int nTag = 0;
portMUX_TYPE muxTag = portMUX_INITIALIZER_UNLOCKED;
uint8_t uuid[16];
uint8_t seq = 0;
uint32_t ultimoInvio = 0, invioMs = INVIO_MS;
bool urgente = false;
int soglia = SOGLIA_RSSI, tempoConq = CONQUISTA_S, luce = LUCE;
uint32_t validoMs = TAG_VALIDO_MS;
bool muto = false, buzBasso = BUZZER_BASSO;
uint8_t owner = 0, progF = 0; float prog = 0; bool contesa = false;
uint8_t blu = 0, rossi = 0;
uint32_t bipLungoFino = 0, testFino = 0, gpsBipFino = 0;
// mortaio (dalla Sala HQ): 1 = colpita (12 s di allarme), 2 = colpi vicini (5 s), 3 = lontano (niente)
uint8_t colpoTipo = 0; int colpoDist = 0; uint32_t colpoDa = 0;
#define COLPITA_MS 12000
#define VICINO_MS 5000
bool allarme() { return colpoDa && ((colpoTipo == 1 && millis() - colpoDa < COLPITA_MS) || (colpoTipo == 2 && millis() - colpoDa < VICINO_MS)); }
void colpo(const String &v) {
  int a = v.indexOf(' '), b2 = a < 0 ? -1 : v.indexOf(' ', a + 1);
  int d = v.length() ? v.toInt() : 0, let = a > 0 ? v.substring(a + 1).toInt() : 15, vic = b2 > 0 ? v.substring(b2 + 1).toInt() : 40;
  if (let <= 0) let = 15; if (vic < let) vic = 40;
  colpoDist = max(0, d); colpoTipo = d <= let ? 1 : d <= vic ? 2 : 3; colpoDa = millis(); urgente = true;
  Serial.printf("MORTAIO: %s a %d m\n", colpoTipo == 1 ? "COLPITA" : colpoTipo == 2 ? "vicino" : "lontano", colpoDist);
}

void carica() {
  soglia = impNum("soglia"); tempoConq = impNum("tempo"); validoMs = (uint32_t)impNum("uscita") * 1000UL; luce = impNum("luce");
  muto = impNum("muto"); buzBasso = impNum("buzinv"); invioMs = (uint32_t)impNum("ogni") * 1000UL; saltiRete = impNum("salti");
}
void registra(uint16_t minor, uint8_t major, int rssi) {
  uint32_t ora = millis();
  portENTER_CRITICAL(&muxTag);
  int i = 0;
  for (; i < nTag; i++) if (tags[i].minor == minor && tags[i].major == major) break;
  if (i == nTag) { if (nTag < MAX_TAG) { tags[nTag] = { minor, major, (float)rssi, ora }; nTag++; } }
  else { tags[i].rssi = (ora - tags[i].visto > validoMs) ? rssi : tags[i].rssi * 0.6f + rssi * 0.4f; tags[i].visto = ora; }
  portEXIT_CRITICAL(&muxTag);
}
class Ascolto : public NimBLEAdvertisedDeviceCallbacks {
  void onResult(NimBLEAdvertisedDevice *d) override {
    uint8_t u[16]; uint16_t major, minor;
    if (!trovaIbeacon(d->getPayload(), d->getPayloadLength(), u, major, minor)) return;
    if (memcmp(u, uuid, 16) != 0 || (major != 1 && major != 2)) return;
    registra(minor, (uint8_t)major, d->getRSSI());
  }
};
void conta() {
  uint32_t ora = millis(); uint8_t b = 0, r = 0;
  portENTER_CRITICAL(&muxTag);
  for (int i = 0; i < nTag; i++) {
    Tag &t = tags[i];
    if (ora - t.visto > 5 * validoMs) { tags[i] = tags[nTag - 1]; nTag--; i--; continue; }
    if (ora - t.visto < validoMs && t.rssi >= soglia) { if (t.major == 1) b++; else if (t.major == 2) r++; }
  }
  portEXIT_CRITICAL(&muxTag);
  blu = b; rossi = r;
}
// conquista a differenza: 3 rossi e 1 blu = i rossi avanzano come se fossero 2; pari = contesa, tutto fermo
void passoConquista(float dt) {
  uint8_t b0 = blu, r0 = rossi; bool c0 = contesa;
  conta();
  contesa = blu && blu == rossi;
  if (b0 != blu || r0 != rossi || c0 != contesa) urgente = true;
  if (contesa) return;
  uint8_t X = blu > rossi ? 1 : rossi > blu ? 2 : 0, n = blu > rossi ? blu - rossi : rossi - blu;
  if (!X) { if (prog > 0) { prog -= dt / 2; if (prog <= 0) { prog = 0; progF = 0; } } return; }
  if (X == owner) { if (prog > 0) { prog -= dt; if (prog <= 0) { prog = 0; progF = 0; } } return; }
  if (progF != X) { progF = X; prog = 0; urgente = true; }
  prog += min(2.0f, 1.0f + 0.5f * (n - 1)) * dt;
  if (prog >= tempoConq) { owner = X; prog = 0; progF = 0; bipLungoFino = millis() + 1500; urgente = true; Serial.printf("CONQUISTATA dai %s\n", nomeFaz(X)); }
}
uint32_t coloreDi(uint8_t f, int lum) {
  if (f == 1) return led.Color(0, lum / 4, lum);
  if (f == 2) return led.Color(lum, 0, 0);
  return led.Color(lum / 6, lum / 6, lum / 6);
}
void disegnaLuce() {
  uint32_t ora = millis();
  led.setBrightness(constrain(luce, 5, 255));
  if (allarme()) {
    bool on = colpoTipo == 1 ? (ora / 90) % 2 : (ora / 250) % 2;
    uint32_t c = colpoTipo == 1 ? ((ora / 180) % 2 ? led.Color(255, 255, 255) : led.Color(255, 90, 0)) : led.Color(255, 90, 0);
    for (int i = 0; i < NUM_LED; i++) led.setPixelColor(i, on ? c : 0);
    led.show();
    digitalWrite(PIN_LED_ROSSO, on); digitalWrite(PIN_LED_BLU, !on);
    return;
  }
  if (ora < testFino) {
    uint32_t c[] = { led.Color(0, 64, 255), led.Color(255, 0, 0), led.Color(0, 255, 0), led.Color(255, 255, 255) };
    for (int i = 0; i < NUM_LED; i++) led.setPixelColor(i, c[(ora / 500) % 4]);
  } else if (contesa) {
    bool a = (ora / 400) % 2;
    for (int i = 0; i < NUM_LED; i++) led.setPixelColor(i, coloreDi((i % 2) ^ a ? 1 : 2, 255));
  } else if (progF && prog > 0) {
    int k = (int)ceil(prog / tempoConq * NUM_LED); bool on = (ora / 400) % 2;
    for (int i = 0; i < NUM_LED; i++) led.setPixelColor(i, i < k ? (on || i < k - 1 ? coloreDi(progF, 255) : 0) : coloreDi(owner, owner ? 60 : 255));
  } else {
    for (int i = 0; i < NUM_LED; i++) led.setPixelColor(i, coloreDi(owner, 255));
  }
  led.show();
  bool lr = false, lb = false;
  if (ora < testFino) { bool a = (ora / 250) % 2; lr = a; lb = !a; }
  else if (contesa) { bool a = (ora / 400) % 2; lr = a; lb = !a; }
  else if (progF && prog > 0) { uint32_t per = 1000 - (uint32_t)(700 * min(1.0f, prog / tempoConq)); bool on = (ora % per) < per / 2; if (progF == 1) lb = on; else lr = on; }
  else if (owner) { lb = owner == 1; lr = owner == 2; }
  else { bool lampo = (ora % 3000) < 60; lr = lb = lampo; }
  digitalWrite(PIN_LED_ROSSO, lr); digitalWrite(PIN_LED_BLU, lb);
}
void suona() {
  uint32_t ora = millis(); bool on = false;
  if (allarme()) { uint32_t d = ora - colpoDa; on = colpoTipo == 1 ? (d < 1500 || (ora % 400) < 250) : (ora % 500) < 120; }
  else if (ora < bipLungoFino || ora < testFino) on = (ora < bipLungoFino) || ((ora / 250) % 2);
  else if (ora < gpsBipFino) on = ((gpsBipFino - ora) / 120) % 2;
  else if (contesa) on = (ora % 300) < 80;
  else if (progF && prog > 0) { uint32_t per = 1000 - (uint32_t)(600 * min(1.0f, prog / tempoConq)); on = (ora % per) < 80; }
  if (muto && ora >= testFino) on = false;
  digitalWrite(PIN_BUZZER, on != buzBasso ? HIGH : LOW);
}
void invia() {
  uint8_t p[TESTA + 4 * MAX_TAG_PACCHETTO]; uint8_t n = 0; uint32_t ora = millis();
  portENTER_CRITICAL(&muxTag);
  for (int i = 0; i < nTag && n < MAX_TAG_PACCHETTO; i++) {
    Tag &t = tags[i]; if (ora - t.visto >= validoMs) continue;   // anche quelli sotto soglia: servono per tarare
    uint8_t *q = p + TESTA + 4 * n;
    q[0] = t.minor >> 8; q[1] = t.minor & 0xFF; q[2] = t.major; q[3] = (uint8_t)(int8_t)constrain((int)t.rssi, -127, 0);
    n++;
  }
  portEXIT_CRITICAL(&muxTag);
  int32_t lat = posFissa() ? (int32_t)(mLat * 1e6) : 0, lon = posFissa() ? (int32_t)(mLon * 1e6) : 0;
  seq++;
  p[0] = 'A'; p[1] = 'C'; p[2] = T_STATO; p[3] = mioId >> 8; p[4] = mioId & 0xFF; p[5] = seq;
  p[6] = batteria(); p[7] = blu; p[8] = rossi; p[9] = n;
  memcpy(p + 10, &lat, 4); memcpy(p + 14, &lon, 4);
  p[18] = owner; p[19] = progF; p[20] = (uint8_t)constrain((int)(100 * prog / tempoConq), 0, 100); p[21] = (contesa ? 1 : 0) | (posFissa() ? 2 : 0) | (spostata() ? 4 : 0);
  p[22] = (uint8_t)(int8_t)soglia; p[23] = tempoConq >> 8; p[24] = tempoConq & 0xFF;
  int st = trasmetti(p, TESTA + 4 * n);
  Serial.printf("[%s] stato #%u: blu %u, rossi %u, tag %u, area %s -> %s\n", idTesto(mioId).c_str(), seq, blu, rossi, n, nomeFaz(owner), st == RADIOLIB_ERR_NONE ? "inviato" : "ERRORE LoRa");
}
String stato() {
  if (contesa) return "CONTESA";
  if (progF && prog > 0) return owner ? "SOTTO ATTACCO" : "IN CONQUISTA";
  if (owner) return "CONQUISTATA";
  return "LIBERA";
}
void schermo() {
  if (!haOled) return;
  uint32_t ora = millis();
  oled.clearDisplay(); oled.setTextWrap(false); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  if (allarme()) {
    oled.invertDisplay(colpoTipo == 1 && (ora / 300) % 2);
    centra("MORTAIO", 0, 1); battAltoDestra();
    if (colpoTipo == 1) { testoAdatto("COLPITA", 12, 20); centra("chi e' qui: colpito,", 38, 1); centra("torna al rientro", 48, 1); }
    else { testoAdatto("COLPI VICINI", 12, 18); centra(String(colpoDist) + " m - al riparo!", 40, 1); }
    versioneAngolo(); oled.display(); return;
  }
  oled.invertDisplay(false);
  // in alto: nome e batteria
  String n = impStr("nome"); String tit = n.length() ? "BANDIERA " + n : "BANDIERA " + idTesto(mioId);
  if (tit.length() > 13) tit = n.length() ? n.substring(0, 13) : tit.substring(0, 13);
  oled.setCursor(0, 0); oled.print(tit); battAltoDestra();
  // stato grande (se l'area è di qualcuno e nessuno attacca: fascia piena)
  String s = stato();
  bool pieno = owner && !progF && !contesa;
  if (pieno) { oled.fillRect(0, 10, 128, 19, SSD1306_WHITE); oled.setTextColor(SSD1306_BLACK); }
  testoAdatto(s, 11, 17);
  oled.setTextColor(SSD1306_WHITE);
  // chi c'è e di chi è
  String cnt = "BLU " + String(blu) + " - " + String(rossi) + " ROSSI";
  if (owner) cnt = String(owner == 1 ? "[BLU] " : "[ROSSI] ") + "B" + String(blu) + " - R" + String(rossi);
  centra(cnt, 31, 1);
  // barra della conquista
  int pct = (int)(100 * prog / tempoConq);
  oled.drawRect(0, 40, 128, 7, SSD1306_WHITE);
  if (contesa) { if ((ora / 500) % 2) oled.fillRect(2, 42, 124, 3, SSD1306_WHITE); }
  else if (progF && pct > 0) oled.fillRect(2, 42, constrain(124 * pct / 100, 1, 124), 3, SSD1306_WHITE);
  // posizione UTM
  bool fis = posFissa(), ok = fis || gps.location.isValid();
  String u;
  if (statoLoRa) u = "LORA ERR " + String(statoLoRa);
  else if (!ok && gps.charsProcessed() < 10 && millis() > 8000) u = "GPS MUTO: niente dati";
  else if (!ok) u = "NO GPS  " + String(gps.satellites.value()) + " sat";
  else u = (fis ? "" : "~") + utmTesto(fis ? mLat : gps.location.lat(), fis ? mLon : gps.location.lng());
  centra(u, 49, 1);
  // in fondo, piccolo: muto, GPS, versione
  String sx = String(muto ? "MUTO  " : "") + (fis ? "GPS OK" : ok ? "GPS " + String(nPos) + "/10" : "") + (spostata() ? "  SPOSTATA" : "");
  piccolo(sx, 0, 63); versioneAngolo();
  oled.display();
}
void ascoltaRadio() {
  uint8_t p[16 + CHAT_MAX]; size_t n; float rs, sn; bool copia;
  if (!leggiPacchetto(p, sizeof(p), n, rs, sn, true, copia) || !n) return;
  if (chatRicevi(p, n, rs)) return;   // la chat la ripete e basta (il resto lo ripete la rete a maglia)
  // colpo di mortaio dalla Sala HQ (per me o per tutte); le copie ripetute dalla rete non contano due volte
  if (n > 5 && p[0] == 'A' && p[1] == 'C' && p[2] == T_CMD) {
    uint16_t a = (p[3] << 8) | p[4];
    if (a != 0xFFFF && a != mioId) return;
    static uint32_t ultimoH = 0, ultimoT = 0; uint32_t h = relHash(p, n);
    if (h == ultimoH && millis() - ultimoT < 30000) return;
    ultimoH = h; ultimoT = millis();
    char t[110]; int m = min((int)n - 5, 105); memcpy(t, p + 5, m); t[m] = 0;
    String c = t; c.trim(); String cl = c; cl.toLowerCase();
    if (cl.startsWith("colpo")) colpo(c.substring(5));
  }
}
void setup() {
  carica();
  chatRipete = true;
  avvisoSpegni = [](int k) {
    digitalWrite(PIN_LED_ROSSO, k > 0); digitalWrite(PIN_LED_BLU, k > 0);
    if (!muto && k > 0) { digitalWrite(PIN_BUZZER, buzBasso ? LOW : HIGH); delay(60 + (3 - k) * 60); digitalWrite(PIN_BUZZER, buzBasso ? HIGH : LOW); }
  };
  pinMode(PIN_BUZZER, OUTPUT); digitalWrite(PIN_BUZZER, buzBasso ? HIGH : LOW);
  led.begin(); led.clear(); led.show();
  pinMode(PIN_LED_ROSSO, OUTPUT); pinMode(PIN_LED_BLU, OUTPUT);
  testFino = millis() + 1500;   // giro di colori e bip all'accensione
  leggiUuid(TAG_UUID, uuid);
  Serial1.begin(9600, SERIAL_8N1, GPS_RX, GPS_TX);
  if (accendiLoRa()) radio.startReceive();
  avviaBle();
  NimBLEScan *sc = NimBLEDevice::getScan();
  sc->setAdvertisedDeviceCallbacks(new Ascolto(), true);
  sc->setActiveScan(false); sc->setInterval(100); sc->setWindow(80); sc->setMaxResults(0);
  sc->start(0, nullptr, false);
  ultimoInvio = millis() - invioMs + 5000;
}
void loop() {
  while (Serial1.available()) gps.encode(Serial1.read());
  aggiornaPos();
  vigilaRadio(); chatLoop(); relLoop();
  ascoltaRadio();
  // tasto: corto = manda subito lo stato · tenuto 1,5 s = area neutra · tenuto 5 s = muto / suona
  // tasto (si decide quando lo lasci): corto = stato all'HQ · 1,5-5 s = area neutra · 5-10 s = muto/suono · oltre 10 s = cambio ruolo
  static uint32_t giuDa = 0;
  if (digitalRead(PULSANTE) == LOW) { if (!giuDa) giuDa = millis(); }
  else if (giuDa) {
    uint32_t d = millis() - giuDa; giuDa = 0;
    if (d >= 10000) {}
    else if (d >= 5000) {
      muto = !muto; pref.putBool("muto", muto);
      scrittaGrande("BANDIERA", muto ? "MUTA" : "SUONA", false);
      if (!muto) { digitalWrite(PIN_BUZZER, buzBasso ? LOW : HIGH); delay(150); digitalWrite(PIN_BUZZER, buzBasso ? HIGH : LOW); }
      delay(1200);
    }
    else if (d >= 1500) { owner = 0; prog = 0; progF = 0; ultimoInvio = 0; scrittaGrande("AREA", "NEUTRA", false); delay(1000); }
    else if (d > 40) ultimoInvio = 0;
  }
  static bool eraFissa = false;
  if (posFissa() && !eraFissa) { gpsBipFino = millis() + 480; urgente = true; }
  eraFissa = posFissa();
  static uint32_t ultimoPasso = millis(), ultimoDisp = 0;
  if (millis() - ultimoPasso >= 1000) { passoConquista((millis() - ultimoPasso) / 1000.0f); ultimoPasso = millis(); }
  if (millis() - ultimoDisp >= 1000) { ultimoDisp = millis(); schermo(); }
  static uint32_t attesa = INVIO_MS;
  if (statoLoRa == 0 && (millis() - ultimoInvio >= attesa || (urgente && millis() - ultimoInvio >= 5000))) { conta(); ultimoInvio = millis(); attesa = invioMs + random(0, invioMs >= 10000 ? 3000 : 500); urgente = false; invia(); }
  static uint32_t annuncio = 30000;
  if (statoLoRa == 0 && millis() > annuncio) { annuncio = millis() + 120000 + random(0, 8000); annuncia(0); }
  disegnaLuce(); suona();
  // la radio Bluetooth scarta i pacchetti identici già sentiti: ripartire ogni secondo fa risentire ogni tag
  NimBLEScan *sc = NimBLEDevice::getScan();
  static uint32_t ultimoRiavvio = 0;
  if (millis() - ultimoRiavvio >= 1000) { ultimoRiavvio = millis(); if (sc->isScanning()) sc->stop(); sc->start(0, nullptr, false); }
  else if (!sc->isScanning()) sc->start(0, nullptr, false);
  delay(20);
}
bool comando(const String &c) {
  String low = c; low.toLowerCase();
  if (low == "test") { testFino = millis() + 4000; registro("prova luce e cicalino per 4 s"); return true; }
  if (low == "invia") { ultimoInvio = 0; registro("invio subito"); return true; }
  if (low.startsWith("colpo")) { colpo(c.substring(5)); registro("mortaio: colpo a " + String(colpoDist) + " m"); return true; }
  if (low == "neutra") { owner = 0; prog = 0; progF = 0; ultimoInvio = 0; registro("area neutra"); return true; }
  if (low == "stato") {
    String s = "{\"bandiera\":\"" + idTesto(mioId) + "\",\"blu\":" + String(blu) + ",\"rossi\":" + String(rossi) + ",\"owner\":" + jsonFaz(owner) + ",\"conq\":" + jsonFaz(progF) + ",\"pct\":" + String((int)(100 * prog / tempoConq)) +
               ",\"contesa\":" + (contesa ? "true" : "false") + ",\"gpsFisso\":" + (posFissa() ? "true" : "false") + ",\"sat\":" + String(gps.satellites.value()) + ",\"tag\":[";
    struct C { uint16_t n; uint8_t f; int8_t r; } cp[MAX_TAG]; int nc = 0; uint32_t ora = millis();
    portENTER_CRITICAL(&muxTag);
    for (int i = 0; i < nTag && nc < MAX_TAG; i++) { if (ora - tags[i].visto >= validoMs) continue; cp[nc++] = { tags[i].minor, tags[i].major, (int8_t)constrain((int)tags[i].rssi, -127, 0) }; }
    portEXIT_CRITICAL(&muxTag);
    for (int i = 0; i < nc; i++) { char b[64]; snprintf(b, sizeof(b), "%s{\"n\":%u,\"f\":\"%s\",\"rssi\":%d}", i ? "," : "", cp[i].n, nomeFaz(cp[i].f), (int)cp[i].r); s += b; }
    esci(s + "]}"); return true;
  }
  return false;
}
}

// ================================================================ HQ (puro: riceve e passa all'app)
namespace Hq {
TinyGPSPlus gps;
uint32_t nPacchetti = 0, nScartati = 0;
struct UltimaRiga { uint16_t id; String s; uint32_t t; }; UltimaRiga ultime[16]; int nUltime = 0;
void ricorda(uint16_t id, const String &s) {
  int i = 0; for (; i < nUltime; i++) if (ultime[i].id == id) break;
  if (i == nUltime) { if (nUltime < 16) nUltime++; else i = 0; }
  ultime[i].id = id; ultime[i].s = s; ultime[i].t = millis();
}
// ---- dispositivi della rete sentiti dall'HQ: nome (dagli annunci), ruolo, segnale dell'ultimo pacchetto
struct Nodo { uint16_t id; char nome[13]; uint8_t ruolo; int rssi; float snr; uint32_t visto; bool rip; };
#define MAX_NODI 24
Nodo nodi[MAX_NODI]; int nNodi = 0;
uint8_t pagina = 0;   // 0 = HQ, 1 = RETE (tasto centrale: cambia)
void nodoVisto(uint16_t id, float rssi, float snr, bool rip, const String &nome = "", int ruoloN = -1) {
  if (id == mioId) return;
  int i = 0; for (; i < nNodi; i++) if (nodi[i].id == id) break;
  if (i == nNodi) {
    if (nNodi < MAX_NODI) nNodi++;
    else { i = 0; for (int k = 1; k < nNodi; k++) if (nodi[k].visto < nodi[i].visto) i = k; }   // piena: tolgo il più vecchio
    memset(&nodi[i], 0, sizeof(Nodo)); nodi[i].id = id;
  }
  Nodo &n = nodi[i];
  n.rssi = (int)rssi; n.snr = snr; n.visto = millis(); n.rip = rip;
  if (nome.length()) { strncpy(n.nome, nome.c_str(), 12); n.nome[12] = 0; }
  if (ruoloN >= 0) n.ruolo = ruoloN;
}
// giudizio del segnale LoRa (SF10: si riceve fino a circa -130 dBm)
const char *giudizio(int rssi) { return rssi >= -90 ? "OTTIMO" : rssi >= -105 ? "BUONO" : rssi >= -115 ? "MEDIO" : rssi >= -125 ? "SCARSO" : "PESSIMO"; }
void carica() { saltiRete = impNum("salti"); }
bool appCollegata() { return bleConnesso || usbVisto; }
void schermoRete() {
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  uint32_t ora = millis();
  // dal più forte al più debole; quelli non sentiti da più di 10 minuti escono
  int ord[MAX_NODI], n = 0;
  for (int i = 0; i < nNodi; i++) if (ora - nodi[i].visto < 600000UL) ord[n++] = i;
  for (int a = 1; a < n; a++) for (int b = a; b > 0 && nodi[ord[b]].rssi > nodi[ord[b - 1]].rssi; b--) { int t = ord[b]; ord[b] = ord[b - 1]; ord[b - 1] = t; }
  oled.setCursor(0, 0); oled.print("RETE " + String(n) + (n == 1 ? " dispositivo" : " dispositivi"));
  piccolo("2/2", 0, 6, true);
  oled.drawLine(0, 9, 127, 9, SSD1306_WHITE);
  if (!n) { centra("nessuno sentito", 26, 1); centra("ancora", 36, 1); }
  // 6 righe per volta; se sono di più, a gruppi ogni 4 secondi
  int pagine = (n + 5) / 6, pg = pagine > 1 ? (ora / 4000) % pagine : 0;
  for (int k = 0; k < 6 && pg * 6 + k < n; k++) {
    Nodo &d = nodi[ord[pg * 6 + k]]; int y = 11 + k * 8;
    String nm = d.nome[0] ? String(d.nome) : idTesto(d.id); nm = nm.substring(0, 6);
    oled.setCursor(0, y); oled.print(nm);
    String db = String(d.rssi) + (d.rip ? "*" : ""); oled.setCursor(76 - db.length() * 6, y); oled.print(db);
    bool perso = ora - d.visto > 150000UL;
    oled.setCursor(82, y); oled.print(perso ? "PERSO" : giudizio(d.rssi));
  }
  piccolo(pagine > 1 ? "dBm  * = via ripetitore  " + String(pg + 1) + "/" + String(pagine) : String("dBm   * = via ripetitore"), 0, 63);
  oled.display();
}
void schermo() {
  if (!haOled) return;
  if (pagina == 1) { schermoRete(); return; }
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  oled.setCursor(0, 0); oled.print(statoLoRa ? "LORA ERR " + String(statoLoRa) : String(frequenza, 3));
  battAltoDestra();
  oled.setTextSize(4); oled.setCursor((128 - (2 * 24 - 4)) / 2, 12); oled.print("HQ");
  centra(String(saltiRete) + (saltiRete == 1 ? " salto  " : " salti  ") + (bleConnesso ? "APP BT" : usbVisto ? "APP USB" : "APP --"), 46, 1);
  oled.setTextSize(1); oled.setCursor(0, 56); oled.print("RX " + String(nPacchetti));
  centra(voltTesto(), 56, 1);
  piccolo("1/2", 0, 50, true);
  versioneAngolo();
  oled.display();
}
void pacchetto() {
  uint8_t p[TESTA + 4 * MAX_TAG_PACCHETTO + 8 > 16 + CHAT_MAX ? TESTA + 4 * MAX_TAG_PACCHETTO + 8 : 16 + CHAT_MAX];
  size_t len; float rs, sn; bool copia;
  if (!leggiPacchetto(p, sizeof(p) - 1, len, rs, sn, false, copia)) return;
  if (!len) { nScartati++; return; }
  if (len >= 9 && p[0] == 'A' && p[1] == 'C' && (p[2] == T_ANN || p[2] == T_MSG)) {
    uint16_t da = (p[3] << 8) | p[4]; bool ripetuto = p[6] < CHAT_TTL;
    if (p[2] == T_ANN) nodoVisto(da, rs, sn, ripetuto, pulito(String((const char *)p + 9).substring(0, len - 9)), p[7] >> 4);
    else nodoVisto(da, rs, sn, ripetuto);
  }
  if (chatRicevi(p, len, rs)) { nPacchetti++; return; }
  if (len < 5 || p[0] != 'A' || p[1] != 'C') { nScartati++; return; }
  nPacchetti++;
  uint16_t id = (p[3] << 8) | p[4];
  if (p[2] == T_STATO) nodoVisto(id, rs, sn, copia, "", R_BANDIERA);
  else if (p[2] == T_PAT) nodoVisto(id, rs, sn, copia, "", R_PATTUGLIA);
  else nodoVisto(id, rs, sn, copia);
  if (p[2] == T_RISP) { p[len] = 0; String t = pulito(String((char *)p + 5)); esci("{\"risposta\":\"" + idTesto(id) + "\",\"testo\":\"" + t + "\",\"rssiLora\":" + String((int)rs) + "}"); return; }
  if (p[2] == T_PAT && len >= 18) {
    int32_t la, lo; memcpy(&la, p + 7, 4); memcpy(&lo, p + 11, 4);
    char h[260];
    snprintf(h, sizeof(h), "{\"pattuglia\":\"%s\",\"seq\":%u,\"batt\":%u,\"fix\":%s,\"lat\":%.6f,\"lon\":%.6f,\"sat\":%u,\"hdop\":%.1f,\"rssiLora\":%.0f,\"snr\":%.1f,\"rip\":%s}",
             idTesto(id).c_str(), p[5], p[6], (p[17] & 1) ? "true" : "false", la / 1e6, lo / 1e6, p[15], p[16] / 10.0, rs, sn, copia ? "true" : "false");
    esci(h); ricorda(id, h);
    return;
  }
  if (p[2] != T_STATO || len < TESTA) { nScartati++; return; }
  int32_t lat, lon; memcpy(&lat, p + 10, 4); memcpy(&lon, p + 14, 4);
  char h[420];
  snprintf(h, sizeof(h), "{\"bandiera\":\"%s\",\"seq\":%u,\"blu\":%u,\"rossi\":%u,\"owner\":%s,\"conq\":%s,\"pct\":%u,\"contesa\":%s,\"soglia\":%d,\"tempo\":%u,\"batt\":%u,\"lat\":%.6f,\"lon\":%.6f,\"gpsFisso\":%s,\"spostata\":%s,\"rssiLora\":%.0f,\"snr\":%.1f,\"rip\":%s,\"tag\":[",
           idTesto(id).c_str(), p[5], p[7], p[8], jsonFaz(p[18]).c_str(), jsonFaz(p[19]).c_str(), p[20], (p[21] & 1) ? "true" : "false",
           (int)(int8_t)p[22], (p[23] << 8) | p[24], p[6], lat / 1e6, lon / 1e6, (p[21] & 2) ? "true" : "false", (p[21] & 4) ? "true" : "false", rs, sn, copia ? "true" : "false");
  String out = h;
  int n = min((int)p[9], (int)((len - TESTA) / 4));
  for (int k = 0; k < n; k++) {
    uint8_t *q = p + TESTA + 4 * k; char t[60];
    snprintf(t, sizeof(t), "%s{\"n\":%u,\"f\":\"%s\",\"rssi\":%d}", k ? "," : "", (q[0] << 8) | q[1], nomeFaz(q[2] & 0x7F), (int8_t)q[3]);
    out += t;
  }
  out += "]}";
  esci(out); ricorda(id, out);
}
void setup() {
  carica();
  avviaBle();
  chatRipete = true;
  chatCb = [](const uint8_t *p, size_t n, float rssi) {
    if (!chatPerMe(p, 0)) return;   // l'HQ legge il globale, i diretti all'HQ e gli annunci
    if (chatConferme(p, 0, "HQ") || chatGiaVistoUltimo) return;
    String j = chatJson(p, n, rssi); esci(j);
    if (p[2] == T_ANN) ricorda(((p[3] << 8) | p[4]) ^ 0x8000, j);
  };
  Serial1.begin(9600, SERIAL_8N1, GPS_RX, GPS_TX);
  if (accendiLoRa()) radio.startReceive();
}
void loop() {
  static uint32_t disp = 0;
  if (pulsante() == 1) { pagina = (pagina + 1) % 2; disp = 0; }   // tasto centrale: HQ <-> RETE
  if (millis() - disp > 1000) { disp = millis(); schermo(); }
  while (Serial1.available()) gps.encode(Serial1.read());
  vigilaRadio(); chatLoop(); chatRiprova();
  pacchetto();
  static uint32_t annuncio = 20000;
  if (statoLoRa == 0 && millis() > annuncio) { annuncio = millis() + 60000 + random(0, 5000); annuncia(0); }
  // battito ogni 10 s: l'app sa che l'HQ è vivo
  static uint32_t battito = 0;
  if (millis() - battito > 10000) {
    battito = millis();
    esci("{\"hq\":\"" + idTesto(mioId) + "\",\"fw\":\"" VERSIONE "\",\"nome\":\"" + pulito(nomeDispositivo()) + "\",\"pacchetti\":" + String(nPacchetti) + ",\"scartati\":" + String(nScartati) + ",\"ripetuti\":" + String(nRipetuti) + ",\"lora\":" + String(statoLoRa) +
         ",\"radio\":\"" + chipRadio + "\",\"freq\":" + String(frequenza, 3) + ",\"salti\":" + String(saltiRete) + ",\"batt\":" + String(batteria()) + ",\"mv\":" + String(battMv()) +
         (gps.location.isValid() && gps.location.age() < 10000 && gps.hdop.hdop() < 3 ? ",\"lat\":" + String(gps.location.lat(), 6) + ",\"lon\":" + String(gps.location.lng(), 6) : String("")) + ",\"sat\":" + String(gps.satellites.value()) + "}");
  }
  delay(5);
}
bool comando(const String &c) {
  String low = c; low.toLowerCase();
  if (low == "sync") {
    // ogni riga dice da quanti secondi è stata sentita ("eta"): l'app non la scambia per una notizia fresca
    for (int i = 0; i < nUltime; i++) {
      String r = ultime[i].s; int k = r.lastIndexOf('}');
      if (k > 0) r = r.substring(0, k) + ",\"eta\":" + String((millis() - ultime[i].t) / 1000) + "}";
      esci(r); delay(bleConnesso ? 60 : 5);
    }
    return true;
  }
  if (low.startsWith("chat ")) { chatDaApp(c, 0, "HQ"); return true; }
  // "cmd <id|tutte> colpo <metri> [raggio colpita] [raggio vicino]": il colpo di mortaio simulato dalla Sala HQ.
  // E' l'unico comando che passa via radio (le impostazioni si cambiano da vicino con Workbench)
  if (low.startsWith("cmd ")) {
    String resto = c.substring(4); resto.trim();
    int sp = resto.indexOf(' '); String chi = sp < 0 ? resto : resto.substring(0, sp), cosa = sp < 0 ? "" : resto.substring(sp + 1); cosa.trim();
    String cl = cosa; cl.toLowerCase();
    if (!cl.startsWith("colpo")) { registro("via radio passa solo il colpo di mortaio: il resto si cambia con Workbench"); return true; }
    uint16_t a = chi.equalsIgnoreCase("tutte") ? 0xFFFF : (uint16_t)strtoul(chi.c_str(), nullptr, 16);
    uint8_t p[110]; p[0] = 'A'; p[1] = 'C'; p[2] = T_CMD; p[3] = a >> 8; p[4] = a & 0xFF;
    int n = min((int)cosa.length(), 100); memcpy(p + 5, cosa.c_str(), n);
    int st = trasmetti(p, 5 + n);
    registro("mortaio a " + (a == 0xFFFF ? String("tutte") : idTesto(a)) + ": " + cosa + (st == RADIOLIB_ERR_NONE ? " (inviato)" : " (ERRORE LoRa)"));
    return true;
  }
  return false;
}
}

// ================================================================ PATTUGLIA (LoRa del caposquadra)
namespace Pat {
TinyGPSPlus gps;
// diagnosi GPS: satelliti in vista (GSV) e segnale migliore, per distinguere "antenna/modulo muti" da "segnale debole"
TinyGPSCustom gpVis(gps, "GPGSV", 3), glVis(gps, "GLGSV", 3), gnVis(gps, "GNGSV", 3);
TinyGPSCustom sP1(gps, "GPGSV", 7), sP2(gps, "GPGSV", 11), sP3(gps, "GPGSV", 15), sP4(gps, "GPGSV", 19);
TinyGPSCustom sL1(gps, "GLGSV", 7), sL2(gps, "GLGSV", 11), sL3(gps, "GLGSV", 15), sL4(gps, "GLGSV", 19);
TinyGPSCustom *snrCampi[8] = { &sP1, &sP2, &sP3, &sP4, &sL1, &sL2, &sL3, &sL4 };
int visti = 0, snrMax = 0, snrCorr = 0; uint32_t snrFinestra = 0;
void aggiornaGsv() {
  int v = atoi(gpVis.value()) + atoi(glVis.value()) + atoi(gnVis.value());
  if (gpVis.isUpdated() || glVis.isUpdated() || gnVis.isUpdated()) visti = v;
  for (int i = 0; i < 8; i++) if (snrCampi[i]->isUpdated()) snrCorr = max(snrCorr, atoi(snrCampi[i]->value()));
  if (millis() - snrFinestra > 5000) { snrMax = snrCorr; snrCorr = 0; snrFinestra = millis(); }
}
uint8_t seq = 0, faz = 0;
uint32_t ultimo = 0, inviataAlle = 0, ogniMs = PATTUGLIA_MS, schermoMs = 30000;
int ultimoEsito = 1;
bool notte = false, schermoAcceso = true; uint32_t accesoFino = 0, avvisoFino = 0; String avviso = "";
String msgNome = "", msgTesto = "", msgTipo = ""; uint32_t msgDa = 0; bool msgNuovo = false; int nMsg = 0;
#define STORIA 12
String storia[STORIA]; int nStoria = 0;
String statoJson();
// chi sente questa pattuglia (per capire se il problema è la portata o il GPS)
struct Sentito { uint16_t id; int rssi; uint32_t t; bool fix; uint8_t tipo; } sentiti[8]; int nSentiti = 0; uint32_t nRx = 0;
void sente(uint16_t id, float rssi, bool fix, uint8_t tipo) {
  if (id == mioId) return;
  int i = 0; for (; i < nSentiti; i++) if (sentiti[i].id == id) break;
  if (i == nSentiti) { if (nSentiti < 8) nSentiti++; else { i = 0; for (int k = 1; k < 8; k++) if (sentiti[k].t < sentiti[i].t) i = k; } }
  sentiti[i].id = id; sentiti[i].rssi = (int)rssi; sentiti[i].t = millis(); sentiti[i].tipo = tipo; if (tipo != T_ANN) sentiti[i].fix = fix;
}
void ricordaMsg(const String &j) { if (nStoria < STORIA) storia[nStoria++] = j; else { for (int i = 1; i < STORIA; i++) storia[i - 1] = storia[i]; storia[STORIA - 1] = j; } }
void carica() {
  faz = impNum("fazione"); ogniMs = (uint32_t)impNum("posogni") * 1000UL; schermoMs = (uint32_t)impNum("schermo") * 1000UL; notte = impNum("notte"); saltiRete = impNum("salti");
}
// nome con cui firma i messaggi: callsign del capo, se no il nome, se no il team
String firma() { String c = impStr("capo"); if (c.length()) return c; String n = impStr("nome"); if (n.length()) return n; String t = impStr("team"); return t.length() ? t : "LORA " + idTesto(mioId); }
void contrasto() {
  if (!haOled) return;
  static const uint8_t L[2][3] = { { 0xCF, 0xF1, 0x40 }, { 1, 16, 16 } };
  const uint8_t *v = L[notte ? 1 : 0];
  oled.ssd1306_command(0x81); oled.ssd1306_command(v[0]);
  oled.ssd1306_command(0xD9); oled.ssd1306_command(v[1]);
  oled.ssd1306_command(0xDB); oled.ssd1306_command(v[2]);
}
void sveglia(uint32_t ms) {
  accesoFino = max<uint32_t>(accesoFino, millis() + ms);
  if (!schermoAcceso && haOled) { oled.ssd1306_command(0xAF); schermoAcceso = true; }
}
bool gpsOk() { return gps.location.isValid() && gps.location.age() < 10000; }
void inviaPos() {
  bool ok = gpsOk();
  int32_t la = ok ? (int32_t)(gps.location.lat() * 1e6) : 0, lo = ok ? (int32_t)(gps.location.lng() * 1e6) : 0;
  uint8_t p[18]; seq++;
  p[0] = 'A'; p[1] = 'C'; p[2] = T_PAT; p[3] = mioId >> 8; p[4] = mioId & 0xFF; p[5] = seq; p[6] = batteria();
  memcpy(p + 7, &la, 4); memcpy(p + 11, &lo, 4);
  p[15] = (uint8_t)min((uint32_t)255, gps.satellites.value());
  p[16] = (uint8_t)min(255.0, gps.hdop.isValid() ? gps.hdop.hdop() * 10 : 255.0);
  p[17] = ok ? 1 : 0;
  ultimoEsito = trasmetti(p, sizeof(p));
  inviataAlle = millis();
}
String rigaN(const String &t, int k) { return t.substring(min((int)t.length(), k * 21), min((int)t.length(), k * 21 + 21)); }
void schermo() {
  if (!haOled) return;
  uint32_t ora = millis();
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  String tit = impStr("capo"); if (!tit.length()) tit = impStr("nome"); if (!tit.length()) tit = "PATTUGLIA " + idTesto(mioId);
  oled.setCursor(0, 0); oled.print(tit.substring(0, 12)); battAltoDestra();
  String t = impStr("team"), s = impStr("squadra");
  String ts = t + (t.length() && s.length() ? " - " : "") + s; if (!ts.length()) ts = faz ? String("FAZIONE ") + (faz == 1 ? "BLU" : "ROSSA") : String("");
  else if (faz) ts += faz == 1 ? " (B)" : " (R)";
  oled.setCursor(0, 10); oled.print(ts.substring(0, 21));
  if (gpsOk()) {
    Utm u = aUtm(gps.location.lat(), gps.location.lng());
    char z[8], c[20]; snprintf(z, sizeof(z), "%d%c", u.zona, u.banda); snprintf(c, sizeof(c), "%06ld %07ld", (long)lround(u.E), (long)lround(u.N));
    piccolo(String("UTM ") + z, 0, 26);
    testoAdatto(c, 28, 14);
  } else if (gps.charsProcessed() < 10 && millis() > 8000) {
    testoAdatto("GPS MUTO", 20, 16); centra("nessun dato dal modulo", 36, 1);
  } else {
    testoAdatto("NO GPS", 20, 16);
    centra("in vista " + String(visti) + "  segnale " + (visti ? String(snrMax) + " dB" : String("-")), 36, 1);
  }
  if (!gpsOk()) { /* la riga dei satelliti sta già sopra */ }
  String inv = statoLoRa ? "LORA ERR " + String(statoLoRa) : !inviataAlle ? String("non ancora inviata") : "inviata " + String((ora - inviataAlle) / 1000) + " s fa" + (ultimoEsito ? " ERR" : "");
  centra(inv, 45, 1);
  piccolo("MSG " + String(nMsg) + "   GPS " + String(gps.satellites.value()) + " sat" + (notte ? "   NOTTE" : ""), 0, 63);
  versioneAngolo();
  oled.display();
}
void setup() {
  setCpuFrequencyMhz(80);   // basta per GPS, LoRa e Bluetooth: un terzo di consumo in meno
  carica(); contrasto(); sveglia(60000);
  avviaBle();
  chatCb = [](const uint8_t *p, size_t n, float rssi) {
    if (!chatPerMe(p, faz)) return;
    if (chatConferme(p, faz, firma()) || chatGiaVistoUltimo) return;
    String j = chatJson(p, n, rssi); esci(j);
    if (p[2] == T_MSG) {
      ricordaMsg(j); nMsg++;
      char buf[CHAT_MAX + 1]; int m = min((int)n - 12, CHAT_MAX); if (m < 0) m = 0; memcpy(buf, p + 12, m); buf[m] = 0;
      String corpo = buf; int tab = corpo.indexOf('\t');
      msgNome = tab >= 0 ? corpo.substring(0, tab) : "?"; msgTesto = tab >= 0 ? corpo.substring(tab + 1) : corpo;
      msgTipo = p[7] == 0 ? "GLOBALE" : p[7] == 1 ? "FAZIONE" : "PER TE"; msgDa = millis(); msgNuovo = true;
      sveglia(60000);
    }
  };
  Serial1.begin(9600, SERIAL_8N1, GPS_RX, GPS_TX);
  if (accendiLoRa()) radio.startReceive();
  ultimo = millis() - ogniMs + 3000;
}
void loop() {
  while (Serial1.available()) gps.encode(Serial1.read());
  aggiornaGsv();
  bool ok = gpsOk();
  // con il GPS ogni "posogni" secondi (+ un po' a caso); senza GPS un segnale di vita ogni 60 s
  static uint32_t attesa = PATTUGLIA_MS;
  if (statoLoRa == 0 && millis() - ultimo >= (ok ? attesa : 60000UL)) { ultimo = millis(); attesa = ogniMs + random(0, 3000); inviaPos(); }
  static uint32_t annuncio = 15000;
  if (statoLoRa == 0 && millis() > annuncio) { annuncio = millis() + 120000 + random(0, 8000); annuncia(faz); }
  uint8_t p[16 + CHAT_MAX]; size_t n; float rs, sn; bool copia;
  if (leggiPacchetto(p, sizeof(p) - 1, n, rs, sn, true, copia) && n) {
    nRx++;
    if (n >= 5 && p[0] == 'A' && p[1] == 'C') sente((p[3] << 8) | p[4], rs, p[2] == T_PAT ? (n >= 18 && (p[17] & 1)) : p[2] == T_STATO ? (n >= TESTA && (p[21] & 2)) : false, p[2]);
    if (n >= 18 && p[0] == 'A' && p[1] == 'C' && p[2] == T_PAT) {
      int32_t la, lo; memcpy(&la, p + 7, 4); memcpy(&lo, p + 11, 4); char h[260];
      snprintf(h, sizeof(h), "{\"pattuglia\":\"%s\",\"seq\":%u,\"batt\":%u,\"fix\":%s,\"lat\":%.6f,\"lon\":%.6f,\"sat\":%u,\"hdop\":%.1f,\"rssiLora\":%.0f,\"snr\":%.1f,\"rip\":%s}",
               idTesto((p[3] << 8) | p[4]).c_str(), p[5], p[6], (p[17] & 1) ? "true" : "false", la / 1e6, lo / 1e6, p[15], p[16] / 10.0, rs, sn, copia ? "true" : "false");
      if (bleConnesso || usbVisto) esci(h);
    } else if (n >= TESTA && p[0] == 'A' && p[1] == 'C' && p[2] == T_STATO) {
      int32_t la, lo; memcpy(&la, p + 10, 4); memcpy(&lo, p + 14, 4); char h[300];
      snprintf(h, sizeof(h), "{\"bandiera\":\"%s\",\"seq\":%u,\"blu\":%u,\"rossi\":%u,\"owner\":%s,\"conq\":%s,\"pct\":%u,\"contesa\":%s,\"batt\":%u,\"lat\":%.6f,\"lon\":%.6f,\"gpsFisso\":%s,\"rssiLora\":%.0f,\"rip\":%s,\"tag\":[]}",
               idTesto((p[3] << 8) | p[4]).c_str(), p[5], p[7], p[8], jsonFaz(p[18]).c_str(), jsonFaz(p[19]).c_str(), p[20], (p[21] & 1) ? "true" : "false", p[6], la / 1e6, lo / 1e6, (p[21] & 2) ? "true" : "false", rs, copia ? "true" : "false");
      if (bleConnesso || usbVisto) esci(h);
    }
    if (!chatRicevi(p, n, rs) && n > 5 && p[0] == 'A' && p[1] == 'C' && p[2] == T_RISP) {
      p[n] = 0; esci("{\"risposta\":\"" + idTesto((p[3] << 8) | p[4]) + "\",\"testo\":\"" + pulito(String((char *)p + 5)) + "\",\"rssiLora\":" + String((int)rs) + "}");
    }
  }
  vigilaRadio(); chatLoop(); chatRiprova(); relLoop();
  static uint32_t statoApp = 0; static bool eraBle = false;
  if ((bleConnesso && !eraBle) || ((bleConnesso || usbVisto) && millis() - statoApp > 10000)) { statoApp = millis(); esci(statoJson()); }
  eraBle = bleConnesso;
  bool vedoMsg = msgNuovo && millis() - msgDa < 60000;
  // tasto: schermo spento -> lo accende; con un messaggio -> lo chiude; altrimenti giorno <-> notte. Tenuto premuto: manda la posizione
  int pr = pulsante();
  if (pr == 1) {
    if (!schermoAcceso) sveglia(schermoMs);
    else if (vedoMsg) { msgNuovo = false; sveglia(schermoMs); }
    else { notte = !notte; pref.putBool("notte", notte); contrasto(); avviso = notte ? "NOTTE" : "GIORNO"; avvisoFino = millis() + 1500; sveglia(schermoMs); }
  }
  if (pr == 2) { sveglia(schermoMs); ultimo = millis(); inviaPos(); avviso = "INVIATA"; avvisoFino = millis() + 1500; }
  if (schermoAcceso && millis() > accesoFino && haOled) { oled.invertDisplay(false); oled.ssd1306_command(0xAE); schermoAcceso = false; }
  static uint32_t disp = 0;
  if (schermoAcceso && millis() < avvisoFino) {
    if (millis() - disp >= 300) { disp = millis(); scrittaGrande(avviso, "", false); }
  } else if (schermoAcceso && millis() - disp >= 500) {
    disp = millis();
    if (vedoMsg) {
      int pagine = max(1, ((int)msgTesto.length() + 62) / 63), pg = ((millis() - msgDa) / 4000) % pagine;
      if (haOled && !notte && (millis() - msgDa) < 3000 && (millis() / 250) % 2) oled.invertDisplay(true); else if (haOled) oled.invertDisplay(false);
      scrivi(msgTipo + " " + String((millis() - msgDa) / 1000) + "s" + (pagine > 1 ? " " + String(pg + 1) + "/" + String(pagine) : ""), msgNome.substring(0, 10),
             rigaN(msgTesto, pg * 3), rigaN(msgTesto, pg * 3 + 1), rigaN(msgTesto, pg * 3 + 2));
    } else { if (haOled) oled.invertDisplay(false); schermo(); }
  }
  delay(10);
}
// stato per l'app della chat (lo stesso formato del firmware 1.x): chi sono, fazione, batteria, GPS
String statoJson() {
  String sv = "["; bool primo = true;
  for (int i = 0; i < nSentiti; i++) {
    uint32_t s = (millis() - sentiti[i].t) / 1000; if (s > 600) continue;
    sv += String(primo ? "" : ",") + "{\"id\":\"" + idTesto(sentiti[i].id) + "\",\"rssi\":" + String(sentiti[i].rssi) + ",\"s\":" + String(s) + ",\"fix\":" + (sentiti[i].fix ? "true" : "false") + "}"; primo = false;
  }
  sv += "]";
  return "{\"pat\":\"" + idTesto(mioId) + "\",\"fw\":\"" VERSIONE "\",\"rx\":" + String(nRx) + ",\"sentiti\":" + sv + ",\"nome\":\"" + pulito(firma()) + "\",\"f\":\"" + nomeFaz(faz) + "\",\"batt\":" + String(batteria()) + ",\"fix\":" + (gpsOk() ? "true" : "false") +
         ",\"sat\":" + String(gps.satellites.value()) + ",\"vis\":" + String(visti) + ",\"snr\":" + String(snrMax) + ",\"gpsDati\":" + String(gps.charsProcessed()) + (gpsOk() ? ",\"lat\":" + String(gps.location.lat(), 6) + ",\"lon\":" + String(gps.location.lng(), 6) + ",\"hdop\":" + String(gps.hdop.hdop(), 1) : String("")) + ",\"lora\":" + String(statoLoRa) + ",\"sq\":\"" + pulito(impStr("squadra")) + "\"}";
}
bool comando(const String &c) {
  String low = c; low.toLowerCase();
  if (low.startsWith("chat ")) { chatDaApp(c, faz, firma()); return true; }
  // "chi <blu|rossa|nessuna> <callsign>": il telefono collegato dice chi lo usa (fazione e callsign del capo)
  if (low.startsWith("chi ")) {
    String r = c.substring(4); r.trim(); int sp = r.indexOf(' ');
    String f = (sp < 0 ? r : r.substring(0, sp)); f.toLowerCase(); String nome = sp < 0 ? "" : r.substring(sp + 1); nome.trim(); nome.toUpperCase();
    int fz = f.startsWith("b") || f == "1" ? 1 : f.startsWith("r") || f == "2" ? 2 : 0;
    pref.putInt("fazione", fz); if (nome.length()) pref.putString("capo", nome.substring(0, 16));
    carica(); esci(statoJson()); return true;
  }
  if (low.startsWith("squadra ")) return true;   // il firmware unico non conta gli operatori della squadra
  if (low == "storia") { for (int i = 0; i < nStoria; i++) esci(storia[i]); return true; }
  if (low == "invia") { ultimo = millis(); inviaPos(); registro("posizione inviata"); return true; }
  if (low == "stato") { esci(statoJson()); return true; }
  return false;
}
}

// ================================================================ RIPETITORE (solo ponte)
namespace Rip {
uint32_t schermoFino = 0, ledFino = 0, ripVisti = 0;
bool ledAcceso = false;
void carica() { saltiRete = impNum("salti"); }
void led(bool on) { if (PMU && on != ledAcceso) { PMU->setChargingLedMode(on ? XPOWERS_CHG_LED_ON : XPOWERS_CHG_LED_OFF); ledAcceso = on; } }
void schermo() {
  if (!haOled) return;
  if (millis() > schermoFino) { oled.clearDisplay(); oled.display(); oled.ssd1306_command(0xAE); return; }
  oled.ssd1306_command(0xAF);
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  String n = impStr("nome"); oled.setCursor(0, 0); oled.print((n.length() ? n : "RIP " + idTesto(mioId)).substring(0, 12)); battAltoDestra();
  testoAdatto("RIPETITORE", 12, 18);
  centra(statoLoRa ? "LORA ERR " + String(statoLoRa) : "ripetuti " + String(nRipetuti), 34, 1);
  centra(ultimoRx ? "sentito " + String((millis() - ultimoRx) / 1000) + " s fa" : String("niente ancora"), 44, 1);
  piccolo(String(frequenza, 3) + " MHz  " + String(saltiRete) + " salti", 0, 63); versioneAngolo();
  oled.display();
}
void setup() {
  setCpuFrequencyMhz(80);
  carica();
  spegniGps();
  chatRipete = true;
  avviaBle();
  if (accendiLoRa()) radio.startReceive();
  schermoFino = millis() + 20000;   // all'accensione lo schermo resta acceso 20 s, poi si spegne (tasto = riaccende)
}
void loop() {
  uint8_t p[16 + CHAT_MAX]; size_t n; float rs, sn; bool copia;
  if (leggiPacchetto(p, sizeof(p), n, rs, sn, true, copia) && n) chatRicevi(p, n, rs);
  vigilaRadio(); chatLoop(); relLoop();
  // il LED lampeggia a ogni messaggio ripetuto
  if (nRipetuti != ripVisti) { ripVisti = nRipetuti; ledFino = millis() + 80; }
  led(millis() < ledFino);
  static uint32_t annuncio = 25000;
  if (statoLoRa == 0 && millis() > annuncio) { annuncio = millis() + 120000 + random(0, 8000); annuncia(0); }
  if (pulsante()) schermoFino = millis() + 20000;
  static uint32_t disp = 0; if (millis() - disp > 1000) { disp = millis(); schermo(); }
  delay(10);
}
bool comando(const String &c) { return false; }
}

// ================================================================ PROGRAMMATORE BEACON (tag DX-SMART)
// Si collega via Bluetooth al tag più vicino e gli scrive UUID, Major (fazione), Minor (numero), intervallo e potenza.
// Protocollo (dal codice della loro app): servizio FFE0, risposte su FFE1 (notifiche), comandi su FFE2, password su FFE3.
namespace Prog {
uint8_t uuid[16];
String pwd = "dx1234";
bool silenzioPwd = false, ultimoPwdErr = false;
int potIdx = 7, intIdx = 5, vicinoDb = -60;
bool autoOn = false; uint8_t autoFaz = 1; uint16_t autoNum = 1;
String ultimo = "", stato = "PRONTO";
String fatti[40]; int nFatti = 0;
int nostriVisti = 0;
const char *POT_TESTO[] = { "-19.5", "-13.5", "-7", "-3.5", "-1", "+1", "+1.5", "+2.5" };
void carica() { pwd = impStr("pwd"); potIdx = impNum("pot"); intIdx = impNum("intervallo"); vicinoDb = impNum("vicino"); }

uint8_t rxBuf[64]; int rxLen = 0, rxAtteso = 0;
volatile int nRisp = 0; bool rispTx = true; bool rilettoOk = false;
volatile int ultimaRisp = -1; uint8_t rispDati[40]; volatile int rispLen = 0;
uint8_t grezzo[16][24]; uint8_t grezzoLen[16]; volatile int nGrezzo = 0;
void notifica(NimBLERemoteCharacteristic *c, uint8_t *d, size_t n, bool isNotify) {
  if (nGrezzo < 16) { int k = nGrezzo; grezzoLen[k] = min((int)n, 24); memcpy(grezzo[k], d, grezzoLen[k]); nGrezzo = k + 1; }
  for (size_t i = 0; i < n; i++) {
    uint8_t b = d[i];
    if (rxLen == 0 && b != 0x4E) continue;
    if (rxLen == 1 && b != 0x4F) { rxLen = 0; continue; }
    rxBuf[rxLen++] = b;
    if (rxLen == 4) rxAtteso = b + 5;
    if (rxLen >= 4 && rxLen == rxAtteso) {
      uint8_t x = rxBuf[2] ^ rxBuf[3]; for (int k = 0; k < rxBuf[3]; k++) x ^= rxBuf[4 + k];
      if (x == rxBuf[rxLen - 1]) { rispLen = min((int)rxBuf[3], 40); memcpy(rispDati, rxBuf + 4, rispLen); ultimaRisp = rxBuf[2]; nRisp++; }
      rxLen = 0; rxAtteso = 0;
    }
    if (rxLen >= (int)sizeof(rxBuf)) rxLen = 0;
  }
}
std::string pacchetto(uint8_t cod, const uint8_t *d, uint8_t n) {
  std::string s; s += (char)0x4E; s += (char)0x4F; s += (char)cod; s += (char)n;
  uint8_t x = cod ^ n; for (int i = 0; i < n; i++) { s += (char)d[i]; x ^= d[i]; }
  s += (char)x; return s;
}
String hexMac(const NimBLEAddress &a) { String s = a.toString().c_str(); s.toUpperCase(); return s; }
void schermo() {
  if (!haOled) return;
  oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
  oled.setCursor(0, 0); oled.print("PROG BEACON"); battAltoDestra();
  String big = autoOn ? String(autoFaz == 1 ? "BLU #" : autoFaz == 2 ? "ROSSO #" : "OGG #") + String(autoNum) : stato;
  testoAdatto(big.substring(0, 14), 12, 18);
  centra(autoOn ? stato.substring(0, 21) : (bleConnesso || usbVisto ? String("Workbench collegato") : String("collega Workbench")), 34, 1);
  if (ultimo.length()) centra(("Ultimo: " + ultimo).substring(0, 21), 44, 1);
  piccolo("BT: " + nomeBle() + "   beacon: " + String(nostriVisti), 0, 63); versioneAngolo();
  oled.display();
}
void esito(bool ok, const String &mac, uint8_t f, uint16_t n, const String &testo, bool verificato) {
  ultimo = String(f == 1 ? "B" : f == 2 ? "R" : "O") + String(n) + (ok ? (verificato ? " OK" : " da ver.") : " ERRORE");
  Out.printf("{\"iniettore\":\"%s\",\"f\":\"%s\",\"n\":%u,\"mac\":\"%s\",\"verificato\":%s,\"testo\":\"%s\"}\n", ok ? "ok" : "errore", f == 3 ? "oggetto" : nomeFaz(f), n, mac.c_str(), verificato ? "true" : "false", pulito(testo).c_str());
}
struct Visto { char mac[18]; char nome[20]; int rssi; bool coll, ib, nostro; uint16_t ma, mi; uint8_t tipo; uint16_t mv; char tlm[33]; char altro[48]; };
#define MAX_VISTI 72
Visto visti[MAX_VISTI]; volatile int nVisti = 0; volatile bool raccogli = false;
portMUX_TYPE muxV = portMUX_INITIALIZER_UNLOCKED;
class Raccolta : public NimBLEAdvertisedDeviceCallbacks {
  void onResult(NimBLEAdvertisedDevice *d) override {
    if (!raccogli) return;
    String mac = hexMac(d->getAddress());
    uint8_t u[16]; uint16_t ma = 0, mi = 0; bool ib = trovaIbeacon(d->getPayload(), d->getPayloadLength(), u, ma, mi);
    bool nostro = ib && !memcmp(u, uuid, 16);
    std::string nm = d->haveName() ? d->getName() : std::string();
    bool coll = d->getAdvType() == 0 || d->getAdvType() == 1;
    uint16_t mv = 0; char tlm[33] = "", altro[48] = "";
    for (int k = 0; k < (int)d->getServiceDataCount(); k++) {
      std::string sd = d->getServiceData(k);
      bool feaa = d->getServiceDataUUID(k) == NimBLEUUID((uint16_t)0xFEAA);
      if (feaa && sd.size() >= 4 && (uint8_t)sd[0] == 0x20) {
        for (int j = 0; j < (int)sd.size() && j < 16; j++) sprintf(tlm + 2 * j, "%02X", (uint8_t)sd[j]);
        const uint8_t *q = (const uint8_t *)sd.data();
        uint16_t prove[] = { (uint16_t)(q[2] << 8 | q[3]), (uint16_t)(q[1] << 8 | q[2]), (uint16_t)(q[3] << 8 | q[2]), (uint16_t)(q[2] << 8 | q[1]) };
        for (uint16_t x : prove) if (x >= 1800 && x <= 3700) { mv = x; break; }
      } else if (!feaa && sd.size()) {
        snprintf(altro, 8, "%s:", d->getServiceDataUUID(k).toString().substr(0, 6).c_str());
        int o = strlen(altro);
        for (int j = 0; j < (int)sd.size() && o + 2 < 47; j++, o += 2) sprintf(altro + o, "%02X", (uint8_t)sd[j]);
      }
    }
    bool utile = ib || mv || tlm[0] || nm.size() || d->getRSSI() >= vicinoDb;
    portENTER_CRITICAL(&muxV);
    int i = 0; for (; i < nVisti; i++) if (!strcmp(visti[i].mac, mac.c_str())) break;
    if (i == nVisti) {
      if (!utile) i = MAX_VISTI;
      else if (nVisti < MAX_VISTI) nVisti++;
      else {
        int peggio = -1;
        for (int k = 0; k < nVisti; k++) if (!visti[k].ib && !visti[k].tlm[0] && (peggio < 0 || visti[k].rssi < visti[peggio].rssi)) peggio = k;
        i = (peggio >= 0 && (ib || tlm[0] || d->getRSSI() > visti[peggio].rssi)) ? peggio : MAX_VISTI;
      }
      if (i < MAX_VISTI) { memset(&visti[i], 0, sizeof(Visto)); strncpy(visti[i].mac, mac.c_str(), 17); visti[i].rssi = -999; visti[i].tipo = d->getAddress().getType(); }
    }
    if (i < MAX_VISTI) {
      Visto &v = visti[i];
      if (d->getRSSI() > v.rssi) v.rssi = d->getRSSI();
      if (coll) v.coll = true;
      if (nm.size() && !v.nome[0]) strncpy(v.nome, nm.c_str(), 19);
      if (ib && (!v.ib || nostro)) { v.ib = true; v.nostro = nostro; v.ma = ma; v.mi = mi; }
      if (mv) v.mv = mv;
      if (tlm[0]) strcpy(v.tlm, tlm);
      if (altro[0] && !v.altro[0]) strcpy(v.altro, altro);
    }
    portEXIT_CRITICAL(&muxV);
  }
};
void scansiona(int sec) {
  NimBLEScan *sc = NimBLEDevice::getScan();
  sc->setDuplicateFilter(false);
  nVisti = 0; raccogli = true;
  for (int k = 0; k < sec; k++) { sc->setActiveScan(k % 2 == 1); sc->start(1, false); sc->clearResults(); }
  sc->setActiveScan(true);
  raccogli = false;
  int c = 0; for (int i = 0; i < nVisti; i++) if (visti[i].nostro) c++;
  nostriVisti = c;
}
bool programma1(NimBLEAddress a, uint8_t f, uint16_t n) {
  ultimoPwdErr = false; rilettoOk = false;
  String mac = hexMac(a);
  stato = "Collego " + mac.substring(9); schermo();
  NimBLEClient *c = NimBLEDevice::createClient();
  c->setConnectTimeout(6);
  bool ok = false; String err = "";
  if (!c->connect(a)) err = "non si collega (tienilo vicino e riprova)";
  NimBLERemoteService *s = nullptr; NimBLERemoteCharacteristic *rx = nullptr, *tx = nullptr, *pw = nullptr;
  if (!err.length()) {
    std::vector<NimBLERemoteService *> *sv = c->getServices(true);
    for (auto *x : *sv) x->getCharacteristics(true);
    s = c->getService(NimBLEUUID((uint16_t)0xFFE0));
    if (!s) err = "non e' un tag DX-SMART (manca il servizio FFE0)";
  }
  if (!err.length()) {
    rx = s->getCharacteristic(NimBLEUUID((uint16_t)0xFFE1)); tx = s->getCharacteristic(NimBLEUUID((uint16_t)0xFFE2)); pw = s->getCharacteristic(NimBLEUUID((uint16_t)0xFFE3));
    if (!rx || !tx) err = "caratteristiche FFE1/FFE2 mancanti";
  }
  if (!err.length()) {
    rxLen = 0; ultimaRisp = -1;
    if (rx->canNotify()) rx->subscribe(true, notifica, true); else if (rx->canIndicate()) rx->subscribe(false, notifica, true);
    rispTx = tx->canWrite();
    delay(300);
    std::string q = pacchetto(0x25, nullptr, 0); tx->writeValue((uint8_t *)q.data(), q.size(), rispTx);
    uint32_t t0 = millis(); while (ultimaRisp != 0x25 && millis() - t0 < 2000) delay(20);
    bool serve = ultimaRisp != 0x25 || rispLen < 1 || rispDati[0] != 0;
    if (serve && pw) { pw->writeValue((uint8_t *)pwd.c_str(), pwd.length(), pw->canWrite()); delay(500); }
    if (!c->isConnected()) { err = "password errata"; ultimoPwdErr = true; }
  }
  if (!err.length()) {
    stato = "Scrivo..."; schermo();
    uint8_t mj[2] = { 0, f }, mn[2] = { (uint8_t)(n >> 8), (uint8_t)(n & 0xFF) };
    uint8_t rs = (uint8_t)(int8_t)-57, iv = (uint8_t)intIdx, pt = (uint8_t)potIdx;
    struct { uint8_t cod; const uint8_t *d; uint8_t n; const char *nome; } passi[] = {
      { 0x12, nullptr, 0, "slot 2 (iBeacon)" }, { 0x62, nullptr, 0, "tipo iBeacon" }, { 0x74, uuid, 16, "UUID" }, { 0x75, mj, 2, "Major (fazione)" },
      { 0x76, mn, 2, "Minor (numero)" }, { 0x77, &rs, 1, "RSSI a 1 m" }, { 0x78, &iv, 1, "intervallo" }, { 0x79, &pt, 1, "potenza" },
      { 0xA0, nullptr, 0, "sensore spento" }, { 0x60, nullptr, 0, "salva" } };
    for (auto &p : passi) {
      if (!c->isConnected()) { err = String("il tag si e' scollegato durante: ") + p.nome; break; }
      std::string k = pacchetto(p.cod, p.d, p.n);
      int prima = nRisp;
      if (!tx->writeValue((uint8_t *)k.data(), k.size(), rispTx)) { err = String("scrittura non riuscita: ") + p.nome; break; }
      uint32_t t1 = millis(); while (nRisp == prima && millis() - t1 < 600) delay(10);
      delay(150);
    }
    if (!err.length()) ok = true;
    if (ok && c->isConnected()) {
      delay(400); nGrezzo = 0;
      std::string q = pacchetto(0x62, nullptr, 0); tx->writeValue((uint8_t *)q.data(), q.size(), rispTx);
      uint32_t t2 = millis(); bool letto = false;
      while (millis() - t2 < 1500 && !letto) {
        for (int k = 0; k < nGrezzo; k++) if (grezzoLen[k] >= 21 && grezzo[k][0] == 0x62) {
          uint8_t *g = grezzo[k]; letto = true;
          rilettoOk = !memcmp(g + 1, uuid, 16) && g[17] == 0 && g[18] == f && ((g[19] << 8) | g[20]) == n;
        }
        delay(20);
      }
    }
  }
  if (c->isConnected()) c->disconnect();
  NimBLEDevice::deleteClient(c);
  if (!ok && ultimoPwdErr && silenzioPwd) return false;
  if (!ok) { stato = "ERRORE"; esito(false, mac, f, n, err, false); schermo(); return false; }
  stato = "Controllo..."; schermo();
  bool visto = rilettoOk;
  for (int giro = 0; giro < 3 && !visto; giro++) {
    scansiona(3);
    for (int i = 0; i < nVisti; i++) if (visti[i].nostro && visti[i].ma == f && visti[i].mi == n) visto = true;
  }
  stato = visto ? "FATTO" : "DA VERIFICARE";
  esito(true, mac, f, n, visto ? "" : "il tag potrebbe riavviarsi: ricontrolla con 'elenco'", visto);
  schermo();
  return true;
}
// prova la password impostata, poi quelle di fabbrica conosciute; quella che funziona resta salvata
bool programma(NimBLEAddress a, uint8_t f, uint16_t n) {
  String prove[] = { pwd, "dx1234", "DX1234", "555555", "000000" };
  String usata = pwd;
  for (int i = 0; i < 5; i++) {
    bool doppia = false; for (int k = 0; k < i; k++) if (prove[k] == prove[i]) doppia = true;
    if (doppia) continue;
    pwd = prove[i]; silenzioPwd = i < 4;
    bool ok = programma1(a, f, n);
    if (ok) { if (pwd != usata) pref.putString("pwd", pwd); silenzioPwd = false; return true; }
    if (!ultimoPwdErr) { pwd = usata; silenzioPwd = false; return false; }
    delay(500);
  }
  pwd = usata; silenzioPwd = false; return false;
}
bool piuVicino(NimBLEAddress &out, bool saltaFatti) {
  scansiona(2);
  int best = -999; String scelto = ""; uint8_t tipo = BLE_ADDR_PUBLIC;
  for (int i = 0; i < nVisti; i++) {
    Visto &v = visti[i];
    if (v.rssi < vicinoDb || v.rssi <= best || !v.coll) continue;
    bool gia = false; for (int k = 0; k < nFatti; k++) if (fatti[k] == String(v.mac)) gia = true;
    if (gia && saltaFatti) continue;
    best = v.rssi; scelto = v.mac; tipo = v.tipo;
  }
  if (!scelto.length()) return false;
  out = NimBLEAddress(std::string(scelto.c_str()), tipo);
  return true;
}
String fazTesto(uint8_t f) { return f == 3 ? "oggetto" : nomeFaz(f); }
bool comando(const String &c0) {
  String c = c0; c.trim(); String low = c; low.toLowerCase();
  int sp = low.indexOf(' '); String k = sp < 0 ? low : low.substring(0, sp), v = sp < 0 ? "" : c.substring(sp + 1); v.trim();
  String vl = v; vl.toLowerCase();
  auto faz = [](const String &s) -> uint8_t { return (s.startsWith("o") || s.startsWith("3")) ? 3 : (s.startsWith("r") || s.startsWith("2")) ? 2 : 1; };
  if (k == "auto" && v.length()) {
    int s2 = vl.indexOf(' '); autoFaz = faz(vl); autoNum = s2 > 0 ? constrain(vl.substring(s2 + 1).toInt(), 1, 999) : 1; autoOn = true; nFatti = 0;
    stato = "Avvicina un tag"; Out.printf("{\"auto\":true,\"f\":\"%s\",\"n\":%u}\n", fazTesto(autoFaz).c_str(), autoNum); schermo(); return true;
  }
  if (k == "stop") { autoOn = false; stato = "PRONTO"; Out.println("{\"auto\":false}"); schermo(); return true; }
  if (k == "vicino" && !v.length()) {
    scansiona(3);
    auto candidato = [](Visto &w) { return w.rssi >= vicinoDb && (w.ib || !strncmp(w.nome, "CP35", 4) || w.coll); };
    int best = -1, altri = 0;
    for (int i = 0; i < nVisti; i++) if (candidato(visti[i]) && !visti[i].nostro && (best < 0 || visti[i].rssi > visti[best].rssi)) best = i;
    if (best >= 0) { for (int i = 0; i < nVisti; i++) if (i != best && candidato(visti[i]) && !visti[i].nostro && visti[i].rssi >= visti[best].rssi - 12) altri++; }
    else { for (int i = 0; i < nVisti; i++) if (candidato(visti[i]) && visti[i].nostro && (best < 0 || visti[i].rssi > visti[best].rssi)) best = i; }
    if (best < 0) { Out.println("{\"vicino\":{\"mac\":\"\"}}"); return true; }
    Visto &w = visti[best];
    Out.printf("{\"vicino\":{\"mac\":\"%s\",\"nome\":\"%s\",\"rssi\":%d,\"nostro\":%s,\"f\":\"%s\",\"n\":%u,\"altri\":%d,\"cp35\":%s}}\n",
               w.mac, w.nome, w.rssi, w.nostro ? "true" : "false", w.nostro ? fazTesto(w.ma).c_str() : "", w.nostro ? w.mi : 0, altri, !strncmp(w.nome, "CP35", 4) ? "true" : "false");
    return true;
  }
  if (k == "progmac" && v.length()) {
    int s1 = v.indexOf(' '), s2 = s1 > 0 ? v.indexOf(' ', s1 + 1) : -1;
    if (s1 < 0 || s2 < 0) { registro("uso: progmac AA:BB:CC:DD:EE:FF blu 3"); return true; }
    String mac = v.substring(0, s1); mac.toUpperCase();
    uint8_t f = faz(vl.substring(s1 + 1, s2)); uint16_t n = constrain(v.substring(s2 + 1).toInt(), 1, 999);
    scansiona(2);
    int i = 0; for (; i < nVisti; i++) if (mac == String(visti[i].mac)) break;
    if (i == nVisti) { esito(false, mac, f, n, "tag non trovato: tienilo appoggiato e riprova", false); return true; }
    programma(NimBLEAddress(std::string(visti[i].mac), visti[i].tipo), f, n);
    return true;
  }
  if (k == "prog" && v.length()) {
    int s2 = vl.indexOf(' '); uint8_t f = faz(vl); uint16_t n = s2 > 0 ? constrain(vl.substring(s2 + 1).toInt(), 1, 999) : 1;
    NimBLEAddress a; if (!piuVicino(a, false)) { esito(false, "", f, n, "nessun tag vicino: tienilo appoggiato", false); return true; }
    programma(a, f, n); return true;
  }
  if (k == "elenco" || k == "nuovi" || k == "batterie") {
    int soglia = k == "nuovi" && v.length() ? constrain(v.toInt(), -100, -20) : -100;
    bool tutti = v.indexOf("tutti") >= 0;
    scansiona(k == "elenco" ? 10 : 12);
    String js = "{\"" + k + "\":[";
    for (int i = 0; i < nVisti; i++) {
      Visto &w = visti[i];
      if (k == "elenco" && !w.ib && w.rssi < vicinoDb) continue;
      if (k == "nuovi" && (w.rssi < soglia || (w.nostro ? !tutti : strncmp(w.nome, "CP35", 4) != 0))) continue;
      if (k == "batterie" && !w.nostro && strncmp(w.nome, "CP35", 4)) continue;
      char b[260]; snprintf(b, sizeof(b), "%s{\"mac\":\"%s\",\"nome\":\"%s\",\"rssi\":%d,\"mv\":%u,\"nostro\":%s,\"f\":\"%s\",\"n\":%u,\"tlm\":\"%s\",\"altro\":\"%s\"}", js.endsWith("[") ? "" : ",", w.mac, w.nome, w.rssi, w.mv,
                             w.nostro ? "true" : "false", w.nostro ? fazTesto(w.ma).c_str() : "", w.nostro ? w.mi : 0, w.tlm, w.altro);
      js += b;
    }
    Out.println(js + "]}");
    schermo();
    return true;
  }
  if (k == "lampeggia" && v.length()) {
    int s1 = v.indexOf(' '); String mac = s1 > 0 ? v.substring(0, s1) : v; mac.toUpperCase();
    int sec = s1 > 0 ? constrain(v.substring(s1 + 1).toInt(), 2, 60) : 15;
    scansiona(2);
    int i = 0; for (; i < nVisti; i++) if (mac == String(visti[i].mac)) break;
    if (i == nVisti) { Out.printf("{\"lampeggia\":\"%s\",\"ok\":false}\n", mac.c_str()); return true; }
    NimBLEClient *cl = NimBLEDevice::createClient(); cl->setConnectTimeout(6);
    bool ok = cl->connect(NimBLEAddress(std::string(visti[i].mac), visti[i].tipo));
    Out.printf("{\"lampeggia\":\"%s\",\"ok\":%s,\"sec\":%d}\n", mac.c_str(), ok ? "true" : "false", sec);
    stato = "LAMPEGGIA"; schermo();
    uint32_t t0 = millis();
    while (ok && cl->isConnected() && millis() - t0 < (uint32_t)sec * 1000) {
      delay(50);
      String bl; portENTER_CRITICAL(&muxBle); bl = daBle; portEXIT_CRITICAL(&muxBle);
      if (bl.indexOf("basta") >= 0) { portENTER_CRITICAL(&muxBle); daBle = ""; portEXIT_CRITICAL(&muxBle); break; }
      if (Serial.available()) break;
    }
    if (cl->isConnected()) cl->disconnect();
    NimBLEDevice::deleteClient(cl);
    stato = "PRONTO"; schermo();
    Out.printf("{\"lampeggia\":\"%s\",\"fine\":true}\n", mac.c_str());
    return true;
  }
  if (k == "stato") {
    Out.printf("{\"iniettore\":\"info\",\"pwd\":\"%s\",\"pot\":\"%s\",\"int\":%d,\"vicino\":%d,\"auto\":%s,\"f\":\"%s\",\"n\":%u}\n", pwd.c_str(), POT_TESTO[constrain(potIdx, 0, 7)], intIdx * 100, vicinoDb, autoOn ? "true" : "false", fazTesto(autoFaz).c_str(), autoNum);
    return true;
  }
  return false;
}
void setup() {
  carica();
  leggiUuid(TAG_UUID, uuid);
  spegniRadio(); spegniGps();
  avviaBle();
  NimBLEDevice::setPower(ESP_PWR_LVL_N0);
  NimBLEScan *sc = NimBLEDevice::getScan(); sc->setActiveScan(true); sc->setInterval(100); sc->setWindow(99);
  sc->setAdvertisedDeviceCallbacks(new Raccolta(), true);
  schermo();
  Out.println("{\"iniettore\":\"pronto\"}");
}
void loop() {
  if (pulsante() == 1) { autoOn = !autoOn; stato = autoOn ? "Avvicina un tag" : "PRONTO"; schermo(); }
  if (autoOn) {
    NimBLEAddress a;
    if (piuVicino(a, true)) {
      String mac = hexMac(a);
      if (programma(a, autoFaz, autoNum)) {
        if (nFatti < 40) fatti[nFatti++] = mac;
        autoNum++; stato = "Avvicina il prossimo";
        Out.printf("{\"auto\":true,\"f\":\"%s\",\"n\":%u}\n", fazTesto(autoFaz).c_str(), autoNum);
        schermo();
      }
    }
  }
  static uint32_t disp = 0; if (millis() - disp > 2000) { disp = millis(); schermo(); }
  delay(50);
}
}

// ================================================================ scelta del ruolo col tasto (tenuto premuto all'accensione)
// daAvvio: nei primi 2 secondi dopo l'accensione, se il tasto viene tenuto premuto per 1 s si apre il menu
void menuRuolo(bool daAvvio) {
  if (daAvvio) {
    scrivi("AIRSOFT CONFLICT", String(RUOLO_T[ruolo]).substring(0, 10), "v" VERSIONE, "Tieni premuto il tasto", "per cambiare ruolo");
    uint32_t inizio = millis(), giu = 0; bool ok = false;
    while (millis() - inizio < 2000 || giu) {
      if (digitalRead(PULSANTE) == LOW) { if (!giu) giu = millis(); if (millis() - giu >= 1000) { ok = true; break; } }
      else giu = 0;
      delay(10);
    }
    if (!ok) return;
  }
  int sel = ruolo ? ruolo : 1;        // 1..5 = ruoli, 6 = annulla
  auto disegna = [&]() {
    if (!haOled) return;
    oled.clearDisplay(); oled.setTextColor(SSD1306_WHITE); oled.setFont(nullptr); oled.setTextSize(1);
    oled.setCursor(0, 0); oled.print("SCEGLI RUOLO"); piccolo("v" VERSIONE, 0, 6, true);
    const char *voci[] = { "", "BANDIERA", "HQ", "PATTUGLIA", "RIPETITORE", "PROG BEACON", "ANNULLA" };
    for (int i = 1; i <= 6; i++) {
      int y = 9 + (i - 1) * 8;
      if (i == sel) { oled.fillRect(0, y - 1, 128, 9, SSD1306_WHITE); oled.setTextColor(SSD1306_BLACK); }
      oled.setCursor(6, y); oled.print(String(i == sel ? "> " : "  ") + voci[i] + (i == ruolo ? " *" : ""));
      oled.setTextColor(SSD1306_WHITE);
    }
    piccolo("premi = avanti   tieni = OK", 0, 63);
    oled.display();
  };
  disegna();
  while (digitalRead(PULSANTE) == LOW) delay(10);   // aspetto che lo lasci
  pulsante();
  uint32_t tocco = millis();
  while (millis() - tocco < 60000) {
    int p = pulsante();
    if (p == 1) { sel = sel % 6 + 1; tocco = millis(); disegna(); }
    if (p == 2) {
      if (sel == 6) { scrittaGrande("RUOLO", "INVARIATO", false); delay(1000); return; }
      pref.putUChar("ruolo", sel);
      scrittaGrande("RUOLO", String(RUOLO_T[sel]).substring(0, 10), true); delay(1500);
      ESP.restart();
    }
    delay(10);
  }
}

void Nessuno::menu() { menuRuolo(false); schermo(); }

// ================================================================ smistamento per ruolo
void ricaricaRuolo() {
  saltiRete = impNum("salti");
  switch (ruolo) {
    case R_BANDIERA: Ban::carica(); break;
    case R_HQ: Hq::carica(); break;
    case R_PATTUGLIA: Pat::carica(); Pat::contrasto(); break;
    case R_RIPETITORE: Rip::carica(); break;
    case R_PROG: Prog::carica(); break;
  }
  // frequenza cambiata: riaccendo la radio
  if (conLoRa() && fabs(impNum("freq") - frequenza) > 0.0005) { if (accendiLoRa()) radio.startReceive(); }
}
bool comandoRuolo(const String &c) {
  switch (ruolo) {
    case R_BANDIERA: return Ban::comando(c);
    case R_HQ: return Hq::comando(c);
    case R_PATTUGLIA: return Pat::comando(c);
    case R_RIPETITORE: return Rip::comando(c);
    case R_PROG: return Prog::comando(c);
  }
  return false;
}

void setup() {
  Serial.begin(115200); delay(300);
  Wire.begin(I2C_SDA, I2C_SCL);
  if (!accendiPMU()) Serial.println("Chip di alimentazione non trovato");
  Wire.beginTransmission(0x3C); if (Wire.endTransmission() == 0) haOled = oled.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  uint64_t mac = ESP.getEfuseMac(); mioId = (uint16_t)((mac >> 32) & 0xFFFF);
  pinMode(PULSANTE, INPUT);
  pref.begin("wb", false);
  ruolo = pref.getUChar("ruolo", R_NESSUNO); if (ruolo >= N_RUOLI) ruolo = R_NESSUNO;
  menuRuolo(true);
  saltiRete = impNum("salti");
  scrivi("AIRSOFT CONFLICT", String(RUOLO_T[ruolo]).substring(0, 10), "id " + idTesto(mioId), "v" VERSIONE, "Avvio...");
  preparaSpegnimento();
  switch (ruolo) {
    case R_BANDIERA: Ban::setup(); break;
    case R_HQ: Hq::setup(); break;
    case R_PATTUGLIA: Pat::setup(); break;
    case R_RIPETITORE: Rip::setup(); break;
    case R_PROG: Prog::setup(); break;
    default: Nessuno::setup(); break;
  }
  esci("{\"avvio\":\"" + String(RUOLO_K[ruolo]) + "\",\"id\":\"" + idTesto(mioId) + "\",\"versione\":\"" VERSIONE "\",\"wb\":\"avvio\"}");
}
// tasto centrale tenuto: dopo 1,5 s dice cosa succede se lo lasci; a 10 s apre il menu del ruolo (in tutti i ruoli)
void tastoTenuto() {
  static uint32_t giuDa = 0, disegnato = 0;
  if (digitalRead(PULSANTE) != LOW) { giuDa = 0; return; }
  if (!giuDa) { giuDa = millis(); return; }
  uint32_t d = millis() - giuDa;
  if (d >= 10000) { giuDa = 0; menuRuolo(false); return; }
  if (d < 1500 || millis() - disegnato < 200) return;
  disegnato = millis();
  if (haOled) oled.ssd1306_command(0xAF);
  String n = String((10000 - d) / 1000 + 1) + " s";
  if (ruolo == R_BANDIERA && d < 5000) scrivi("TASTO TENUTO", "NEUTRA", "lascia ora = area", "neutra", "tieni = altro");
  else if (ruolo == R_BANDIERA) scrivi("TASTO TENUTO", Ban::muto ? "SUONO" : "MUTO", Ban::muto ? "lascia ora = suona" : "lascia ora = muta", "tieni ancora " + n, "= cambio ruolo");
  else if (d >= 4000) scrivi("TASTO TENUTO", "RUOLO", "tieni ancora " + n, "per cambiare ruolo", "lascia = annulla");
}
void loop() {
  controllaSpegnimento();
  leggiComandi();
  tastoTenuto();
  switch (ruolo) {
    case R_BANDIERA: Ban::loop(); break;
    case R_HQ: Hq::loop(); break;
    case R_PATTUGLIA: Pat::loop(); break;
    case R_RIPETITORE: Rip::loop(); break;
    case R_PROG: Prog::loop(); break;
    default: Nessuno::loop(); break;
  }
}
