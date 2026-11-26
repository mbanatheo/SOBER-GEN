/*
 * Sober Ignition System - ESP32 Firmware
 * Hardware:
 *   - ESP32 DevKit V1 (Wi-Fi)
 *   - MQ-3 Alcohol Gas Sensor (Analog AO -> GPIO 34 [ADC1])
 *   - I2C 16x2 LCD Display (SDA -> GPIO 21, SCL -> GPIO 22, Addr 0x27)
 *   - Motor Driver (L298N / L293D): IN1 -> GPIO 26, IN2 -> GPIO 27, ENA -> GPIO 14
 *   - Green LED (Sober / Car Moving) -> GPIO 25
 *   - Red LED (Alcohol Detected / Stopped) -> GPIO 33
 *   - Active Buzzer (Alert) -> GPIO 13
 *
 * Libraries required (Arduino Library Manager):
 *   1. LiquidCrystal I2C (by Frank de Brabander)
 *   2. ArduinoJson (by Benoit Blanchon, v7+)
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ArduinoJson.h>
#include <Preferences.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID       = "YOUR_COMPANY_WIFI_SSID";
const char* WIFI_PASSWORD   = "YOUR_COMPANY_WIFI_PASSWORD";

// Backend server URL:
//   Local Wi-Fi : "http://192.168.1.50:3000"
//   Render Cloud: "https://sober-gen.onrender.com"
const char* SERVER_BASE_URL = "https://sober-gen.onrender.com";

// Device credentials registered in the Transport Company Dashboard
const char* DEVICE_ID       = "ESP32-BUS-01";
const char* DEVICE_API_KEY  = "dev-key-bus-01";

// ===================== PIN DEFINITIONS ========================
const int MQ3_PIN        = 34; // ADC1_CH6 (safe to use alongside Wi-Fi)
const int GREEN_LED_PIN  = 25;
const int RED_LED_PIN    = 33;
const int BUZZER_PIN     = 13;
const int MOTOR_IN1_PIN  = 26;
const int MOTOR_IN2_PIN  = 27;
const int MOTOR_ENA_PIN  = 14; // PWM speed control pin

// ===================== TIMING & CONSTANTS =====================
const unsigned long WARMUP_MS           = 15000; // 15s sensor warm-up (set 60000+ in production)
const unsigned long TELEMETRY_INTERVAL  = 2000;  // Send status every 2 seconds
const unsigned long CONFIG_INTERVAL     = 5000;  // Pull driver/lock/threshold every 5 seconds
const unsigned long BUZZER_TOGGLE_MS    = 350;   // Pulsed alarm cadence

const int MOTOR_PWM_FREQ       = 5000;
const int MOTOR_PWM_RESOLUTION = 8;
const int MOTOR_PWM_CHANNEL    = 0;
const int MOTOR_RUN_DUTY       = 220;   // 0..255 speed when sober

// ===================== GLOBAL STATE ===========================
LiquidCrystal_I2C lcd(0x27, 16, 2); // Change to 0x3F if your LCD uses 0x3F
Preferences prefs;

int alcoholThreshold = 1800; // Default 12-bit ADC threshold (0-4095)
bool remoteLock      = false;
String assignedDriver = "Unassigned";

unsigned long bootTime          = 0;
unsigned long lastTelemetryMs   = 0;
unsigned long lastConfigMs      = 0;
unsigned long lastBuzzerToggle  = 0;
bool buzzerToneState            = false;

String lastStateKey             = "";
String lcdLine1                 = "";
String lcdLine2                 = "";

// ===================== HARDWARE HELPERS =======================
void setupMotorPwm() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(MOTOR_ENA_PIN, MOTOR_PWM_FREQ, MOTOR_PWM_RESOLUTION);
#else
  ledcSetup(MOTOR_PWM_CHANNEL, MOTOR_PWM_FREQ, MOTOR_PWM_RESOLUTION);
  ledcAttachPin(MOTOR_ENA_PIN, MOTOR_PWM_CHANNEL);
#endif
}

void setMotorSpeed(int duty) {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(MOTOR_ENA_PIN, duty);
#else
  ledcWrite(MOTOR_PWM_CHANNEL, duty);
#endif
}

void startMotor() {
  digitalWrite(MOTOR_IN1_PIN, HIGH);
  digitalWrite(MOTOR_IN2_PIN, LOW);
  setMotorSpeed(MOTOR_RUN_DUTY);
}

void stopMotor() {
  digitalWrite(MOTOR_IN1_PIN, LOW);
  digitalWrite(MOTOR_IN2_PIN, LOW);
  setMotorSpeed(0);
}

int readMq3Averaged(int samples = 10) {
  long sum = 0;
  for (int i = 0; i < samples; i++) {
    sum += analogRead(MQ3_PIN);
    delay(5);
  }
  return (int)(sum / samples);
}

// Approximate BAC % estimate from raw ADC above clean-air baseline (~400)
float estimateBac(int rawAdc) {
  if (rawAdc <= 450) return 0.000f;
  float normalized = (float)(rawAdc - 450) / 3645.0f;
  float bac = normalized * 0.25f;
  return bac < 0.0f ? 0.0f : bac;
}

String pad16(String s) {
  if (s.length() > 16) return s.substring(0, 16);
  while (s.length() < 16) s += " ";
  return s;
}

void updateLcd(const String& line1, const String& line2) {
  String p1 = pad16(line1);
  String p2 = pad16(line2);
  if (p1 != lcdLine1 || p2 != lcdLine2) {
    lcdLine1 = p1;
    lcdLine2 = p2;
    lcd.setCursor(0, 0);
    lcd.print(lcdLine1);
    lcd.setCursor(0, 1);
    lcd.print(lcdLine2);
  }
}

// ===================== WI-FI & API SYNC =======================
void ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) return;

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  updateLcd("Connecting WiFi", String(DEVICE_ID));
  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 12000) {
    delay(300);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi connected! IP: " + WiFi.localIP().toString());
    updateLcd("WiFi Connected", WiFi.localIP().toString());
    delay(800);
  } else {
    Serial.println("\nWiFi offline - running local fail-safe");
    updateLcd("WiFi Offline", "Local Safe Mode");
    delay(800);
  }
}

WiFiClientSecure secureClient;

bool beginHttpRequest(HTTPClient& http, const String& url) {
  if (url.startsWith("https://")) {
    secureClient.setInsecure(); // Supports Render TLS without hardcoding rotating CA certs
    return http.begin(secureClient, url);
  }
  return http.begin(url);
}

void fetchDeviceConfig() {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(SERVER_BASE_URL) + "/api/devices/" + DEVICE_ID + "/config";
  beginHttpRequest(http, url);
  http.addHeader("x-device-key", DEVICE_API_KEY);
  http.setTimeout(5000);

  int httpCode = http.GET();
  if (httpCode == 200) {
    String payload = http.getString();
    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, payload);
    if (!err) {
      int newThreshold = doc["alcoholThreshold"] | alcoholThreshold;
      bool newLock     = doc["remoteLock"] | false;
      const char* drv  = doc["driverName"] | "Unassigned";

      if (newThreshold != alcoholThreshold) {
        alcoholThreshold = newThreshold;
        prefs.putInt("threshold", alcoholThreshold);
      }
      remoteLock = newLock;
      prefs.putBool("remoteLock", remoteLock);
      assignedDriver = String(drv);
    }
  } else {
    Serial.printf("Config GET failed (%d)\n", httpCode);
  }
  http.end();
}

void sendTelemetry(int rawAdc, float bac, bool alcoholDetected, bool motorRunning,
                   bool buzzerActive, const String& ledState, const String& eventType) {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(SERVER_BASE_URL) + "/api/telemetry";
  beginHttpRequest(http, url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", DEVICE_API_KEY);
  http.setTimeout(5000);

  JsonDocument doc;
  doc["deviceId"]        = DEVICE_ID;
  doc["rawAdc"]          = rawAdc;
  doc["bacEstimate"]     = serialized(String(bac, 3));
  doc["alcoholDetected"] = alcoholDetected;
  doc["ignitionAllowed"] = (!alcoholDetected && !remoteLock);
  doc["motorRunning"]    = motorRunning;
  doc["buzzerActive"]    = buzzerActive;
  doc["ledState"]        = ledState;
  doc["lcdLine1"]        = lcdLine1;
  doc["lcdLine2"]        = lcdLine2;
  doc["wifiRssi"]        = WiFi.RSSI();
  doc["eventType"]       = eventType;

  String body;
  serializeJson(doc, body);
  int httpCode = http.POST(body);
  if (httpCode < 200 || httpCode >= 300) {
    Serial.printf("Telemetry POST failed (%d)\n", httpCode);
  }
  http.end();
}

// ===================== SETUP & LOOP ===========================
void setup() {
  Serial.begin(115200);

  pinMode(MQ3_PIN, INPUT);
  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(MOTOR_IN1_PIN, OUTPUT);
  pinMode(MOTOR_IN2_PIN, OUTPUT);

  setupMotorPwm();
  stopMotor();
  digitalWrite(GREEN_LED_PIN, LOW);
  digitalWrite(RED_LED_PIN, HIGH); // Safe locked state during boot
  digitalWrite(BUZZER_PIN, LOW);

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  updateLcd("Sober Ignition", "Booting ESP32...");

  prefs.begin("sober_cfg", false);
  alcoholThreshold = prefs.getInt("threshold", 1800);
  remoteLock       = prefs.getBool("remoteLock", false);

  ensureWifiConnected();
  fetchDeviceConfig();

  bootTime = millis();
}

void loop() {
  unsigned long now = millis();

  // Keep Wi-Fi alive (non-blocking reconnect check every config cycle)
  if (now - lastConfigMs >= CONFIG_INTERVAL) {
    lastConfigMs = now;
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.reconnect();
    } else {
      fetchDeviceConfig();
    }
  }

  // MQ-3 Warm-up phase so readings stabilize before allowing ignition
  if (now - bootTime < WARMUP_MS) {
    int secLeft = (WARMUP_MS - (now - bootTime)) / 1000 + 1;
    stopMotor();
    digitalWrite(GREEN_LED_PIN, LOW);
    digitalWrite(RED_LED_PIN, HIGH);
    digitalWrite(BUZZER_PIN, LOW);
    updateLcd("MQ-3 Warming Up", "Wait: " + String(secLeft) + "s");
    delay(250);
    return;
  }

  // 1. Read MQ-3 sensor
  int rawAdc = readMq3Averaged();
  float bac  = estimateBac(rawAdc);
  bool alcoholDetected = (rawAdc >= alcoholThreshold);

  bool motorRunning = false;
  bool buzzerActive = false;
  String ledState   = "RED";
  String stateKey   = "";
  String eventType  = "TELEMETRY";

  // 2. Actuate Motor Driver, LEDs, Buzzer, and LCD
  if (remoteLock) {
    // Transport company remotely immobilized the vehicle
    stopMotor();
    digitalWrite(GREEN_LED_PIN, LOW);
    digitalWrite(RED_LED_PIN, HIGH);
    digitalWrite(BUZZER_PIN, LOW);
    motorRunning = false;
    buzzerActive = false;
    ledState     = "RED";
    stateKey     = "REMOTE_LOCK";
    updateLcd("VEHICLE LOCKED", "BY FLEET MANAGER");
  } else if (alcoholDetected) {
    // Alcohol detected -> Stop ignition, Red LED ON, Buzzer Alert
    stopMotor();
    digitalWrite(GREEN_LED_PIN, LOW);
    digitalWrite(RED_LED_PIN, HIGH);

    if (now - lastBuzzerToggle >= BUZZER_TOGGLE_MS) {
      lastBuzzerToggle = now;
      buzzerToneState = !buzzerToneState;
      digitalWrite(BUZZER_PIN, buzzerToneState ? HIGH : LOW);
    }

    motorRunning = false;
    buzzerActive = true;
    ledState     = "RED";
    stateKey     = "ALCOHOL";

    String l2 = "STOP! ADC:" + String(rawAdc);
    updateLcd("ALCOHOL DETECTED", l2);
  } else {
    // Sober -> Green LED ON, Buzzer OFF, Car Motor Running
    startMotor();
    digitalWrite(GREEN_LED_PIN, HIGH);
    digitalWrite(RED_LED_PIN, LOW);
    digitalWrite(BUZZER_PIN, LOW);
    buzzerToneState = false;

    motorRunning = true;
    buzzerActive = false;
    ledState     = "GREEN";
    stateKey     = "SOBER";

    String drvShort = assignedDriver;
    if (drvShort.length() > 11) drvShort = drvShort.substring(0, 11);
    updateLcd("SOBER:" + drvShort, "GO! ADC:" + String(rawAdc));
  }

  // 3. Immediately report state transitions or periodic telemetry over Wi-Fi
  bool stateChanged = (lastStateKey != "" && stateKey != lastStateKey);
  if (stateChanged) {
    if (stateKey == "ALCOHOL") eventType = "ALCOHOL_ALERT";
    else if (stateKey == "SOBER") eventType = "IGNITION_STARTED";
    else if (stateKey == "REMOTE_LOCK") eventType = "REMOTE_LOCK";
  }
  lastStateKey = stateKey;

  if (stateChanged || (now - lastTelemetryMs >= TELEMETRY_INTERVAL)) {
    lastTelemetryMs = now;
    sendTelemetry(rawAdc, bac, alcoholDetected, motorRunning, buzzerActive, ledState, eventType);
  }

  delay(80);
}
