// Operator mematikan ujian secara manual: per mapel, per sesi, atau semua token sekaligus.
// Jadwal tetap ada (bisa diaktifkan lagi); siswa yang sedang mengerjakan tidak terputus.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

async function setup(t) {
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, url, body, headers = {}) => fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined
  });
  const staff = async (u, p, role) => ({ Authorization: `Bearer ${(await call('POST', '/api/staff/login', { username: u, password: p, role }).then(r => r.json())).staffToken}` });
  const op = await staff('operator', 'admin123', 'operator');
  db.prepare('UPDATE exams SET is_active = 0').run();
  // token_updated_at diisi supaya token tidak langsung diacak ulang saat siswa login
  const ins = db.prepare(`INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, token_updated_at, is_active, is_scheduled, activated_at)
    VALUES (?, ?, ?, '2030-01-01', '07:30 WIT', ?, 90, ?, ?, 1, 1, ?)`);
  const now = new Date().toISOString();
  const a = ins.run('A', 'Kimia', 'XII IPA 1', 'Sesi 1', 'TOKA1', now, now).lastInsertRowid;
  const b = ins.run('B', 'Fisika', 'XII IPA 2', 'Sesi 1', 'TOKB1', now, now).lastInsertRowid;
  const c = ins.run('C', 'Biologi', 'XII IPA 1', 'Sesi 2', 'TOKC1', now, now).lastInsertRowid;
  const row = (id) => db.prepare('SELECT is_active, is_scheduled FROM exams WHERE id = ?').get(id);
  return { db, call, op, staff, a, b, c, row };
}

test('matikan satu ujian: tidak aktif tapi tetap terjadwal; ujian lain tetap', async (t) => {
  const { call, op, a, b, row } = await setup(t);
  const r = await call('POST', `/api/operator/exams/${a}/deactivate`, null, op);
  assert.equal(r.status, 200);
  assert.deepEqual({ ...row(a) }, { is_active: 0, is_scheduled: 1 });
  assert.equal(row(b).is_active, 1);
});

test('matikan semua di satu sesi', async (t) => {
  const { call, op, a, b, c, row } = await setup(t);
  const r = await call('POST', '/api/operator/exams/deactivate-session', { exam_date: '2030-01-01', session_name: 'Sesi 1' }, op);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).deactivated.sort(), [Number(a), Number(b)].sort());
  assert.equal(row(a).is_active, 0);
  assert.equal(row(b).is_active, 0);
  assert.equal(row(c).is_active, 1, 'Sesi 2 tidak tersentuh');
});

test('matikan semua token sekaligus', async (t) => {
  const { call, op, a, b, c, row } = await setup(t);
  const r = await call('POST', '/api/operator/exams/deactivate-all', null, op);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).deactivated, 3);
  for (const id of [a, b, c]) assert.equal(row(id).is_active, 0);
});

test('siswa yang sedang mengerjakan tidak terputus; login baru ditolak', async (t) => {
  const { db, call, op, a, c } = await setup(t);
  db.prepare('UPDATE exams SET is_active = 0 WHERE id = ?').run(c); // satu ujian aktif untuk XII IPA 1
  const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(a);
  const [s1, s2] = db.prepare("SELECT * FROM students WHERE class_name = 'XII IPA 1' ORDER BY id LIMIT 2").all();
  const login = (st) => call('POST', '/api/ujian/login', { exam_number: st.exam_number, password: st.password, token: exam.token });
  const l1 = await login(s1).then(r => r.json());
  assert.ok(l1.sessionId, JSON.stringify(l1));
  await call('POST', '/api/operator/exams/deactivate-all', null, op);
  const pg = db.prepare("INSERT INTO questions (exam_id, number, type, question_text, option_a, option_b, option_c, option_d, option_e, answer_key) VALUES (?, 1, 'PG', 'S', 'a', 'b', 'c', 'd', 'e', 'A')").run(a).lastInsertRowid;
  const ans = await call('POST', '/api/ujian/answer', { sessionId: l1.sessionId, questionId: pg, chosenOption: 'A' }, { 'X-Session-Token': l1.sessionToken });
  assert.equal(ans.status, 200, 'yang sudah mengerjakan tetap bisa menjawab');
  assert.equal((await login(s2)).status, 404, 'login baru ditolak');
});

test('hanya operator', async (t) => {
  const { call, staff, a } = await setup(t);
  const guru = await staff('guru', 'guru123', 'guru');
  assert.equal((await call('POST', `/api/operator/exams/${a}/deactivate`, null, guru)).status, 403);
  assert.equal((await call('POST', '/api/operator/exams/deactivate-all', null, guru)).status, 403);
});

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');

test('panel operator: tombol Matikan per mapel, per sesi, dan Matikan semua token', () => {
  const render = html.slice(html.indexOf('// Render tabel jadwal ujian'), html.indexOf("getElementById('banksTableBody').innerHTML"));
  assert.match(render, /deactivateExam\(/);
  assert.match(render, /deactivateSession\(/);
  assert.match(html, /onclick="deactivateAllExams\(\)"/);
  for (const fn of ['deactivateExam', 'deactivateSession', 'deactivateAllExams']) assert.match(html, new RegExp(`async function ${fn}\\(`));
});
