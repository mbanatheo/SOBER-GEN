import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase } from './db.js';
import { seedDatabase } from './seed.js';
import { createApp } from './app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '../data/fleet.db');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL?.trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD in the environment');
}
if (ADMIN_PASSWORD.length < 12 || ADMIN_PASSWORD.length > 128) {
  throw new Error('ADMIN_PASSWORD must be between 12 and 128 characters');
}

const db = initDatabase(DB_PATH);
seedDatabase(db, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
const { handler, sseHub } = createApp(db);

const server = http.createServer(handler);

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

server.listen(PORT, HOST, () => {
  console.log(`\n==================================================`);
  console.log(` Sober Ignition Fleet Server running`);
  console.log(` Local Dashboard : http://localhost:${PORT}`);
  for (const lanUrl of getLanUrls(PORT)) {
    console.log(` ESP32 Wi-Fi URL : ${lanUrl}`);
  }
  console.log(` SQLite Database : ${DB_PATH}`);
  console.log(`==================================================\n`);
});

function shutdown() {
  sseHub.closeAll();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
