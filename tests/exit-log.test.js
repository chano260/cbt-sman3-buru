// Setiap keluar aplikasi dicatat (jam, nomor & jenis soal, alasan) supaya pengawas bisa melihat, mis. siswa
// keluar saat soal esai untuk menyalin soal. Keluar ke-1 & ke-2 tidak mengunci (kunci ke-3: exit-lock-chat.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

async function setup(t) {
  const db = initDb(':memory:');
  const app = createApp(db, { enforceDefaultPasswordChange: false });
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  const exam = db.prepare('SELECT * FROM exams WHERE is_active = 1 LIMIT 1').get();
  const student = db.prepare('SELECT * FROM students LIMIT 1').get();
  const login = await post('/api/ujian/login', { exam_number: student.exam_number, password: student.password, token: exam.token }).then(r => r.json());
  const h = { 'X-Session-Token': login.sessionToken };
  const staff = await post('/api/staff/login', { username: 'operator', password: 'admin123', role: 'operator' }).then(r => r.json());
  const op = { Authorization: `Bearer ${staff.staffToken}` };
  return { db, base, post, exam, login, h, op };
}

test('keluar aplikasi dua kali: sesi tetap Mengerjakan, jawaban tetap bisa', async (t) => {
  const { db, post, exam, login, h } = await setup(t);
  const pg = db.prepare("SELECT * FROM questions WHERE exam_id = ? AND type = 'PG' ORDER BY number LIMIT 1").get(exam.id);
  for (let i = 0; i < 2; i++) {
    db.prepare('DELETE FROM exam_exit_logs').run(); // abaikan jeda anti-dobel antarlaporan
    const r = await post('/api/ujian/violation', { sessionId: login.sessionId, reason: 'Pindah tab', questionId: pg.id }, h);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, 'WORKING');
  }
  const sess = db.prepare('SELECT * FROM exam_sessions WHERE id = ?').get(login.sessionId);
  assert.equal(sess.status, 'WORKING');
  assert.equal(sess.need_token_reverify, 0, 'tidak perlu memasukkan token lagi');
  assert.equal(sess.violation_count, 2, 'jumlah keluar tetap dihitung');
  const ans = await post('/api/ujian/answer', { sessionId: login.sessionId, questionId: pg.id, chosenOption: 'B' }, h);
  assert.equal(ans.status, 200);
});

test('setiap keluar dicatat dengan nomor & jenis soal; laporan dobel dalam 3 detik dihitung sekali', async (t) => {
  const { db, post, exam, login, h } = await setup(t);
  const esai = db.prepare("SELECT * FROM questions WHERE exam_id = ? AND type = 'ESAI' ORDER BY number LIMIT 1").get(exam.id);
  assert.ok(esai, 'data contoh punya soal esai');
  await post('/api/ujian/violation', { sessionId: login.sessionId, reason: 'Keluar dari layar aplikasi ujian', questionId: esai.id }, h);
  // blur + visibilitychange dari satu kali keluar
  await post('/api/ujian/violation', { sessionId: login.sessionId, reason: 'Pindah tab', questionId: esai.id }, h);
  const logs = db.prepare('SELECT * FROM exam_exit_logs WHERE session_id = ?').all(login.sessionId);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].question_number, esai.number);
  assert.equal(logs[0].question_type, 'ESAI');
  assert.equal(logs[0].reason, 'Keluar dari layar aplikasi ujian');
  assert.ok(logs[0].occurred_at);
  assert.equal(db.prepare('SELECT violation_count FROM exam_sessions WHERE id = ?').get(login.sessionId).violation_count, 1);
});

test('soal dari paket lain tidak dipakai untuk catatan', async (t) => {
  const { db, post, login, h } = await setup(t);
  await post('/api/ujian/violation', { sessionId: login.sessionId, questionId: 999999 }, h);
  const log = db.prepare('SELECT * FROM exam_exit_logs WHERE session_id = ?').get(login.sessionId);
  assert.equal(log.question_number, null);
});

test('pengawas melihat catatan keluar aplikasi siswa', async (t) => {
  const { db, base, post, exam, login, h, op } = await setup(t);
  const esai = db.prepare("SELECT * FROM questions WHERE exam_id = ? AND type = 'ESAI' ORDER BY number LIMIT 1").get(exam.id);
  await post('/api/ujian/violation', { sessionId: login.sessionId, reason: 'Pindah tab', questionId: esai.id }, h);
  const work = await fetch(`${base}/api/pengawas/student-work/${login.sessionId}`, { headers: op }).then(r => r.json());
  assert.equal(work.exitLogs.length, 1);
  assert.equal(work.exitLogs[0].question_type, 'ESAI');
});

const ujian = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');
const pengawas = fs.readFileSync(path.join(__dirname, '..', 'public', 'pengawas.html'), 'utf8');

test('layar ujian mengirim soal yang sedang dibuka; peringatan tetap muncul', () => {
  const fn = ujian.slice(ujian.indexOf('async function reportExamViolation('), ujian.indexOf('function showLockedScreen('));
  assert.match(fn, /questionId:/);
  assert.match(fn, /showExitNotice\(/);
  assert.match(ujian, /Aktivitas ini tercatat/);
});

test('panel pengawas menampilkan daftar catatan keluar', () => {
  assert.match(pengawas, /exitLogs/);
  assert.match(pengawas, /Catatan keluar aplikasi/);
});
