// backend/seed.js — Seeds ECOTRACK database (uses sql.js, pure JS)
const { initDb, run, all, get, exec, persist } = require('../database/db');
const bcrypt = require('bcryptjs');

async function seed() {
  await initDb();
  console.log('🌱 Seeding ECOTRACK database...');

  // ─── BUILDINGS ──────────────────────────────────────────────────────────────
  const buildings = [
    { id: 'cls', name: 'Classrooms Block',  type: 'classroom', capacity_kw: 280, floor_area: 8400 },
    { id: 'lab', name: 'Science & IT Labs', type: 'lab',       capacity_kw: 320, floor_area: 6200 },
    { id: 'hos', name: 'Hostels (A, B, C)', type: 'hostel',    capacity_kw: 200, floor_area: 12000 },
    { id: 'adm', name: 'Admin Building',    type: 'admin',     capacity_kw: 150, floor_area: 3500 },
    { id: 'lib', name: 'Central Library',   type: 'library',   capacity_kw: 100, floor_area: 4200 },
    { id: 'caf', name: 'Cafeteria',         type: 'cafeteria', capacity_kw: 80,  floor_area: 1800 },
  ];
  buildings.forEach(b => run(
    `INSERT OR REPLACE INTO buildings (id, name, type, capacity_kw, floor_area) VALUES (?,?,?,?,?)`,
    [b.id, b.name, b.type, b.capacity_kw, b.floor_area]
  ));
  console.log(`  ✓ ${buildings.length} buildings inserted`);

  // ─── SYSTEM CONTROLS ────────────────────────────────────────────────────────
  const systems = [
    { id: 'hvac',       name: 'HVAC',          icon: '❄',  state: 'auto', value_label: '68%',    sub_label: 'Load Reduced',  kw: 220 },
    { id: 'lighting',   name: 'Lighting',       icon: '💡', state: 'on',   value_label: '45%',    sub_label: 'Motion Dimmed', kw: 48  },
    { id: 'elevators',  name: 'Elevators',      icon: '🛗', state: 'auto', value_label: '3/6',    sub_label: 'Active Units',  kw: 35  },
    { id: 'solarpumps', name: 'Solar Pumps',    icon: '🔄', state: 'on',   value_label: 'ON',     sub_label: 'Grid Charging', kw: 12  },
    { id: 'labequip',   name: 'Lab Equipment',  icon: '🔬', state: 'on',   value_label: '82%',    sub_label: 'High Usage',    kw: 280 },
    { id: 'waterheat',  name: 'Water Heating',  icon: '🌡', state: 'auto', value_label: 'SOLAR',  sub_label: 'Solar Powered', kw: 45  },
    { id: 'evcharge',   name: 'EV Charging',    icon: '🔋', state: 'off',  value_label: 'OFF',    sub_label: 'Peak Deferral', kw: 0   },
    { id: 'servers',    name: 'Servers',        icon: '🖥', state: 'on',   value_label: 'NORMAL', sub_label: 'UPS Protected', kw: 90  },
  ];
  systems.forEach(s => run(
    `INSERT OR REPLACE INTO system_controls (id, name, icon, state, value_label, sub_label, kw_usage) VALUES (?,?,?,?,?,?,?)`,
    [s.id, s.name, s.icon, s.state, s.value_label, s.sub_label, s.kw]
  ));
  console.log(`  ✓ ${systems.length} system controls inserted`);

  // ─── HISTORICAL DATA (7 days) ───────────────────────────────────────────────
  const bldProfile = {
    cls:[10,8,6,5,5,8,60,180,240,260,270,250,220,240,260,270,250,180,100,60,40,30,20,12],
    lab:[40,35,30,28,28,30,50,180,250,290,300,295,280,290,300,295,280,250,200,150,100,80,60,45],
    hos:[120,110,100,95,90,95,130,160,140,120,100,90,95,100,100,100,110,140,170,180,175,160,150,135],
    adm:[10,8,6,5,5,5,10,50,100,130,140,145,130,140,145,140,130,100,50,20,15,12,10,10],
    lib:[5,5,4,4,4,4,5,15,50,75,80,82,80,82,80,78,75,70,60,40,20,12,8,5],
    caf:[5,5,4,4,4,5,30,65,70,55,45,70,75,70,50,45,45,55,65,60,45,30,15,8],
  };

  function rand(min, max) { return min + Math.random() * (max - min); }

  let totalReadings = 0, totalSolar = 0;
  const now = Date.now();

  for (let dayOffset = 7; dayOffset >= 0; dayOffset--) {
    const dayMs  = now - dayOffset * 86400000;
    const dateStr= new Date(dayMs).toISOString().split('T')[0];
    let dayKwh = 0, daySolarKwh = 0, dayGridKwh = 0, dayPeakKw = 0;

    for (let hour = 0; hour < 24; hour++) {
      for (let minute = 0; minute < 60; minute += 5) {
        const ts = new Date(dayMs);
        ts.setHours(hour, minute, 0, 0);
        const tsStr = ts.toISOString().replace('T', ' ').substring(0, 19);

        const solarHour = hour + minute / 60;
        const solarBase = Math.max(0, Math.sin((solarHour - 6) / 12 * Math.PI) * 480);
        const solarOut  = solarBase > 10 ? solarBase * rand(0.85, 1.05) : rand(0, 3);
        const batSoc    = Math.min(100, Math.max(10, 40 + (solarOut / 480) * 50 + rand(-5, 5)));

        let campusTotal = 0;
        buildings.forEach(b => {
          const base = bldProfile[b.id][hour];
          campusTotal += base * rand(0.9, 1.1);
        });
        const gridImport = Math.max(0, campusTotal - solarOut);

        run(
          `INSERT INTO solar_readings (timestamp, solar_output_kw, battery_soc_pct, grid_import_kw, grid_export_kw, irradiance) VALUES (?,?,?,?,?,?)`,
          [tsStr, +solarOut.toFixed(1), +batSoc.toFixed(1), +gridImport.toFixed(1), solarOut > campusTotal ? +(solarOut - campusTotal).toFixed(1) : 0, Math.round(solarBase * 2)]
        );
        totalSolar++;
        daySolarKwh += (solarOut * 5) / 60;
        dayGridKwh  += (gridImport * 5) / 60;
        if (campusTotal > dayPeakKw) dayPeakKw = campusTotal;

        buildings.forEach(b => {
          const base = bldProfile[b.id][hour];
          const kw   = Math.max(2, base * rand(0.88, 1.12) + rand(-5, 5));
          run(
            `INSERT INTO energy_readings (building_id, timestamp, consumption_kw, voltage, current_amps, power_factor, temperature_c, occupancy_pct) VALUES (?,?,?,?,?,?,?,?)`,
            [b.id, tsStr, +kw.toFixed(1), +rand(228,232).toFixed(1), +(kw*1000/(230*1.732)).toFixed(1), +rand(0.88,0.97).toFixed(2), +rand(22,36).toFixed(1), hour>=8&&hour<=20 ? Math.round(rand(40,95)) : Math.round(rand(5,25))]
          );
          dayKwh += (kw * 5) / 60;
          totalReadings++;
        });

        // Forecasts once per hour
        if (minute === 0) {
          for (let fh = 1; fh <= 6; fh++) {
            const fTime  = new Date(ts.getTime() + fh * 3600000);
            const fHour  = fTime.getHours();
            const fTotal = buildings.reduce((s, b) => s + bldProfile[b.id][fHour], 0);
            run(
              `INSERT INTO demand_forecasts (created_at, forecast_hour, predicted_kw, confidence_pct, weather_temp, weather_humidity) VALUES (?,?,?,?,?,?)`,
              [tsStr, fTime.toISOString().replace('T',' ').substring(0,19), Math.round(fTotal * rand(0.95,1.08)), +rand(85,97).toFixed(1), +rand(28,38).toFixed(1), Math.round(rand(55,80))]
            );
          }
        }
      }
    }

    // Daily summary
    const savingsKwh = dayKwh * 0.18;
    run(
      `INSERT OR REPLACE INTO daily_stats (date, total_kwh, solar_kwh, grid_kwh, peak_kw, savings_kwh, savings_inr, co2_avoided_kg, avg_efficiency) VALUES (?,?,?,?,?,?,?,?,?)`,
      [dateStr, Math.round(dayKwh), Math.round(daySolarKwh), Math.round(dayGridKwh), Math.round(dayPeakKw), Math.round(savingsKwh), Math.round(savingsKwh * 8.5), +(daySolarKwh * 0.82).toFixed(1), +rand(74,88).toFixed(1)]
    );
  }

  persist();
  console.log(`  ✓ ${totalReadings} energy readings inserted`);
  console.log(`  ✓ ${totalSolar} solar readings inserted`);

  // ─── SAMPLE ALERTS ──────────────────────────────────────────────────────────
  const alerts = [
    ['caf','AMA','critical','Abnormal consumption spike +38% above baseline. Possible equipment fault in Cafeteria kitchen.','active', new Date(Date.now()-2*60000).toISOString()],
    ['lab','AMA','warning', 'Lab Block AC units at 98% capacity. Risk of overload during peak hours.','active', new Date(Date.now()-8*60000).toISOString()],
    [null, 'DPA','warning', 'Peak demand forecasted at 17:00–18:30. Pre-cooling initiated for Classroom Block.','active', new Date(Date.now()-15*60000).toISOString()],
    [null, 'RIA','info',    'Solar output optimised. Battery SoC 78%. Grid import reduced by 31%.','active', new Date(Date.now()-22*60000).toISOString()],
    [null, 'LBA','info',    'EV Chargers deferred to 22:00 to avoid afternoon peak load window.','active', new Date(Date.now()-35*60000).toISOString()],
    ['lib','AMA','warning', 'Library HVAC motor showing abnormal vibration. Scheduled for maintenance.','resolved', new Date(Date.now()-3600000).toISOString()],
  ];
  alerts.forEach(a => run(
    `INSERT INTO alerts (building_id, agent, severity, message, status, created_at) VALUES (?,?,?,?,?,?)`, a
  ));

  // ─── AGENT ACTIONS ──────────────────────────────────────────────────────────
  const actions = [
    ['LBA','DEFER_LOAD',    'EV Charging deferred to 22:00', JSON.stringify({system:'evcharge',defer_until:'22:00'})],
    ['LBA','ADJUST_HVAC',   'Pre-cooling Classrooms to 22°C', JSON.stringify({building:'cls',target_temp:22})],
    ['RIA','BATTERY_MODE',  'Battery set to charge mode', JSON.stringify({mode:'charge',soc:78})],
    ['DPA','FORECAST_ALERT','Peak demand alert issued for 17:00', JSON.stringify({peak_kw:1240,confidence:94})],
    ['EMA','ANOMALY_FLAG',  'Cafeteria meter flagged for anomaly', JSON.stringify({building:'caf',deviation_pct:37.5})],
  ];
  actions.forEach(a => run(
    `INSERT INTO agent_actions (agent, action_type, description, payload) VALUES (?,?,?,?)`, a
  ));

  console.log(`  ✓ ${alerts.length} alerts inserted`);
  console.log(`  ✓ ${actions.length} agent actions inserted`);

  // ─── DEMO USERS ─────────────────────────────────────────────────────────────
  const users = [
    { username:'admin',    email:'admin@campus.edu',    password:'admin123',  role:'admin',    full_name:'Dr. Admin User'   },
    { username:'operator', email:'operator@campus.edu', password:'op123',     role:'operator', full_name:'Energy Operator'  },
    { username:'viewer',   email:'viewer@campus.edu',   password:'view123',   role:'viewer',   full_name:'Campus Viewer'    },
  ];
  for (const u of users) {
    const hash = bcrypt.hashSync(u.password, 10);
    run(`INSERT OR IGNORE INTO users (username, email, password_hash, role, full_name) VALUES (?,?,?,?,?)`,
      [u.username, u.email, hash, u.role, u.full_name]);
  }
  persist();
  console.log(`  ✓ 3 demo users created: admin/admin123 · operator/op123 · viewer/view123`);
  console.log('\n✅ ECOTRACK database seeded! Run: npm start\n');
}

seed().catch(err => { console.error('Seed failed:', err); process.exit(1); });
