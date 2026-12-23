import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { initDatabase } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { verifyPassword } from '../src/auth.js';
import { createApp } from '../src/app.js';

let db;
let app;
let authToken;

before(() => {
  db = initDatabase(':memory:');
  seedDatabase(db, {
    email: 'admin@example.test',
    password: 'A-long-test-password-123!'
  });
  app = createApp(db);
});

after(() => {
  app.sseHub.closeAll();
  db.close();
});

async function reqJson(urlPath, options = {}) {
  const method = options.method || 'GET';
  const payload = options.body ? Buffer.from(options.body, 'utf8') : null;

  const req = new Readable({
    read() {
      if (payload) this.push(payload);
      this.push(null);
    }
  });
  req.method = method;
  req.url = urlPath;
  req.headers = {
    host: 'localhost:3000',
    'content-type': 'application/json',
    ...(Object.fromEntries(
      Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    ))
  };

  let statusCode = 200;
  let responseHeaders = {};
  const chunks = [];

  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    }
  });
  res.writeHead = (code, headers = {}) => {
    statusCode = code;
    responseHeaders = { ...responseHeaders, ...headers };
  };
  res.setHeader = (k, v) => {
    responseHeaders[k.toLowerCase()] = v;
  };

  await new Promise((resolve, reject) => {
    res.on('finish', resolve);
    res.on('error', reject);
    Promise.resolve(app.handler(req, res)).catch(reject);
  });

  const text = Buffer.concat(chunks).toString('utf8');
  const body = text ? JSON.parse(text) : {};
  return { status: statusCode, headers: responseHeaders, body };
}

describe('Sober Ignition Fleet API', () => {
  it('requires authentication for fleet manager routes and allows login', async () => {
    const unauth = await reqJson('/api/dashboard');
    assert.equal(unauth.status, 401);

    const login = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'admin@example.test',
        password: 'A-long-test-password-123!'
      })
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);
    authToken = login.body.token;

    const dash = await reqJson('/api/dashboard', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(dash.status, 200);
    assert.equal(dash.body.vehicles.length, 3);
    assert.equal(dash.body.drivers.length, 4);
  });

  it('creates, updates, and assigns a driver to a new ESP32 vehicle', async () => {
    const createDriver = await reqJson('/api/drivers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({
        name: 'Peter Njoroge',
        licenseNumber: 'DL-KE-99901',
        phone: '+254 711 000111',
        status: 'active',
        notes: 'Night express route'
      })
    });
    assert.equal(createDriver.status, 201);
    const driverId = createDriver.body.driver.id;

    const createVehicle = await reqJson('/api/vehicles', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({
        plateNumber: 'KDD 777Z',
        model: 'Scania Coach',
        deviceId: 'ESP32-TEST-99',
        deviceApiKey: 'test-key-99',
        driverId,
        alcoholThreshold: 1800
      })
    });
    assert.equal(createVehicle.status, 201);
    assert.equal(createVehicle.body.vehicle.driverName, 'Peter Njoroge');
  });

  it('rejects invalid ESP32 device keys and serves config to valid ESP32', async () => {
    const badCfg = await reqJson('/api/devices/ESP32-TEST-99/config', {
      headers: { 'x-device-key': 'wrong-key' }
    });
    assert.equal(badCfg.status, 401);

    const okCfg = await reqJson('/api/devices/ESP32-TEST-99/config', {
      headers: { 'x-device-key': 'test-key-99' }
    });
    assert.equal(okCfg.status, 200);
    assert.equal(okCfg.body.driverName, 'Peter Njoroge');
    assert.equal(okCfg.body.alcoholThreshold, 1800);
    assert.equal(okCfg.body.remoteLock, false);
  });

  it('allows ignition on sober reading and stops ignition + creates alert on alcohol detection', async () => {
    const sober = await reqJson('/api/telemetry', {
      method: 'POST',
      headers: { 'x-device-key': 'test-key-99' },
      body: JSON.stringify({
        deviceId: 'ESP32-TEST-99',
        rawAdc: 490,
        motorRunning: true,
        wifiRssi: -50
      })
    });
    assert.equal(sober.status, 200);
    assert.equal(sober.body.ignitionAllowed, true);
    assert.equal(sober.body.ignitionState, 'RUNNING');
    assert.equal(sober.body.vehicle.ledState, 'GREEN');
    assert.equal(sober.body.vehicle.buzzerActive, false);
    assert.equal(sober.body.alertCreated, false);

    const drunk = await reqJson('/api/telemetry', {
      method: 'POST',
      headers: { 'x-device-key': 'test-key-99' },
      body: JSON.stringify({
        deviceId: 'ESP32-TEST-99',
        rawAdc: 2550,
        motorRunning: false,
        wifiRssi: -52,
        eventType: 'ALCOHOL_ALERT'
      })
    });
    assert.equal(drunk.status, 200);
    assert.equal(drunk.body.ignitionAllowed, false);
    assert.equal(drunk.body.ignitionState, 'STOPPED_ALCOHOL');
    assert.equal(drunk.body.vehicle.ledState, 'RED');
    assert.equal(drunk.body.vehicle.buzzerActive, true);
    assert.equal(drunk.body.alertCreated, true);

    const driversRes = await reqJson('/api/drivers', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const peter = driversRes.body.drivers.find((d) => d.licenseNumber === 'DL-KE-99901');
    assert.equal(peter.status, 'blocked_alcohol');
  });

  it('enforces fleet manager remote lock even when MQ-3 reading is sober', async () => {
    const vehiclesRes = await reqJson('/api/vehicles', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const testVehicle = vehiclesRes.body.vehicles.find((v) => v.deviceId === 'ESP32-TEST-99');

    const locked = await reqJson(`/api/vehicles/${testVehicle.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ remoteLock: true })
    });
    assert.equal(locked.status, 200);
    assert.equal(locked.body.vehicle.ignitionState, 'LOCKED_REMOTE');

    const tel = await reqJson('/api/telemetry', {
      method: 'POST',
      headers: { 'x-device-key': 'test-key-99' },
      body: JSON.stringify({
        deviceId: 'ESP32-TEST-99',
        rawAdc: 420
      })
    });
    assert.equal(tel.status, 200);
    assert.equal(tel.body.ignitionAllowed, false);
    assert.equal(tel.body.ignitionState, 'LOCKED_REMOTE');
    assert.equal(tel.body.vehicle.ledState, 'RED');
  });

  it('acknowledges alcohol alerts and serves frontend HTML', async () => {
    const alertsRes = await reqJson('/api/alerts', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const unack = alertsRes.body.alerts.find((a) => !a.acknowledged);
    assert.ok(unack);

    const ack = await reqJson(`/api/alerts/${unack.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.alert.acknowledged, 1);

    // Also test static HTML serving
    const htmlReq = new Readable({ read() { this.push(null); } });
    htmlReq.method = 'GET';
    htmlReq.url = '/';
    htmlReq.headers = { host: 'localhost:3000' };
    const chunks = [];
    let statusCode = 0;
    const htmlRes = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); }
    });
    htmlRes.writeHead = (code) => { statusCode = code; };
    await new Promise((resolve, reject) => {
      htmlRes.on('finish', resolve);
      htmlRes.on('error', reject);
      Promise.resolve(app.handler(htmlReq, htmlRes)).catch(reject);
    });
    assert.equal(statusCode, 200);
    const html = Buffer.concat(chunks).toString('utf8');
    assert.ok(html.includes('SafeDrive Fleet'));
    assert.ok(html.includes('securitySettingsBtn'));
    assert.match(html, /id="loginEmail" autocomplete="username" required/);
    assert.match(html, /id="loginPassword" autocomplete="current-password" required/);
  });

  it('supports GET/PATCH/DELETE across drivers, vehicles, alerts, and logs', async () => {
    // 1. Insert & update driver via PATCH
    const createdDrv = await reqJson('/api/drivers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({
        name: 'Grace Wanjiku',
        licenseNumber: 'DL-KE-11223',
        phone: '+254 701 998877'
      })
    });
    assert.equal(createdDrv.status, 201);
    const drvId = createdDrv.body.driver.id;

    const getDrv = await reqJson(`/api/drivers/${drvId}`, {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(getDrv.status, 200);
    assert.equal(getDrv.body.driver.name, 'Grace Wanjiku');

    const patchDrv = await reqJson(`/api/drivers/${drvId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ status: 'on_duty', notes: 'Updated via PATCH' })
    });
    assert.equal(patchDrv.status, 200);
    assert.equal(patchDrv.body.driver.status, 'on_duty');

    // 2. Insert, fetch, patch, and delete vehicle
    const createdVeh = await reqJson('/api/vehicles', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({
        plateNumber: 'KDE 901A',
        model: 'Volvo FH16',
        deviceId: 'ESP32-DEL-01',
        driverId: drvId
      })
    });
    assert.equal(createdVeh.status, 201);
    const vehId = createdVeh.body.vehicle.id;

    const getVeh = await reqJson(`/api/vehicles/${vehId}`, {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(getVeh.status, 200);

    const patchVeh = await reqJson(`/api/vehicles/${vehId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ alcoholThreshold: 2100 })
    });
    assert.equal(patchVeh.status, 200);
    assert.equal(patchVeh.body.vehicle.alcoholThreshold, 2100);

    // 3. Update & delete an alert, delete a log
    const alertsRes = await reqJson('/api/alerts', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const alertId = alertsRes.body.alerts[0].id;
    const updAlert = await reqJson(`/api/alerts/${alertId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ severity: 'WARNING', acknowledged: false })
    });
    assert.equal(updAlert.status, 200);
    assert.equal(updAlert.body.alert.severity, 'WARNING');

    const delAlert = await reqJson(`/api/alerts/${alertId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(delAlert.status, 200);

    const logsRes = await reqJson('/api/logs', {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const logId = logsRes.body.logs[0].id;
    const delLog = await reqJson(`/api/logs/${logId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(delLog.status, 200);

    // 4. Delete test vehicle and driver
    const delVeh = await reqJson(`/api/vehicles/${vehId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(delVeh.status, 200);

    const delDrv = await reqJson(`/api/drivers/${drvId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` }
    });
    assert.equal(delDrv.status, 200);
  });

  it('changes administrator credentials and invalidates previous sessions', async () => {
    const oldToken = authToken;
    const weakPassword = await reqJson('/api/auth/change-credentials', {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({
        email: 'admin@example.test',
        currentPassword: 'A-long-test-password-123!',
        newPassword: 'short'
      })
    });
    assert.equal(weakPassword.status, 400);

    const wrongCurrentPassword = await reqJson('/api/auth/change-credentials', {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({
        email: 'admin@example.test',
        currentPassword: 'incorrect-password',
        newPassword: 'A-long-unique-password-123!'
      })
    });
    assert.equal(wrongCurrentPassword.status, 403);

    const changed = await reqJson('/api/auth/change-credentials', {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({
        email: 'owner@example.com',
        currentPassword: 'A-long-test-password-123!',
        newPassword: 'A-long-unique-password-123!'
      })
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.user.email, 'owner@example.com');
    authToken = changed.body.token;

    const oldSession = await reqJson('/api/dashboard', {
      headers: { Authorization: `Bearer ${oldToken}` }
    });
    assert.equal(oldSession.status, 401);

    const newLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'owner@example.com',
        password: 'A-long-unique-password-123!'
      })
    });
    assert.equal(newLogin.status, 200);
    assert.ok(newLogin.body.token);
  });

  it('migrates the old seeded administrator to configured credentials', () => {
    const migrationDb = initDatabase(':memory:');
    seedDatabase(migrationDb, {
      email: 'admin@transfleet.com',
      password: 'Legacy-test-password-123!'
    });
    migrationDb.prepare(
      "DELETE FROM app_settings WHERE key = 'admin_credentials_initialized'"
    ).run();

    seedDatabase(migrationDb, {
      email: 'owner@example.test',
      password: 'New-private-password-123!'
    });
    seedDatabase(migrationDb, {
      email: 'owner@example.test',
      password: 'Changed-password-after-setup-123!'
    });

    const oldAdmin = migrationDb
      .prepare('SELECT id FROM users WHERE lower(email) = ?')
      .get('admin@transfleet.com');
    const migratedAdmin = migrationDb
      .prepare('SELECT email, password_hash FROM users WHERE lower(email) = ?')
      .get('owner@example.test');
    assert.equal(oldAdmin, undefined);
    assert.ok(migratedAdmin);
    assert.equal(
      verifyPassword('New-private-password-123!', migratedAdmin.password_hash),
      true
    );
    assert.equal(
      verifyPassword('Changed-password-after-setup-123!', migratedAdmin.password_hash),
      false
    );
    migrationDb.close();
  });
});
