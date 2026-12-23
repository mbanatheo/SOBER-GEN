import { hashPassword } from './auth.js';

const DEFAULT_ADMIN_EMAIL = 'admin@transfleet.com';

/**
 * Populate initial transport company data if the database is empty.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ email?: string, password?: string }} [adminCredentials]
 */
export function seedDatabase(db, adminCredentials = {}) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM users').get();
  const adminEmail = String(adminCredentials.email || '').trim().toLowerCase();
  const adminPassword = String(adminCredentials.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
    throw new Error('A valid admin email is required to initialize the database');
  }
  if (adminPassword.length < 12 || adminPassword.length > 128) {
    throw new Error('Admin password must be between 12 and 128 characters');
  }

  if (count > 0) {
    const initialized = db
      .prepare("SELECT value FROM app_settings WHERE key = 'admin_credentials_initialized'")
      .get();
    if (!initialized) {
      const defaultAdmin = db
        .prepare('SELECT id FROM users WHERE lower(email) = ?')
        .get(DEFAULT_ADMIN_EMAIL);
      if (defaultAdmin) {
        const emailInUse = db
          .prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?')
          .get(adminEmail, defaultAdmin.id);
        if (emailInUse) {
          throw new Error('Configured ADMIN_EMAIL is already assigned to another user');
        }
        db.prepare('UPDATE users SET email = ?, password_hash = ? WHERE id = ?').run(
          adminEmail,
          hashPassword(adminPassword),
          defaultAdmin.id
        );
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(defaultAdmin.id);
      }
      db.prepare(
        "INSERT INTO app_settings (key, value) VALUES ('admin_credentials_initialized', '1')"
      ).run();
    }
    return;
  }

  const insertUser = db.prepare(
    'INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, ?, ?)'
  );
  insertUser.run(
    adminEmail,
    'Transport Fleet Manager',
    'fleet_manager',
    hashPassword(adminPassword)
  );
  db.prepare(
    "INSERT INTO app_settings (key, value) VALUES ('admin_credentials_initialized', '1')"
  ).run();

  const insertDriver = db.prepare(
    'INSERT INTO drivers (name, license_number, phone, status, notes) VALUES (?, ?, ?, ?, ?)'
  );
  const d1 = insertDriver.run(
    'John Mugisha',
    'DL-UG-40912',
    '+256 772 410982',
    'on_duty',
    'Intercity Express Coach Route A'
  ).lastInsertRowid;
  const d2 = insertDriver.run(
    'Sarah Kamau',
    'DL-KE-88210',
    '+254 712 339801',
    'active',
    'Certified Hazmat & Heavy Cargo'
  ).lastInsertRowid;
  const d3 = insertDriver.run(
    'David Ochieng',
    'DL-KE-55301',
    '+254 722 901234',
    'blocked_alcohol',
    'Locked out after failed pre-trip MQ-3 test'
  ).lastInsertRowid;
  const d4 = insertDriver.run(
    'Amina Hassan',
    'DL-TZ-77145',
    '+255 754 881203',
    'on_duty',
    'Airport Shuttle Fleet'
  ).lastInsertRowid;

  const nowIso = new Date().toISOString();
  const insertVehicle = db.prepare(`
    INSERT INTO vehicles (
      plate_number, model, device_id, device_api_key, driver_id,
      alcohol_threshold, remote_lock, last_seen_at, wifi_rssi,
      current_raw_adc, current_bac, ignition_state, led_state,
      buzzer_active, lcd_line1, lcd_line2
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const v1 = insertVehicle.run(
    'KDA 412B',
    'Isuzu NQR Passenger Bus',
    'ESP32-BUS-01',
    'dev-key-bus-01',
    d1,
    1800,
    0,
    nowIso,
    -54,
    475,
    0.002,
    'RUNNING',
    'GREEN',
    0,
    'SOBER:John Mugis',
    'GO! ADC:475     '
  ).lastInsertRowid;

  const v2 = insertVehicle.run(
    'KDB 889M',
    'Mercedes Actros Cargo',
    'ESP32-TRK-02',
    'dev-key-trk-02',
    d3,
    1800,
    0,
    nowIso,
    -61,
    2460,
    0.138,
    'STOPPED_ALCOHOL',
    'RED',
    1,
    'ALCOHOL DETECTED',
    'STOP! ADC:2460  '
  ).lastInsertRowid;

  const v3 = insertVehicle.run(
    'KDC 104X',
    'Toyota Hiace Shuttle',
    'ESP32-VAN-03',
    'dev-key-van-03',
    d4,
    1800,
    0,
    nowIso,
    -49,
    420,
    0.0,
    'RUNNING',
    'GREEN',
    0,
    'SOBER:Amina Hass',
    'GO! ADC:420     '
  ).lastInsertRowid;

  // Also ensure unused driver d2 is clean
  void d2;

  const insertLog = db.prepare(`
    INSERT INTO telemetry_logs (
      vehicle_id, device_id, driver_id, driver_name, raw_adc, bac_estimate,
      alcohol_detected, ignition_allowed, motor_running, buzzer_active,
      led_state, lcd_line1, lcd_line2, event_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertLog.run(
    v1,
    'ESP32-BUS-01',
    d1,
    'John Mugisha',
    475,
    0.002,
    0,
    1,
    1,
    0,
    'GREEN',
    'SOBER:John Mugis',
    'GO! ADC:475',
    'IGNITION_STARTED'
  );
  insertLog.run(
    v2,
    'ESP32-TRK-02',
    d3,
    'David Ochieng',
    2460,
    0.138,
    1,
    0,
    0,
    1,
    'RED',
    'ALCOHOL DETECTED',
    'STOP! ADC:2460',
    'ALCOHOL_ALERT'
  );
  insertLog.run(
    v3,
    'ESP32-VAN-03',
    d4,
    'Amina Hassan',
    420,
    0.0,
    0,
    1,
    1,
    0,
    'GREEN',
    'SOBER:Amina Hass',
    'GO! ADC:420',
    'IGNITION_STARTED'
  );

  db.prepare(`
    INSERT INTO alerts (
      vehicle_id, driver_id, device_id, severity, message, raw_adc, bac_estimate
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    v2,
    d3,
    'ESP32-TRK-02',
    'CRITICAL',
    'Alcohol detected on KDB 889M (Driver: David Ochieng). Ignition stopped & buzzer active.',
    2460,
    0.138
  );
}
