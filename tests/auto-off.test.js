// Pukul 14.00 WIT (bisa diubah operator) semua ujian yang aktif dimatikan otomatis: token mati, login baru
// ditolak. Ujian yang diaktifkan lagi setelah jam itu (mis. susulan) tidak ikut dimatikan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');
const { deactivateAfterCutoff, cutoffInstant, getAutoOffTime } = require('../src/schoolDate');

// 30 Nov 2026 pukul 13.59 dan 14.01 WIT (UTC+9)
const before = new Date('2026-11-30T04:59:00Z');
const after = new Date('2026-11-30T05:01:00Z');

function seed() {
  const db = initDb(':memory:');
  db.prepare('UPDATE exams SET is_active = 0').run();
  const ins = db.prepare(`INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, is_active, is_scheduled, activated_at)
    VALUES (?, ?, 'XII IPA 1', '2026-11-30', '07:30 WIT', 'Sesi 1', 90, ?, 1, 1, ?)`);
  const morning = ins.run('A', 'Kimia', 'TKA01', '2026-11-29T23:00:00.000Z').lastInsertRowid; // 08.00 WIT
  const legacy = ins.run('B', 'Fisika', 'TKA02', '2000-01-01T00:00:00.000Z').lastInsertRowid; // aktif sejak sebelum fitur ini (diisi saat db dibuka)
  const unknown = ins.run('D', 'Ekonomi', 'TKA04', null).lastInsertRowid;
  const makeup = ins.run('C', 'Biologi', 'TKA03', '2026-11-30T05:30:00.000Z').lastInsertRowid; // 14.30 WIT
  const active = (id) => db.prepare('SELECT is_active FROM exams WHERE id = ?').get(id).is_active;
  return { db, morning, legacy, makeup, unknown, active };
}

test('jam batas bawaan 14:00 WIT; instan batas dihitung di zona sekolah', () => {
  const db = initDb(':memory:');
  assert.equal(getAutoOffTime(db), '14:00');
  assert.equal(cutoffInstant('14:00', after).toISOString(), '2026-11-30T05:00:00.000Z');
});

test('sebelum 14.00 tidak ada yang dimatikan; sesudahnya ujian pagi & data lama mati, susulan tetap', () => {
  const { db, morning, legacy, makeup, unknown, active } = seed();
  assert.equal(deactivateAfterCutoff(db, before), 0);
  assert.equal(active(morning), 1);
  assert.equal(deactivateAfterCutoff(db, after), 2);
  assert.equal(active(morning), 0);
  assert.equal(active(legacy), 0);
  assert.equal(active(makeup), 1, 'diaktifkan setelah 14.00 tidak ikut mati');
  assert.equal(active(unknown), 1, 'waktu aktivasi tidak diketahui: tidak disentuh');
});

test('batas bisa diubah atau dimatikan lewat pengaturan', () => {
  const { db, morning, active } = seed();
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_off_time', '15:00')").run();
  assert.equal(deactivateAfterCutoff(db, after), 0, '14.01 belum lewat 15.00');
  db.prepare("UPDATE settings SET value = '' WHERE key = 'auto_off_time'").run();
  assert.equal(deactivateAfterCutoff(db, new Date('2026-11-30T09:00:00Z')), 0, 'dimatikan: tidak pernah otomatis');
  assert.equal(active(morning), 1);
});

async function setup(t) {
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/staff/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'operator', password: 'admin123', role: 'operator' }) }).then(r => r.json());
  const op = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.staffToken}` };
  return { db, base, op };
}

test('mengaktifkan ujian mencatat waktu aktivasi', async (t) => {
  const { db, base, op } = await setup(t);
  const exam = db.prepare('SELECT * FROM exams LIMIT 1').get();
  db.prepare('UPDATE exams SET is_active = 0, activated_at = NULL').run();
  await fetch(`${base}/api/operator/exams/${exam.id}/activate`, { method: 'POST', headers: op });
  const row = db.prepare('SELECT is_active, activated_at FROM exams WHERE id = ?').get(exam.id);
  assert.equal(row.is_active, 1);
  assert.ok(Math.abs(Date.parse(row.activated_at) - Date.now()) < 5000);
});

test('operator mengatur jam mati otomatis; Pantauan mengirim jam yang berlaku', async (t) => {
  const { base, op } = await setup(t);
  const save = (time) => fetch(`${base}/api/operator/settings/auto-off`, { method: 'POST', headers: op, body: JSON.stringify({ time }) });
  assert.equal((await save('15:30')).status, 200);
  let ov = await fetch(`${base}/api/operator/overview`, { headers: op }).then(r => r.json());
  assert.equal(ov.autoOffTime, '15:30');
  assert.equal((await save('')).status, 200);
  ov = await fetch(`${base}/api/operator/overview`, { headers: op }).then(r => r.json());
  assert.equal(ov.autoOffTime, '');
  assert.equal((await save('25:00')).status, 400);
  assert.equal((await fetch(`${base}/api/operator/settings/auto-off`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"time":"14:00"}' })).status, 401);
});

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');

test('panel operator: pilihan jam token mati otomatis', () => {
  assert.match(html, /id="autoOffTime"/);
  assert.match(html, /Token mati otomatis/);
  assert.match(html, /\/api\/operator\/settings\/auto-off/);
});

test('database dibuka: ujian yang sudah aktif tanpa waktu aktivasi diberi waktu lama (ikut mati jam 14.00)', () => {
  const os = require('node:os');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cbt-autooff-')), 'uji.db');
  const db1 = initDb(file);
  const id = db1.prepare(`INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, is_active, is_scheduled)
    VALUES ('X', 'Kimia', 'XII IPA 1', '2026-11-30', '07:30 WIT', 'Sesi 1', 90, 'OLD01', 1, 1)`).run().lastInsertRowid;
  db1.close();
  const db2 = initDb(file);
  assert.equal(db2.prepare('SELECT activated_at FROM exams WHERE id = ?').get(id).activated_at, '2000-01-01T00:00:00.000Z');
  db2.close();
});
