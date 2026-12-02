const test = require('node:test');
const assert = require('node:assert/strict');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

test('Operator can finish all remaining sessions in a specific date+session without touching other sessions', async (t) => {
  const db = initDb(':memory:');
  const app = createApp(db, { enforceDefaultPasswordChange: false });
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${base}/api/staff/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'operator', password: 'admin123', role: 'operator' })
  }).then(r => r.json());
  const auth = { Authorization: `Bearer ${login.staffToken}`, 'Content-Type': 'application/json' };

  const now = new Date().toISOString();
  const s1 = db.prepare('SELECT id FROM students ORDER BY id ASC LIMIT 2').all();
  const exam1 = db.prepare(`INSERT INTO exams (title, subject, class_target, duration_minutes, exam_date, start_time, session_name, is_active, is_scheduled, token, token_updated_at) VALUES ('PAS', 'Matematika', 'Semua Kelas', 90, '2026-12-02', '07:30', 'Sesi 1', 1, 1, 'AAA111', ?)`).run(now).lastInsertRowid;
  const exam2 = db.prepare(`INSERT INTO exams (title, subject, class_target, duration_minutes, exam_date, start_time, session_name, is_active, is_scheduled, token, token_updated_at) VALUES ('PAS', 'Kimia', 'Semua Kelas', 90, '2026-12-02', '09:30', 'Sesi 2', 0, 1, 'BBB222', ?)`).run(now).lastInsertRowid;

  db.prepare(`INSERT INTO exam_sessions (student_id, exam_id, status, started_at, last_activity_at) VALUES (?, ?, 'WORKING', ?, ?)`).run(s1[0].id, exam1, now, now);
  db.prepare(`INSERT INTO exam_sessions (student_id, exam_id, status, started_at, last_activity_at) VALUES (?, ?, 'LOCKED', ?, ?)`).run(s1[1].id, exam1, now, now);
  db.prepare(`INSERT INTO exam_sessions (student_id, exam_id, status, started_at, last_activity_at) VALUES (?, ?, 'WORKING', ?, ?)`).run(s1[0].id, exam2, now, now);

  const res = await fetch(`${base}/api/operator/sessions/finish-session`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ exam_date: '2026-12-02', session_name: 'Sesi 1' })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.finishedSessions, 2);

  const st1 = db.prepare('SELECT status FROM exam_sessions WHERE exam_id = ?').all(exam1);
  assert.ok(st1.every(r => r.status === 'FINISHED'));
  const st2 = db.prepare('SELECT status FROM exam_sessions WHERE exam_id = ?').all(exam2);
  assert.equal(st2[0].status, 'WORKING', 'Sesi 2 must remain untouched');

  // Tanggal mendatang (belum ada yang login) harus mengembalikan monitoring kosong (0), bukan sesi hari ini
  const futureOv = await fetch(`${base}/api/operator/overview?stats_date=2026-12-03`, { headers: auth }).then(r => r.json());
  assert.equal(futureOv.monitoring.length, 0);

  // Tanggal dengan sesi (2026-12-02) mengembalikan semua sesi pada tanggal tersebut
  const sameDayOv = await fetch(`${base}/api/operator/overview?stats_date=2026-12-02`, { headers: auth }).then(r => r.json());
  assert.equal(sameDayOv.monitoring.length, 3);
});
