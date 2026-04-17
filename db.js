const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, 'data', 'chek.db');

// Ensure data directory exists
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(DB_PATH);

// WAL mode + foreign keys
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS nalog_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER UNIQUE NOT NULL,
    phone TEXT NOT NULL,
    inn TEXT,
    token TEXT,
    refresh_token TEXT,
    token_expire_in TEXT,
    device_id TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    client_type TEXT DEFAULT 'INDIVIDUAL',
    client_inn TEXT,
    client_name TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    description TEXT NOT NULL,
    amount REAL NOT NULL,
    client_type TEXT DEFAULT 'INDIVIDUAL',
    client_inn TEXT,
    client_name TEXT,
    receipt_uuid TEXT,
    receipt_link TEXT,
    receipt_png_path TEXT,
    status TEXT DEFAULT 'pending',
    cancel_comment TEXT,
    cancelled_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// Migration: add last_name to nalog_sessions if missing
try { db.exec("ALTER TABLE nalog_sessions ADD COLUMN last_name TEXT"); } catch {}

// Migration: add client columns to existing sales table if missing
try {
  db.exec('ALTER TABLE sales ADD COLUMN client_type TEXT DEFAULT \'INDIVIDUAL\'');
  db.exec('ALTER TABLE sales ADD COLUMN client_inn TEXT');
  db.exec('ALTER TABLE sales ADD COLUMN client_name TEXT');
} catch {}

// Seed root admin if not exists
const rootExists = db.prepare('SELECT id FROM users WHERE username = ?').get('root');
if (!rootExists) {
  const hash = bcrypt.hashSync(process.env.ROOT_PASSWORD || 'changeme', 10);
  db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, 1)').run('root', hash);
  console.log('Root user created');
}

module.exports = db;
