# SOBER GEN — ESP32 Sober Ignition & Wi-Fi Fleet Management System

An end-to-end IoT and Transport Company Fleet Management solution combining an **ESP32 Sober Ignition Controller** (MQ-3 Alcohol Sensor, I2C 16x2 LCD, Motor Driver, Buzzer, Green & Red LEDs) with a **Wi-Fi Backend API** (Node.js + SQLite + Server-Sent Events) and **Fleet Control Dashboard**.

---

## Project Structure

- `firmware/esp32_sober_ignition/esp32_sober_ignition.ino` — ESP32 Arduino sketch with Wi-Fi sync, MQ-3 sensing, I2C LCD display, L298N motor driver control, LEDs, and pulsed buzzer alert.
- `firmware/WIRING_AND_SETUP.md` — Pinout table, bill of materials, and Arduino IDE setup guide.
- `backend/src/server.js` — HTTP + SSE server listening on `0.0.0.0:3000` (LAN-accessible for ESP32 devices over Wi-Fi).
- `backend/src/app.js` — REST API for drivers, vehicles, ESP32 config/telemetry, alerts, and logs.
- `backend/src/db.js` — SQLite schema via Node's built-in `node:sqlite`.
- `backend/src/seed.js` — Pre-seeded fleet manager, drivers, and 3 ESP32 vehicles.
- `backend/tests/api.test.js` — Automated integration tests (`node --test`).
- `frontend/` — Fleet management web dashboard with a **Live Hardware Twin** and built-in **ESP32 Wi-Fi Simulator**.

---

## Quick Start

1. **Start the backend & web dashboard** (Node.js 22+ required, tested on Node v26):
   ```bash
   npm start
   ```
   The terminal prints both `http://localhost:3000` and your PC's LAN Wi-Fi URL (e.g., `http://192.168.1.50:3000`) for your ESP32.

2. **Open the Transport Company Dashboard**:
   - Visit `http://localhost:3000`
   - Sign in with demo credentials: `admin@transfleet.com` / `fleet1234`

3. **Test Without Physical Hardware**:
   - Open the **ESP32 Simulator** tab to drag the MQ-3 Alcohol slider and send real Wi-Fi telemetry to the backend, watching the LCD, LEDs, Buzzer, and Motor Driver update live on the **Live Fleet** tab.

4. **Run Automated Tests**:
   ```bash
   npm test
   ```

---

## Deploying to Render

This repository includes `render.yaml` and `.node-version` (`24.0.0`) so it is ready to deploy on Render:

1. Push this `SOBER-GEN` folder to a new GitHub repository named **`SOBER-GEN`** (GitHub converts `SOBER GEN` to `SOBER-GEN`).
2. In the [Render Dashboard](https://dashboard.render.com), click **New → Blueprint** (or **New → Web Service**), connect `SOBER-GEN`, and Render will auto-read `render.yaml` (`npm start`, `/api/health`, `NODE_VERSION=24.0.0`).
3. Once deployed (e.g. `https://sober-gen.onrender.com`), update `SERVER_BASE_URL` in `firmware/esp32_sober_ignition/esp32_sober_ignition.ino` to your Render HTTPS URL — the firmware automatically detects `https://` and uses `WiFiClientSecure`.
4. *(Optional persistent SQLite across redeploys)*: Upgrade the service in `render.yaml` from `plan: free` to `plan: starter`, set `DB_PATH=/var/data/fleet.db`, and uncomment the `disk` section in `render.yaml`.

