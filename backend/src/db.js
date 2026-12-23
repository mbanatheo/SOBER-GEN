import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Open and initialize the SQLite database with the Fleet & Sober Ignition schema.
 * @param {string} dbPath - File path or ':memory:' for tests.
 * @returns {DatabaseSync}
 */
export function initDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fleet_manager',
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      license_number TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'on_duty', 'suspended', 'blocked_alcohol')),
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plate_number TEXT NOT NULL UNIQUE,
      model TEXT NOT NULL,
      device_id TEXT NOT NULL UNIQUE,
      device_api_key TEXT NOT NULL,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      alcohol_threshold INTEGER NOT NULL DEFAULT 1800,
      remote_lock INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      wifi_rssi INTEGER,
      current_raw_adc INTEGER NOT NULL DEFAULT 0,
      current_bac REAL NOT NULL DEFAULT 0,
      ignition_state TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (ignition_state IN ('RUNNING', 'STOPPED_ALCOHOL', 'LOCKED_REMOTE', 'OFFLINE')),
      led_state TEXT NOT NULL DEFAULT 'OFF' CHECK (led_state IN ('GREEN', 'RED', 'OFF')),
      buzzer_active INTEGER NOT NULL DEFAULT 0,
      lcd_line1 TEXT NOT NULL DEFAULT 'Sober Ignition',
      lcd_line2 TEXT NOT NULL DEFAULT 'Waiting WiFi...',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS telemetry_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      driver_name TEXT NOT NULL DEFAULT 'Unassigned',
      raw_adc INTEGER NOT NULL,
      bac_estimate REAL NOT NULL,
      alcohol_detected INTEGER NOT NULL DEFAULT 0,
      ignition_allowed INTEGER NOT NULL DEFAULT 0,
      motor_running INTEGER NOT NULL DEFAULT 0,
      buzzer_active INTEGER NOT NULL DEFAULT 0,
      led_state TEXT NOT NULL DEFAULT 'OFF',
      lcd_line1 TEXT NOT NULL DEFAULT '',
      lcd_line2 TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL DEFAULT 'TELEMETRY',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      device_id TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'CRITICAL' CHECK (severity IN ('CRITICAL', 'WARNING')),
      message TEXT NOT NULL,
      raw_adc INTEGER NOT NULL DEFAULT 0,
      bac_estimate REAL NOT NULL DEFAULT 0,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      acknowledged_by TEXT,
      acknowledged_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_vehicle_created ON telemetry_logs(vehicle_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_ack_created ON alerts(acknowledged, created_at DESC);
  `);

  return db;
}
