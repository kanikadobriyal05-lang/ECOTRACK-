// database/db.js — SQLite via sql.js (pure JS — no C++ build tools needed)
const initSqlJs = require('sql.js');
const path      = require('path');
const fs        = require('fs');

const DB_PATH = path.join(__dirname, 'ecotrack.sqlite');

let db   = null;
let SQL  = null;

// Save DB to disk (call after every write operation)
function persist() {
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

// Load or create the database
async function initDb() {
  if (db) return db;

  SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  initSchema();
  persist();
  return db;
}

function getDb() {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

function initSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS buildings (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      type        TEXT NOT NULL,
      capacity_kw REAL NOT NULL,
      floor_area  INTEGER,
      created_at  DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS energy_readings (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      building_id    TEXT NOT NULL,
      timestamp      DATETIME NOT NULL DEFAULT (datetime('now')),
      consumption_kw REAL NOT NULL,
      voltage        REAL,
      current_amps   REAL,
      power_factor   REAL,
      temperature_c  REAL,
      occupancy_pct  REAL
    );

    CREATE TABLE IF NOT EXISTS solar_readings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp       DATETIME NOT NULL DEFAULT (datetime('now')),
      solar_output_kw REAL NOT NULL,
      battery_soc_pct REAL NOT NULL,
      grid_import_kw  REAL NOT NULL,
      grid_export_kw  REAL DEFAULT 0,
      irradiance      REAL
    );

    CREATE TABLE IF NOT EXISTS demand_forecasts (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at       DATETIME DEFAULT (datetime('now')),
      forecast_hour    DATETIME NOT NULL,
      predicted_kw     REAL NOT NULL,
      confidence_pct   REAL,
      weather_temp     REAL,
      weather_humidity REAL
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      building_id TEXT,
      agent       TEXT NOT NULL,
      severity    TEXT NOT NULL,
      message     TEXT NOT NULL,
      status      TEXT DEFAULT 'active',
      created_at  DATETIME DEFAULT (datetime('now')),
      resolved_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS agent_actions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      agent       TEXT NOT NULL,
      action_type TEXT NOT NULL,
      description TEXT NOT NULL,
      payload     TEXT,
      timestamp   DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS system_controls (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      icon        TEXT,
      state       TEXT DEFAULT 'auto',
      value_label TEXT,
      sub_label   TEXT,
      kw_usage    REAL DEFAULT 0,
      updated_at  DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role          TEXT DEFAULT 'viewer',
      full_name     TEXT,
      last_login    DATETIME,
      created_at    DATETIME DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS daily_stats (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      date           DATE NOT NULL UNIQUE,
      total_kwh      REAL DEFAULT 0,
      solar_kwh      REAL DEFAULT 0,
      grid_kwh       REAL DEFAULT 0,
      peak_kw        REAL DEFAULT 0,
      savings_kwh    REAL DEFAULT 0,
      savings_inr    REAL DEFAULT 0,
      co2_avoided_kg REAL DEFAULT 0,
      avg_efficiency REAL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_readings_building_time ON energy_readings(building_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_readings_time          ON energy_readings(timestamp);
    CREATE INDEX IF NOT EXISTS idx_solar_time             ON solar_readings(timestamp);
    CREATE INDEX IF NOT EXISTS idx_alerts_status          ON alerts(status, created_at);
  `);
}

// ─── QUERY HELPERS (mimic better-sqlite3 API so server.js changes are minimal) ─

// Run a write statement (INSERT / UPDATE / DELETE / CREATE)
// Returns { lastInsertRowid, changes }
function run(sql, params = []) {
  db.run(sql, params);
  const info = db.exec('SELECT last_insert_rowid() as id, changes() as ch');
  const row  = info[0]?.values[0] || [0, 0];
  persist();
  return { lastInsertRowid: row[0], changes: row[1] };
}

// Return all rows as array of objects
function all(sql, params = []) {
  const result = db.exec(sql, params);
  if (!result.length) return [];
  const { columns, values } = result[0];
  return values.map(row => {
    const obj = {};
    columns.forEach((col, i) => { obj[col] = row[i]; });
    return obj;
  });
}

// Return first row as object or undefined
function get(sql, params = []) {
  return all(sql, params)[0];
}

// Run multiple statements (for schema creation)
function exec(sql) {
  db.run(sql);
  persist();
}

module.exports = { initDb, getDb, run, all, get, exec, persist };
