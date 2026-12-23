import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSession, getSessionUser, hashPassword, verifyPassword } from './auth.js';
import { SseHub } from './events.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '../../frontend');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const VALID_DRIVER_STATUSES = new Set(['active', 'on_duty', 'suspended', 'blocked_alcohol']);
const ONLINE_WINDOW_MS = 30000;

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-device-key',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  const maxBytes = 256 * 1024;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 });
  }
}

function extractBearerToken(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const queryToken = url.searchParams.get('token');
  return queryToken ? queryToken.trim() : null;
}

function isOnline(lastSeenAt) {
  if (!lastSeenAt) return false;
  const ms = Date.parse(lastSeenAt);
  return Number.isFinite(ms) && Date.now() - ms <= ONLINE_WINDOW_MS;
}

function mapVehicleRow(row) {
  return {
    id: row.id,
    plateNumber: row.plate_number,
    model: row.model,
    deviceId: row.device_id,
    deviceApiKey: row.device_api_key,
    driverId: row.driver_id,
    driverName: row.driver_name || 'Unassigned',
    driverStatus: row.driver_status || null,
    alcoholThreshold: row.alcohol_threshold,
    remoteLock: Boolean(row.remote_lock),
    lastSeenAt: row.last_seen_at,
    online: isOnline(row.last_seen_at),
    wifiRssi: row.wifi_rssi,
    currentRawAdc: row.current_raw_adc,
    currentBac: row.current_bac,
    ignitionState: row.ignition_state,
    ledState: row.led_state,
    buzzerActive: Boolean(row.buzzer_active),
    lcdLine1: row.lcd_line1,
    lcdLine2: row.lcd_line2,
    createdAt: row.created_at
  };
}

function fetchVehicleById(db, id) {
  const row = db
    .prepare(
      `SELECT v.*, d.name AS driver_name, d.status AS driver_status
       FROM vehicles v
       LEFT JOIN drivers d ON d.id = v.driver_id
       WHERE v.id = ?`
    )
    .get(id);
  return row ? mapVehicleRow(row) : null;
}

function listAllVehicles(db) {
  const rows = db
    .prepare(
      `SELECT v.*, d.name AS driver_name, d.status AS driver_status
       FROM vehicles v
       LEFT JOIN drivers d ON d.id = v.driver_id
       ORDER BY v.id ASC`
    )
    .all();
  return rows.map(mapVehicleRow);
}

function listAllDrivers(db) {
  return db
    .prepare(
      `SELECT d.*,
              v.id AS vehicle_id,
              v.plate_number AS assigned_plate,
              v.device_id AS assigned_device_id,
              (SELECT COUNT(*) FROM alerts a WHERE a.driver_id = d.id) AS incident_count
       FROM drivers d
       LEFT JOIN vehicles v ON v.driver_id = d.id
       ORDER BY d.id ASC`
    )
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      licenseNumber: r.license_number,
      phone: r.phone,
      status: r.status,
      notes: r.notes,
      vehicleId: r.vehicle_id || null,
      assignedPlate: r.assigned_plate || null,
      assignedDeviceId: r.assigned_device_id || null,
      incidentCount: r.incident_count || 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
}

function serveStaticFile(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(FRONTEND_DIR, `.${safePath}`);
  if (!resolved.startsWith(FRONTEND_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(FRONTEND_DIR, 'index.html');
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

/**
 * Create the HTTP request handler and SSE hub bound to the provided SQLite DB.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createApp(db) {
  const sseHub = new SseHub();

  function requireAuth(req, res, url) {
    const token = extractBearerToken(req, url);
    const user = getSessionUser(db, token);
    if (!user) {
      sendJson(res, 401, { error: 'Authentication required' });
      return null;
    }
    return user;
  }

  async function handler(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-device-key',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      // Static frontend files
      if (!pathname.startsWith('/api/')) {
        serveStaticFile(pathname, res);
        return;
      }

      // Health check
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, time: new Date().toISOString() });
        return;
      }

      // Auth endpoints
      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (!email || !password) {
          sendJson(res, 400, { error: 'Email and password are required' });
          return;
        }
        const user = db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
        if (!user || !verifyPassword(password, user.password_hash)) {
          sendJson(res, 401, { error: 'Invalid email or password' });
          return;
        }
        const { token, expiresAt } = createSession(db, user.id);
        sendJson(res, 200, {
          token,
          expiresAt,
          user: { id: user.id, email: user.email, name: user.name, role: user.role }
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const user = requireAuth(req, res, url);
        if (!user) return;
        sendJson(res, 200, { user });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/change-credentials') {
        const user = requireAuth(req, res, url);
        if (!user) return;

        const body = await readJsonBody(req);
        const currentPassword = String(body.currentPassword || '');
        const newEmail = String(body.email || '').trim().toLowerCase();
        const newPassword = String(body.newPassword || '');
        if (!currentPassword || !newEmail || !newPassword) {
          sendJson(res, 400, { error: 'Current password, email, and new password are required' });
          return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
          sendJson(res, 400, { error: 'Enter a valid email address' });
          return;
        }
        if (newPassword.length < 12 || newPassword.length > 128) {
          sendJson(res, 400, { error: 'New password must be between 12 and 128 characters' });
          return;
        }

        const storedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        if (!storedUser || !verifyPassword(currentPassword, storedUser.password_hash)) {
          sendJson(res, 403, { error: 'Current password is incorrect' });
          return;
        }
        if (verifyPassword(newPassword, storedUser.password_hash)) {
          sendJson(res, 400, { error: 'Choose a password different from your current password' });
          return;
        }
        const emailInUse = db
          .prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?')
          .get(newEmail, user.id);
        if (emailInUse) {
          sendJson(res, 409, { error: 'That email address is already in use' });
          return;
        }

        db.exec('BEGIN');
        let session;
        try {
          db.prepare('UPDATE users SET email = ?, password_hash = ? WHERE id = ?').run(
            newEmail,
            hashPassword(newPassword),
            user.id
          );
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
          session = createSession(db, user.id);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        sendJson(res, 200, {
          token: session.token,
          expiresAt: session.expiresAt,
          user: { id: user.id, email: newEmail, name: user.name, role: user.role }
        });
        return;
      }

      // Real-time SSE stream
      if (req.method === 'GET' && pathname === '/api/events') {
        const user = requireAuth(req, res, url);
        if (!user) return;
        sseHub.addClient(req, res);
        return;
      }

      // ==================== ESP32 WI-FI HARDWARE ENDPOINTS ====================
      const deviceConfigMatch = pathname.match(/^\/api\/devices\/([^/]+)\/config$/);
      if (req.method === 'GET' && deviceConfigMatch) {
        const deviceId = decodeURIComponent(deviceConfigMatch[1]);
        const deviceKey = String(
          req.headers['x-device-key'] || url.searchParams.get('deviceKey') || ''
        ).trim();

        const vehicle = db
          .prepare(
            `SELECT v.*, d.name AS driver_name
             FROM vehicles v
             LEFT JOIN drivers d ON d.id = v.driver_id
             WHERE v.device_id = ?`
          )
          .get(deviceId);

        if (!vehicle) {
          sendJson(res, 404, { error: 'Unknown ESP32 deviceId' });
          return;
        }
        if (!deviceKey || deviceKey !== vehicle.device_api_key) {
          sendJson(res, 401, { error: 'Invalid device API key' });
          return;
        }

        const nowIso = new Date().toISOString();
        db.prepare('UPDATE vehicles SET last_seen_at = ? WHERE id = ?').run(nowIso, vehicle.id);

        sendJson(res, 200, {
          deviceId: vehicle.device_id,
          plateNumber: vehicle.plate_number,
          driverId: vehicle.driver_id,
          driverName: vehicle.driver_name || 'Unassigned',
          alcoholThreshold: vehicle.alcohol_threshold,
          remoteLock: Boolean(vehicle.remote_lock),
          serverTime: nowIso
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/telemetry') {
        const body = await readJsonBody(req);
        const deviceId = String(body.deviceId || '').trim();
        const deviceKey = String(req.headers['x-device-key'] || body.deviceKey || '').trim();

        if (!deviceId) {
          sendJson(res, 400, { error: 'deviceId is required' });
          return;
        }

        const vehicle = db
          .prepare(
            `SELECT v.*, d.name AS driver_name
             FROM vehicles v
             LEFT JOIN drivers d ON d.id = v.driver_id
             WHERE v.device_id = ?`
          )
          .get(deviceId);

        if (!vehicle) {
          sendJson(res, 404, { error: 'Unknown ESP32 deviceId' });
          return;
        }
        if (!deviceKey || deviceKey !== vehicle.device_api_key) {
          sendJson(res, 401, { error: 'Invalid device API key' });
          return;
        }

        const rawAdc = Math.max(0, Math.min(4095, Math.round(Number(body.rawAdc ?? 0))));
        const bacEstimate = Number(
          Number.isFinite(Number(body.bacEstimate))
            ? Number(body.bacEstimate)
            : Math.max(0, ((rawAdc - 450) / 3645) * 0.25)
        );
        const alcoholDetected =
          rawAdc >= vehicle.alcohol_threshold || Boolean(body.alcoholDetected);
        const remoteLocked = Boolean(vehicle.remote_lock);
        const ignitionAllowed = !alcoholDetected && !remoteLocked;
        const motorRunning = ignitionAllowed && body.motorRunning !== false;
        const buzzerActive = alcoholDetected ? true : Boolean(body.buzzerActive);
        const ledState = ignitionAllowed ? 'GREEN' : 'RED';
        const ignitionState = remoteLocked
          ? 'LOCKED_REMOTE'
          : alcoholDetected
            ? 'STOPPED_ALCOHOL'
            : 'RUNNING';

        const driverName = vehicle.driver_name || 'Unassigned';
        const lcdLine1 = String(
          body.lcdLine1 ||
            (remoteLocked
              ? 'VEHICLE LOCKED'
              : alcoholDetected
                ? 'ALCOHOL DETECTED'
                : `SOBER:${driverName.slice(0, 10)}`)
        ).slice(0, 16);
        const lcdLine2 = String(
          body.lcdLine2 ||
            (remoteLocked
              ? 'BY FLEET MANAGER'
              : alcoholDetected
                ? `STOP! ADC:${rawAdc}`
                : `GO! ADC:${rawAdc}`)
        ).slice(0, 16);

        const wifiRssi = body.wifiRssi !== undefined ? Number(body.wifiRssi) : vehicle.wifi_rssi;
        const eventType = String(
          body.eventType || (alcoholDetected ? 'ALCOHOL_ALERT' : 'TELEMETRY')
        );
        const nowIso = new Date().toISOString();

        const previouslyStoppedAlcohol = vehicle.ignition_state === 'STOPPED_ALCOHOL';

        db.prepare(
          `UPDATE vehicles
           SET last_seen_at = ?, wifi_rssi = ?, current_raw_adc = ?, current_bac = ?,
               ignition_state = ?, led_state = ?, buzzer_active = ?,
               lcd_line1 = ?, lcd_line2 = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          nowIso,
          wifiRssi,
          rawAdc,
          Number(bacEstimate.toFixed(3)),
          ignitionState,
          ledState,
          buzzerActive ? 1 : 0,
          lcdLine1,
          lcdLine2,
          nowIso,
          vehicle.id
        );

        const logRes = db
          .prepare(
            `INSERT INTO telemetry_logs (
              vehicle_id, device_id, driver_id, driver_name, raw_adc, bac_estimate,
              alcohol_detected, ignition_allowed, motor_running, buzzer_active,
              led_state, lcd_line1, lcd_line2, event_type, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            vehicle.id,
            deviceId,
            vehicle.driver_id,
            driverName,
            rawAdc,
            Number(bacEstimate.toFixed(3)),
            alcoholDetected ? 1 : 0,
            ignitionAllowed ? 1 : 0,
            motorRunning ? 1 : 0,
            buzzerActive ? 1 : 0,
            ledState,
            lcdLine1,
            lcdLine2,
            eventType,
            nowIso
          );

        let createdAlert = null;
        if (alcoholDetected && (!previouslyStoppedAlcohol || eventType === 'ALCOHOL_ALERT')) {
          const message = `Alcohol detected on ${vehicle.plate_number} (Driver: ${driverName}). Ignition stopped & buzzer active.`;
          const alertRes = db
            .prepare(
              `INSERT INTO alerts (
                vehicle_id, driver_id, device_id, severity, message, raw_adc, bac_estimate, created_at
              ) VALUES (?, ?, ?, 'CRITICAL', ?, ?, ?, ?)`
            )
            .run(
              vehicle.id,
              vehicle.driver_id,
              deviceId,
              message,
              rawAdc,
              Number(bacEstimate.toFixed(3)),
              nowIso
            );

          if (vehicle.driver_id) {
            db.prepare(
              `UPDATE drivers SET status = 'blocked_alcohol', updated_at = ? WHERE id = ?`
            ).run(nowIso, vehicle.driver_id);
          }

          createdAlert = db
            .prepare(
              `SELECT a.*, v.plate_number, d.name AS driver_name
               FROM alerts a
               JOIN vehicles v ON v.id = a.vehicle_id
               LEFT JOIN drivers d ON d.id = a.driver_id
               WHERE a.id = ?`
            )
            .get(alertRes.lastInsertRowid);
        }

        const updatedVehicle = fetchVehicleById(db, vehicle.id);
        sseHub.broadcast('telemetry', {
          vehicle: updatedVehicle,
          logId: Number(logRes.lastInsertRowid)
        });
        if (createdAlert) {
          sseHub.broadcast('alert', { alert: createdAlert });
          sseHub.broadcast('driver_updated', { driverId: vehicle.driver_id });
        }

        sendJson(res, 200, {
          ok: true,
          ignitionAllowed,
          ignitionState,
          alcoholThreshold: vehicle.alcohol_threshold,
          remoteLock: remoteLocked,
          vehicle: updatedVehicle,
          alertCreated: Boolean(createdAlert)
        });
        return;
      }

      // ==================== FLEET MANAGER PORTAL ROUTES ====================
      const user = requireAuth(req, res, url);
      if (!user) return;

      // Dashboard summary
      if (req.method === 'GET' && pathname === '/api/dashboard') {
        const vehicles = listAllVehicles(db);
        const drivers = listAllDrivers(db);
        const alerts = db
          .prepare(
            `SELECT a.*, v.plate_number, d.name AS driver_name
             FROM alerts a
             JOIN vehicles v ON v.id = a.vehicle_id
             LEFT JOIN drivers d ON d.id = a.driver_id
             ORDER BY a.id DESC
             LIMIT 30`
          )
          .all();

        sendJson(res, 200, { vehicles, drivers, alerts });
        return;
      }

      // Drivers CRUD
      if (req.method === 'GET' && pathname === '/api/drivers') {
        sendJson(res, 200, { drivers: listAllDrivers(db) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/drivers') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const licenseNumber = String(body.licenseNumber || '').trim();
        const phone = String(body.phone || '').trim();
        const status = String(body.status || 'active').trim();
        const notes = String(body.notes || '').trim();

        if (!name || !licenseNumber || !phone) {
          sendJson(res, 400, { error: 'Name, licenseNumber, and phone are required' });
          return;
        }
        if (!VALID_DRIVER_STATUSES.has(status)) {
          sendJson(res, 400, { error: 'Invalid driver status' });
          return;
        }

        const result = db
          .prepare(
            'INSERT INTO drivers (name, license_number, phone, status, notes) VALUES (?, ?, ?, ?, ?)'
          )
          .run(name, licenseNumber, phone, status, notes);

        const driver = listAllDrivers(db).find((d) => d.id === Number(result.lastInsertRowid));
        sseHub.broadcast('driver_updated', { driver });
        sendJson(res, 201, { driver });
        return;
      }

      const driverIdMatch = pathname.match(/^\/api\/drivers\/(\d+)$/);
      if (driverIdMatch) {
        const driverId = Number(driverIdMatch[1]);
        const existing = db.prepare('SELECT * FROM drivers WHERE id = ?').get(driverId);
        if (!existing) {
          sendJson(res, 404, { error: 'Driver not found' });
          return;
        }

        if (req.method === 'GET') {
          const driver = listAllDrivers(db).find((d) => d.id === driverId);
          sendJson(res, 200, { driver });
          return;
        }

        if (req.method === 'PUT' || req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const name = body.name !== undefined ? String(body.name).trim() : existing.name;
          const licenseNumber =
            body.licenseNumber !== undefined
              ? String(body.licenseNumber).trim()
              : existing.license_number;
          const phone = body.phone !== undefined ? String(body.phone).trim() : existing.phone;
          const status = body.status !== undefined ? String(body.status).trim() : existing.status;
          const notes = body.notes !== undefined ? String(body.notes).trim() : existing.notes;

          if (!name || !licenseNumber || !phone) {
            sendJson(res, 400, { error: 'Name, licenseNumber, and phone cannot be empty' });
            return;
          }
          if (!VALID_DRIVER_STATUSES.has(status)) {
            sendJson(res, 400, { error: 'Invalid driver status' });
            return;
          }

          db.prepare(
            `UPDATE drivers
             SET name = ?, license_number = ?, phone = ?, status = ?, notes = ?, updated_at = ?
             WHERE id = ?`
          ).run(name, licenseNumber, phone, status, notes, new Date().toISOString(), driverId);

          const driver = listAllDrivers(db).find((d) => d.id === driverId);
          sseHub.broadcast('driver_updated', { driver });
          sendJson(res, 200, { driver });
          return;
        }

        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM drivers WHERE id = ?').run(driverId);
          sseHub.broadcast('driver_updated', { deletedId: driverId });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Vehicles CRUD
      if (req.method === 'GET' && pathname === '/api/vehicles') {
        sendJson(res, 200, { vehicles: listAllVehicles(db) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vehicles') {
        const body = await readJsonBody(req);
        const plateNumber = String(body.plateNumber || '').trim().toUpperCase();
        const model = String(body.model || '').trim();
        const deviceId = String(body.deviceId || '').trim();
        const driverId = body.driverId ? Number(body.driverId) : null;
        const alcoholThreshold = Math.max(
          400,
          Math.min(4095, Math.round(Number(body.alcoholThreshold ?? 1800)))
        );
        const deviceApiKey =
          String(body.deviceApiKey || '').trim() ||
          `dev-key-${crypto.randomBytes(6).toString('hex')}`;

        if (!plateNumber || !model || !deviceId) {
          sendJson(res, 400, { error: 'plateNumber, model, and deviceId are required' });
          return;
        }
        if (driverId !== null) {
          const drv = db.prepare('SELECT id FROM drivers WHERE id = ?').get(driverId);
          if (!drv) {
            sendJson(res, 400, { error: 'Assigned driverId does not exist' });
            return;
          }
        }

        const result = db
          .prepare(
            `INSERT INTO vehicles (
              plate_number, model, device_id, device_api_key, driver_id, alcohol_threshold
            ) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(plateNumber, model, deviceId, deviceApiKey, driverId, alcoholThreshold);

        const vehicle = fetchVehicleById(db, Number(result.lastInsertRowid));
        sseHub.broadcast('vehicle_updated', { vehicle });
        sendJson(res, 201, { vehicle });
        return;
      }

      const vehicleIdMatch = pathname.match(/^\/api\/vehicles\/(\d+)$/);
      if (vehicleIdMatch) {
        const vehicleId = Number(vehicleIdMatch[1]);
        const existing = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
        if (!existing) {
          sendJson(res, 404, { error: 'Vehicle not found' });
          return;
        }

        if (req.method === 'GET') {
          const vehicle = fetchVehicleById(db, vehicleId);
          sendJson(res, 200, { vehicle });
          return;
        }

        if (req.method === 'PUT' || req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const plateNumber =
            body.plateNumber !== undefined
              ? String(body.plateNumber).trim().toUpperCase()
              : existing.plate_number;
          const model = body.model !== undefined ? String(body.model).trim() : existing.model;
          const driverId =
            body.driverId !== undefined
              ? body.driverId === null || body.driverId === ''
                ? null
                : Number(body.driverId)
              : existing.driver_id;
          const alcoholThreshold =
            body.alcoholThreshold !== undefined
              ? Math.max(400, Math.min(4095, Math.round(Number(body.alcoholThreshold))))
              : existing.alcohol_threshold;
          const remoteLock =
            body.remoteLock !== undefined ? (body.remoteLock ? 1 : 0) : existing.remote_lock;

          if (driverId !== null) {
            const drv = db.prepare('SELECT id FROM drivers WHERE id = ?').get(driverId);
            if (!drv) {
              sendJson(res, 400, { error: 'Assigned driverId does not exist' });
              return;
            }
          }

          const nowIso = new Date().toISOString();
          let nextIgnitionState = existing.ignition_state;
          let nextLedState = existing.led_state;
          if (body.remoteLock !== undefined) {
            if (remoteLock === 1) {
              nextIgnitionState = 'LOCKED_REMOTE';
              nextLedState = 'RED';
            } else if (existing.ignition_state === 'LOCKED_REMOTE') {
              nextIgnitionState =
                existing.current_raw_adc >= alcoholThreshold ? 'STOPPED_ALCOHOL' : 'RUNNING';
              nextLedState = nextIgnitionState === 'RUNNING' ? 'GREEN' : 'RED';
            }
          }

          db.prepare(
            `UPDATE vehicles
             SET plate_number = ?, model = ?, driver_id = ?, alcohol_threshold = ?,
                 remote_lock = ?, ignition_state = ?, led_state = ?, updated_at = ?
             WHERE id = ?`
          ).run(
            plateNumber,
            model,
            driverId,
            alcoholThreshold,
            remoteLock,
            nextIgnitionState,
            nextLedState,
            nowIso,
            vehicleId
          );

          if (body.remoteLock !== undefined && remoteLock !== existing.remote_lock) {
            const drvRow = driverId
              ? db.prepare('SELECT name FROM drivers WHERE id = ?').get(driverId)
              : null;
            db.prepare(
              `INSERT INTO telemetry_logs (
                vehicle_id, device_id, driver_id, driver_name, raw_adc, bac_estimate,
                alcohol_detected, ignition_allowed, motor_running, buzzer_active,
                led_state, lcd_line1, lcd_line2, event_type, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              vehicleId,
              existing.device_id,
              driverId,
              drvRow ? drvRow.name : 'Unassigned',
              existing.current_raw_adc,
              existing.current_bac,
              existing.current_raw_adc >= alcoholThreshold ? 1 : 0,
              remoteLock ? 0 : 1,
              remoteLock ? 0 : 1,
              0,
              nextLedState,
              remoteLock ? 'VEHICLE LOCKED' : 'REMOTE UNLOCKED',
              remoteLock ? 'BY FLEET MANAGER' : 'CHECK DRIVER',
              remoteLock ? 'REMOTE_LOCK' : 'REMOTE_UNLOCK',
              nowIso
            );
          }

          const vehicle = fetchVehicleById(db, vehicleId);
          sseHub.broadcast('vehicle_updated', { vehicle });
          sendJson(res, 200, { vehicle });
          return;
        }

        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicleId);
          sseHub.broadcast('vehicle_updated', { deletedId: vehicleId });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // Alerts endpoints
      if (req.method === 'GET' && pathname === '/api/alerts') {
        const rows = db
          .prepare(
            `SELECT a.*, v.plate_number, d.name AS driver_name
             FROM alerts a
             JOIN vehicles v ON v.id = a.vehicle_id
             LEFT JOIN drivers d ON d.id = a.driver_id
             ORDER BY a.id DESC
             LIMIT 100`
          )
          .all();
        sendJson(res, 200, { alerts: rows });
        return;
      }

      const alertAckMatch = pathname.match(/^\/api\/alerts\/(\d+)\/acknowledge$/);
      if (req.method === 'POST' && alertAckMatch) {
        const alertId = Number(alertAckMatch[1]);
        const existing = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
        if (!existing) {
          sendJson(res, 404, { error: 'Alert not found' });
          return;
        }
        const nowIso = new Date().toISOString();
        db.prepare(
          'UPDATE alerts SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = ? WHERE id = ?'
        ).run(user.name, nowIso, alertId);
        const updated = db
          .prepare(
            `SELECT a.*, v.plate_number, d.name AS driver_name
             FROM alerts a
             JOIN vehicles v ON v.id = a.vehicle_id
             LEFT JOIN drivers d ON d.id = a.driver_id
             WHERE a.id = ?`
          )
          .get(alertId);
        sseHub.broadcast('alert_acknowledged', { alert: updated });
        sendJson(res, 200, { alert: updated });
        return;
      }

      const alertIdMatch = pathname.match(/^\/api\/alerts\/(\d+)$/);
      if (alertIdMatch) {
        const alertId = Number(alertIdMatch[1]);
        const existing = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
        if (!existing) {
          sendJson(res, 404, { error: 'Alert not found' });
          return;
        }

        if (req.method === 'PUT' || req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const acknowledged =
            body.acknowledged !== undefined ? (body.acknowledged ? 1 : 0) : existing.acknowledged;
          const severity =
            body.severity !== undefined ? String(body.severity).trim().toUpperCase() : existing.severity;
          const message = body.message !== undefined ? String(body.message).trim() : existing.message;
          if (!['CRITICAL', 'WARNING'].includes(severity)) {
            sendJson(res, 400, { error: 'Invalid severity (expected CRITICAL or WARNING)' });
            return;
          }
          const ackBy = acknowledged ? existing.acknowledged_by || user.name : null;
          const ackAt = acknowledged ? existing.acknowledged_at || new Date().toISOString() : null;
          db.prepare(
            `UPDATE alerts
             SET severity = ?, message = ?, acknowledged = ?, acknowledged_by = ?, acknowledged_at = ?
             WHERE id = ?`
          ).run(severity, message, acknowledged, ackBy, ackAt, alertId);

          const updated = db
            .prepare(
              `SELECT a.*, v.plate_number, d.name AS driver_name
               FROM alerts a
               JOIN vehicles v ON v.id = a.vehicle_id
               LEFT JOIN drivers d ON d.id = a.driver_id
               WHERE a.id = ?`
            )
            .get(alertId);
          sseHub.broadcast('alert_acknowledged', { alert: updated });
          sendJson(res, 200, { alert: updated });
          return;
        }

        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM alerts WHERE id = ?').run(alertId);
          sseHub.broadcast('alert_acknowledged', { deletedId: alertId });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const logIdMatch = pathname.match(/^\/api\/logs\/(\d+)$/);
      if (req.method === 'DELETE' && logIdMatch) {
        const logId = Number(logIdMatch[1]);
        const existing = db.prepare('SELECT id FROM telemetry_logs WHERE id = ?').get(logId);
        if (!existing) {
          sendJson(res, 404, { error: 'Telemetry log not found' });
          return;
        }
        db.prepare('DELETE FROM telemetry_logs WHERE id = ?').run(logId);
        sendJson(res, 200, { ok: true });
        return;
      }

      // Telemetry logs endpoint
      if (req.method === 'GET' && pathname === '/api/logs') {
        const limit = Math.max(1, Math.min(250, Number(url.searchParams.get('limit') || 80)));
        const vehicleId = url.searchParams.get('vehicleId');
        const alertsOnly = url.searchParams.get('alertsOnly') === 'true';

        const where = [];
        const params = [];
        if (vehicleId) {
          where.push('t.vehicle_id = ?');
          params.push(Number(vehicleId));
        }
        if (alertsOnly) {
          where.push('t.alcohol_detected = 1');
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const logs = db
          .prepare(
            `SELECT t.*, v.plate_number
             FROM telemetry_logs t
             JOIN vehicles v ON v.id = t.vehicle_id
             ${whereSql}
             ORDER BY t.id DESC
             LIMIT ?`
          )
          .all(...params, limit);

        sendJson(res, 200, { logs });
        return;
      }

      sendJson(res, 404, { error: 'API route not found' });
    } catch (err) {
      if (err && typeof err === 'object' && 'statusCode' in err) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err && String(err.message || '').includes('UNIQUE constraint failed')) {
        sendJson(res, 409, { error: 'Duplicate record (license number, plate, or device ID already exists)' });
        return;
      }
      console.error('Unhandled server error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }

  return { handler, db, sseHub };
}
