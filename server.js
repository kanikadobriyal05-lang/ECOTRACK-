// backend/server.js — ECOTRACK Express API (sql.js — no C++ build tools needed)
const express   = require('express');
const cors      = require('cors');
const path      = require('path');
const bcrypt    = require('bcryptjs');
const jwt       = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { initDb, run, all, get, persist } = require('../database/db');

const app        = express();
const PORT       = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'ecotrack-super-secret-key-change-in-production';
const JWT_EXPIRY = '8h';

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use('/api', rateLimit({ windowMs: 60000, max: 300, message: { error: 'Too many requests.' } }));
const authLimiter = rateLimit({ windowMs: 15 * 60000, max: 20, message: { error: 'Too many login attempts.' } });

app.use((req, _res, next) => {
  if (req.path.startsWith('/api')) console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers['authorization'];
  if (!header || !header.startsWith('Bearer '))
    return res.status(401).json({ success: false, error: 'No token provided' });
  try {
    req.user = jwt.verify(header.split(' ')[1], JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role))
      return res.status(403).json({ success: false, error: 'Insufficient permissions' });
    next();
  };
}

// ─── LIVE SIMULATION ──────────────────────────────────────────────────────────
function getLiveSnapshot() {
  const now  = new Date();
  const hour = now.getHours() + now.getMinutes() / 60;
  const t    = Date.now() / 1000;
  const solarBase = Math.max(0, Math.sin((hour - 6) / 12 * Math.PI) * 480);
  const solar     = +(solarBase * (0.9 + 0.1 * Math.sin(t * 0.3)) + (Math.random() - 0.5) * 15).toFixed(1);
  const battery   = +(60 + (solar / 480) * 25 + Math.sin(t * 0.05) * 8).toFixed(1);
  const bldProfile = {
    cls:[10,8,6,5,5,8,60,180,240,260,270,250,220,240,260,270,250,180,100,60,40,30,20,12],
    lab:[40,35,30,28,28,30,50,180,250,290,300,295,280,290,300,295,280,250,200,150,100,80,60,45],
    hos:[120,110,100,95,90,95,130,160,140,120,100,90,95,100,100,100,110,140,170,180,175,160,150,135],
    adm:[10,8,6,5,5,5,10,50,100,130,140,145,130,140,145,140,130,100,50,20,15,12,10,10],
    lib:[5,5,4,4,4,4,5,15,50,75,80,82,80,82,80,78,75,70,60,40,20,12,8,5],
    caf:[5,5,4,4,4,5,30,65,70,55,45,70,75,70,50,45,45,55,65,60,45,30,15,8],
  };
  const floorHour = Math.floor(hour);
  const buildings = {};
  let totalKw = 0;
  Object.entries(bldProfile).forEach(([id, profile]) => {
    const base  = profile[floorHour] || 10;
    const noise = (Math.random() - 0.5) * base * 0.15 + Math.sin(t * 0.2 + id.charCodeAt(0)) * base * 0.05;
    const spike = id === 'caf' ? base * 0.38 : 0;
    const kw    = +(Math.max(2, base + noise + spike)).toFixed(1);
    buildings[id] = { consumption_kw: kw, power_factor: +(0.88 + Math.random() * 0.09).toFixed(2), temperature_c: +(28 + Math.random() * 8).toFixed(1), occupancy_pct: floorHour >= 8 && floorHour <= 20 ? Math.round(40 + Math.random() * 55) : Math.round(5 + Math.random() * 20), status: id === 'caf' ? 'anomaly' : kw > bldProfile[id][floorHour] * 1.15 ? 'warn' : 'normal' };
    totalKw += kw;
  });
  const gridImport = +(Math.max(0, totalKw - Math.max(0, solar) - (battery > 70 ? 20 : 0))).toFixed(1);
  const efficiency = +(72 + (Math.max(0, solar) / (totalKw || 1)) * 20 + Math.sin(t * 0.1) * 3).toFixed(1);
  return { timestamp: now.toISOString(), total_kw: +totalKw.toFixed(1), solar_kw: Math.max(0, solar), battery_soc: Math.min(100, Math.max(10, battery)), grid_import_kw: gridImport, grid_export_kw: solar > totalKw ? +(solar - totalKw).toFixed(1) : 0, efficiency_pct: Math.min(98, efficiency), buildings };
}

let lastPersist = 0;
function maybePersistReading(snapshot) {
  const now = Date.now();
  if (now - lastPersist < 5 * 60 * 1000) return;
  lastPersist = now;
  try {
    const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
    Object.entries(snapshot.buildings).forEach(([id, b]) => {
      run(`INSERT INTO energy_readings (building_id, timestamp, consumption_kw, power_factor, temperature_c, occupancy_pct) VALUES (?,?,?,?,?,?)`,
        [id, ts, b.consumption_kw, b.power_factor, b.temperature_c, b.occupancy_pct]);
    });
    run(`INSERT INTO solar_readings (timestamp, solar_output_kw, battery_soc_pct, grid_import_kw, grid_export_kw) VALUES (?,?,?,?,?)`,
      [ts, snapshot.solar_kw, snapshot.battery_soc, snapshot.grid_import_kw, snapshot.grid_export_kw]);
    persist();
  } catch (e) { console.error('Persist error:', e.message); }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { username, email, password, full_name, role } = req.body;
  if (!username || !email || !password)
    return res.status(400).json({ success: false, error: 'username, email and password are required' });
  if (password.length < 6)
    return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
  try {
    const hash     = await bcrypt.hash(password, 12);
    const userRole = ['admin','operator','viewer'].includes(role) ? role : 'viewer';
    const result   = run(`INSERT INTO users (username, email, password_hash, full_name, role) VALUES (?,?,?,?,?)`,
      [username, email, hash, full_name || username, userRole]);
    const token = jwt.sign({ id: result.lastInsertRowid, username, role: userRole }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
    res.status(201).json({ success: true, token, user: { id: result.lastInsertRowid, username, email, role: userRole, full_name: full_name || username } });
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) return res.status(409).json({ success: false, error: 'Username or email already exists' });
    console.error(e);
    res.status(500).json({ success: false, error: 'Registration failed' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password)
    return res.status(400).json({ success: false, error: 'Username and password are required' });
  try {
    const user = get(`SELECT * FROM users WHERE username = ? OR email = ?`, [username, username]);
    if (!user) return res.status(401).json({ success: false, error: 'Invalid credentials' });
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match)  return res.status(401).json({ success: false, error: 'Invalid credentials' });
    run(`UPDATE users SET last_login = datetime('now') WHERE id = ?`, [user.id]);
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
    res.json({ success: true, token, user: { id: user.id, username: user.username, email: user.email, role: user.role, full_name: user.full_name } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, error: 'Login failed' }); }
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  run(`INSERT INTO agent_actions (agent, action_type, description, payload) VALUES (?,?,?,?)`,
    ['SYS','LOGOUT',`User '${req.user.username}' logged out`, JSON.stringify({ userId: req.user.id })]);
  res.json({ success: true, message: 'Logged out' });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = get(`SELECT id, username, email, role, full_name, last_login, created_at FROM users WHERE id = ?`, [req.user.id]);
  res.json({ success: true, user });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  PROTECTED ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/live', requireAuth, (_req, res) => {
  const snap = getLiveSnapshot();
  maybePersistReading(snap);
  res.json({ success: true, data: snap });
});

app.get('/api/buildings', requireAuth, (_req, res) => {
  res.json({ success: true, data: all(`SELECT * FROM buildings ORDER BY id`) });
});

app.get('/api/buildings/:id/history', requireAuth, (req, res) => {
  const { id } = req.params;
  const hours    = Math.min(parseInt(req.query.hours) || 24, 168);
  const interval = Math.max(parseInt(req.query.interval) || 15, 5);
  if (!get(`SELECT id FROM buildings WHERE id = ?`, [id]))
    return res.status(404).json({ success: false, error: 'Building not found' });
  const rows = all(`
    SELECT strftime('%Y-%m-%dT%H:', timestamp) ||
      printf('%02d', (CAST(strftime('%M', timestamp) AS INTEGER) / ${interval}) * ${interval}) || ':00' AS bucket,
      ROUND(AVG(consumption_kw),2) AS avg_kw, ROUND(MAX(consumption_kw),2) AS peak_kw,
      ROUND(MIN(consumption_kw),2) AS min_kw, ROUND(AVG(power_factor),3) AS avg_pf,
      ROUND(AVG(temperature_c),1) AS avg_temp, ROUND(AVG(occupancy_pct),0) AS avg_occupancy, COUNT(*) AS samples
    FROM energy_readings WHERE building_id = ? AND timestamp >= datetime('now', '-${hours} hours')
    GROUP BY bucket ORDER BY bucket ASC`, [id]);
  res.json({ success: true, building_id: id, hours, interval, data: rows });
});

app.get('/api/solar/history', requireAuth, (req, res) => {
  const hours    = Math.min(parseInt(req.query.hours) || 24, 168);
  const interval = Math.max(parseInt(req.query.interval) || 15, 5);
  const rows = all(`
    SELECT strftime('%Y-%m-%dT%H:', timestamp) ||
      printf('%02d', (CAST(strftime('%M', timestamp) AS INTEGER) / ${interval}) * ${interval}) || ':00' AS bucket,
      ROUND(AVG(solar_output_kw),2) AS avg_solar_kw, ROUND(MAX(solar_output_kw),2) AS peak_solar_kw,
      ROUND(AVG(battery_soc_pct),1) AS avg_battery_soc, ROUND(AVG(grid_import_kw),2) AS avg_grid_import,
      ROUND(AVG(grid_export_kw),2) AS avg_grid_export, COUNT(*) AS samples
    FROM solar_readings WHERE timestamp >= datetime('now', '-${hours} hours')
    GROUP BY bucket ORDER BY bucket ASC`);
  res.json({ success: true, hours, interval, data: rows });
});

app.get('/api/forecasts', requireAuth, (_req, res) => {
  const rows = all(`SELECT forecast_hour, predicted_kw, confidence_pct, weather_temp, weather_humidity FROM demand_forecasts WHERE created_at >= datetime('now','-1 hour') AND forecast_hour >= datetime('now') ORDER BY forecast_hour ASC LIMIT 12`);
  if (!rows.length) {
    const p = {cls:[10,8,6,5,5,8,60,180,240,260,270,250,220,240,260,270,250,180,100,60,40,30,20,12],lab:[40,35,30,28,28,30,50,180,250,290,300,295,280,290,300,295,280,250,200,150,100,80,60,45],hos:[120,110,100,95,90,95,130,160,140,120,100,90,95,100,100,100,110,140,170,180,175,160,150,135],adm:[10,8,6,5,5,5,10,50,100,130,140,145,130,140,145,140,130,100,50,20,15,12,10,10],lib:[5,5,4,4,4,4,5,15,50,75,80,82,80,82,80,78,75,70,60,40,20,12,8,5],caf:[5,5,4,4,4,5,30,65,70,55,45,70,75,70,50,45,45,55,65,60,45,30,15,8]};
    const now = new Date();
    return res.json({ success:true, source:'computed', data: Array.from({length:6},(_,i)=>{const ft=new Date(now.getTime()+(i+1)*3600000),fh=ft.getHours();return{forecast_hour:ft.toISOString(),predicted_kw:Math.round(Object.values(p).reduce((s,a)=>s+a[fh],0)*(0.95+Math.random()*0.1)),confidence_pct:+(85+Math.random()*12).toFixed(1),weather_temp:+(28+Math.random()*8).toFixed(1),weather_humidity:Math.round(55+Math.random()*25)};}) });
  }
  res.json({ success: true, source: 'database', data: rows });
});

app.get('/api/alerts', requireAuth, (req, res) => {
  const status = req.query.status || 'active';
  const limit  = Math.min(parseInt(req.query.limit) || 20, 100);
  const where  = status === 'all' ? '' : `WHERE a.status = '${status}'`;
  res.json({ success: true, data: all(`SELECT a.*, b.name AS building_name, b.type AS building_type FROM alerts a LEFT JOIN buildings b ON a.building_id = b.id ${where} ORDER BY a.created_at DESC LIMIT ${limit}`) });
});

app.post('/api/alerts/:id/resolve', requireAuth, requireRole('admin','operator'), (req, res) => {
  const r = run(`UPDATE alerts SET status='resolved', resolved_at=datetime('now') WHERE id=? AND status='active'`, [req.params.id]);
  if (!r.changes) return res.status(404).json({ success: false, error: 'Alert not found or already resolved' });
  res.json({ success: true, message: 'Alert resolved' });
});

app.get('/api/systems', requireAuth, (_req, res) => {
  res.json({ success: true, data: all(`SELECT * FROM system_controls ORDER BY id`) });
});

app.patch('/api/systems/:id', requireAuth, requireRole('admin','operator'), (req, res) => {
  const { id } = req.params;
  const { state, value_label, sub_label } = req.body;
  if (state && !['on','off','auto'].includes(state))
    return res.status(400).json({ success: false, error: 'state must be on|off|auto' });
  const updates = [], values = [];
  if (state)       { updates.push('state = ?');       values.push(state); }
  if (value_label) { updates.push('value_label = ?'); values.push(value_label); }
  if (sub_label)   { updates.push('sub_label = ?');   values.push(sub_label); }
  updates.push("updated_at = datetime('now')");
  if (updates.length === 1) return res.status(400).json({ success: false, error: 'Nothing to update' });
  values.push(id);
  const r = run(`UPDATE system_controls SET ${updates.join(', ')} WHERE id = ?`, values);
  if (!r.changes) return res.status(404).json({ success: false, error: 'System not found' });
  run(`INSERT INTO agent_actions (agent, action_type, description, payload) VALUES (?,?,?,?)`,
    ['LBA','SYSTEM_CONTROL',`User '${req.user.username}' set '${id}' → ${state}`, JSON.stringify({system_id:id,state,by:req.user.username})]);
  res.json({ success: true, message: `System ${id} → ${state}` });
});

app.get('/api/stats/daily', requireAuth, (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 7, 30);
  res.json({ success: true, data: all(`SELECT * FROM daily_stats ORDER BY date DESC LIMIT ${days}`).reverse() });
});

app.get('/api/agent-log', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 30, 100);
  res.json({ success: true, data: all(`SELECT * FROM agent_actions ORDER BY timestamp DESC LIMIT ${limit}`) });
});

app.get('/api/analytics/overview', requireAuth, (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 7, 30);

  const dailyStats     = all(`SELECT * FROM daily_stats ORDER BY date DESC LIMIT ${days}`).reverse();
  const hourlyProfile  = all(`SELECT CAST(strftime('%H', timestamp) AS INTEGER) AS hour, ROUND(AVG(consumption_kw),2) AS avg_kw, ROUND(MAX(consumption_kw),2) AS peak_kw FROM energy_readings WHERE timestamp >= datetime('now','-${days} days') GROUP BY hour ORDER BY hour ASC`);
  const buildingTotals = all(`SELECT b.name, b.id, b.type, ROUND(SUM(e.consumption_kw*5.0/60),0) AS total_kwh, ROUND(AVG(e.consumption_kw),2) AS avg_kw, ROUND(MAX(e.consumption_kw),2) AS peak_kw, ROUND(AVG(e.occupancy_pct),0) AS avg_occupancy FROM energy_readings e JOIN buildings b ON e.building_id=b.id WHERE e.timestamp >= datetime('now','-${days} days') GROUP BY e.building_id ORDER BY total_kwh DESC`);
  const solarSummary   = get(`SELECT ROUND(SUM(solar_output_kw*5.0/60),0) AS total_solar_kwh, ROUND(AVG(solar_output_kw),2) AS avg_solar_kw, ROUND(MAX(solar_output_kw),2) AS peak_solar_kw, ROUND(AVG(battery_soc_pct),1) AS avg_battery_soc, ROUND(SUM(grid_import_kw*5.0/60),0) AS total_grid_kwh FROM solar_readings WHERE timestamp >= datetime('now','-${days} days')`);
  const weeklyTrend    = all(`SELECT date(timestamp) AS day, ROUND(SUM(consumption_kw*5.0/60),0) AS total_kwh FROM energy_readings WHERE timestamp >= datetime('now','-${days} days') GROUP BY day ORDER BY day ASC`);
  const solarTrend     = all(`SELECT date(timestamp) AS day, ROUND(SUM(solar_output_kw*5.0/60),0) AS solar_kwh, ROUND(SUM(grid_import_kw*5.0/60),0) AS grid_kwh FROM solar_readings WHERE timestamp >= datetime('now','-${days} days') GROUP BY day ORDER BY day ASC`);
  const alertStats     = all(`SELECT severity, COUNT(*) AS count FROM alerts WHERE created_at >= datetime('now','-${days} days') GROUP BY severity`);

  const totals = dailyStats.reduce((a,d) => ({
    total_kwh:   a.total_kwh   + (d.total_kwh   ||0),
    solar_kwh:   a.solar_kwh   + (d.solar_kwh   ||0),
    savings_kwh: a.savings_kwh + (d.savings_kwh ||0),
    savings_inr: a.savings_inr + (d.savings_inr ||0),
    co2_avoided: a.co2_avoided + (d.co2_avoided_kg||0),
    peak_kw:     Math.max(a.peak_kw, d.peak_kw||0),
  }), { total_kwh:0, solar_kwh:0, savings_kwh:0, savings_inr:0, co2_avoided:0, peak_kw:0 });

  res.json({ success: true, data: { kpis: totals, daily_stats: dailyStats, hourly_profile: hourlyProfile, building_totals: buildingTotals, solar_summary: solarSummary, weekly_trend: weeklyTrend, solar_trend: solarTrend, alert_stats: alertStats } });
});

app.get('/api/health', (_req, res) => {
  res.json({ success: true, status: 'OK', uptime: process.uptime().toFixed(0)+'s', database: {
    buildings:     all('SELECT COUNT(*) AS c FROM buildings')[0]?.c || 0,
    readings:      all('SELECT COUNT(*) AS c FROM energy_readings')[0]?.c || 0,
    solar:         all('SELECT COUNT(*) AS c FROM solar_readings')[0]?.c || 0,
    alerts:        all('SELECT COUNT(*) AS c FROM alerts')[0]?.c || 0,
    users:         all('SELECT COUNT(*) AS c FROM users')[0]?.c || 0,
    agent_actions: all('SELECT COUNT(*) AS c FROM agent_actions')[0]?.c || 0,
  }});
});

// ─── Static pages ─────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../frontend')));
app.get('/analytics', (_req, res) => res.sendFile(path.join(__dirname, '../frontend/analytics.html')));
app.get('/login',     (_req, res) => res.sendFile(path.join(__dirname, '../frontend/login.html')));
app.get('/',          (_req, res) => res.sendFile(path.join(__dirname, '../frontend/index.html')));

// ─── START (async — must init DB before listening) ────────────────────────────
initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`\n⚡ ECOTRACK  →  http://localhost:${PORT}`);
    console.log(`   Login      →  http://localhost:${PORT}/login`);
    console.log(`   Dashboard  →  http://localhost:${PORT}/`);
    console.log(`   Analytics  →  http://localhost:${PORT}/analytics\n`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
