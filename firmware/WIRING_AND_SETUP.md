# ESP32 Sober Ignition System — Hardware Wiring & Setup Guide

## 1. Bill of Materials
- **ESP32 DevKit V1** (30-pin or 38-pin Wi-Fi board)
- **MQ-3 Alcohol Sensor Module** (VCC, GND, AO, DO)
- **I2C 16x2 LCD Display** (PCF8574 backpack: VCC, GND, SDA, SCL)
- **L298N Motor Driver** (or L293D / MOSFET ignition relay + DC Motor representing the vehicle engine)
- **1 × Green LED** + **220 Ω resistor**
- **1 × Red LED** + **220 Ω resistor**
- **1 × Active Buzzer** (3.3V–5V)
- **Power Supply**: 5V–12V external battery pack for the Motor Driver + USB/5V regulator for ESP32 (with **common GND**)
- Optional protection: **10 kΩ + 20 kΩ resistors** (voltage divider on MQ-3 `AO` if your MQ-3 outputs up to 5V)

---

## 2. Pinout Table

| Component | Module Pin | ESP32 GPIO | Notes |
|---|---|---|---|
| **MQ-3 Alcohol Sensor** | `VCC` | `VIN (5V)` | MQ-3 heater requires 5V |
| **MQ-3 Alcohol Sensor** | `GND` | `GND` | Common ground |
| **MQ-3 Alcohol Sensor** | `AO` | `GPIO 34` | ADC1_CH6 (ADC2 cannot be used with Wi-Fi!). Use 10k/20k divider if AO exceeds 3.3V |
| **I2C 16x2 LCD** | `VCC` | `VIN (5V)` | Backlight runs brightest on 5V |
| **I2C 16x2 LCD** | `GND` | `GND` | Common ground |
| **I2C 16x2 LCD** | `SDA` | `GPIO 21` | Default ESP32 I2C SDA |
| **I2C 16x2 LCD** | `SCL` | `GPIO 22` | Default ESP32 I2C SCL (address `0x27` or `0x3F`) |
| **Motor Driver (L298N)** | `IN1` | `GPIO 26` | Motor direction / ignition enable |
| **Motor Driver (L298N)** | `IN2` | `GPIO 27` | Motor direction return |
| **Motor Driver (L298N)** | `ENA` | `GPIO 14` | PWM speed control (remove L298N ENA jumper) |
| **Motor Driver (L298N)** | `GND` | `GND` | Must share GND with ESP32 |
| **Green LED (+220Ω)** | `Anode (+)` | `GPIO 25` | ON when sober & motor running |
| **Red LED (+220Ω)** | `Anode (+)` | `GPIO 33` | ON when alcohol detected or fleet-locked |
| **Active Buzzer** | `VCC (+)` | `GPIO 13` | Pulses when alcohol is detected |
| **Active Buzzer** | `GND (-)` | `GND` | Common ground |

---

## 3. Arduino IDE Setup
1. Install **ESP32 Board Support** in Arduino IDE (`https://espressif.github.io/arduino-esp32/package_esp32_index.json`).
2. Install required libraries via **Tools → Manage Libraries**:
   - `LiquidCrystal I2C` (by Frank de Brabander)
   - `ArduinoJson` (by Benoit Blanchon, v7+)
3. Open `firmware/esp32_sober_ignition/esp32_sober_ignition.ino`.
4. Update these lines at the top of the sketch:
   - `WIFI_SSID` & `WIFI_PASSWORD` — your Transport Company Wi-Fi network.
   - `SERVER_BASE_URL` — LAN IP of the computer running the backend server (e.g., `http://192.168.1.50:3000`).
   - `DEVICE_ID` & `DEVICE_API_KEY` — copy from the **Vehicles & ESP32** tab in the web dashboard (e.g., `ESP32-BUS-01` / `dev-key-bus-01`).
5. Upload to ESP32 and open Serial Monitor at **115200 baud**.

---

## 4. Operating States

| Condition | Motor Driver | Green LED | Red LED | Buzzer | I2C LCD Display |
|---|---|---|---|---|---|
| **Warming Up** | OFF (Stopped) | OFF | ON | OFF | `MQ-3 Warming Up` / `Wait: XXs` |
| **Sober (`ADC < Threshold`)** | ON (Car Moves) | ON | OFF | OFF | `SOBER:<Driver>` / `GO! ADC:XXX` |
| **Alcohol Detected (`ADC >= Threshold`)** | OFF (Stopped) | OFF | ON | **RINGING** | `ALCOHOL DETECTED` / `STOP! ADC:XXX` |
| **Fleet Remote Lock** | OFF (Stopped) | OFF | ON | OFF | `VEHICLE LOCKED` / `BY FLEET MANAGER` |
