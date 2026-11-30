// Operator menambah waktu untuk siswa yang aplikasinya gangguan. Waktu tambahan dihitung dari sekarang
// (sisa waktu = tambahan), dan ujian yang tertutup karena waktu habis / ditutup operator bisa dibuka lagi.
// Ujian yang dikumpulkan sendiri oleh siswa tidak bisa dibuka.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');
const { secondsLeft, canReopen, extendDeadline } = require('../src/examTiming');

test('hitungan waktu: batas = mulai + durasi, atau batas khusus siswa', () => {
  const now = Date.parse('2026-11-30T02:00:00Z');
  const s = { started_at: '2026-11-30T01:00:00Z' };
  assert.equal(secondsLeft(s, 90, now), 30 * 60);
  assert.equal(secondsLeft({ ...s, deadline_at: '2026-11-30T02:15:00Z' }, 90, now), 15 * 60);
  assert.equal(secondsLeft({ started_at: '2026-11-30T00:00:00Z' }, 90, now), 0);
  // Tambah 15 menit saat waktu masih ada: ditambahkan ke batas yang berlaku
  assert.equal(extendDeadline(s, 90, 15, now), '2026-11-30T02:45:00.000Z');
  // Tambah 15 menit saat waktu sudah habis lama: 15 menit dari sekarang
  assert.equal(extendDeadline({ started_at: '2026-11-29T01:00:00Z' }, 90, 15, now), '2026-11-30T02:15:00.000Z');
});

test('boleh dibuka lagi: waktu habis / ditutup operator, bukan yang dikumpulkan sendiri', () => {
  const base = { status: 'FINISHED', started_at: '2026-11-30T01:00:00Z' };
  assert.equal(canReopen({ ...base, finish_reason: 'TIMEOUT' }, 90), true);
  assert.equal(canReopen({ ...base, finish_reason: 'CLOSED' }, 90), true);
  assert.equal(canReopen({ ...base, finish_reason: 'SUBMIT' }, 90), false);
  assert.equal(canReopen({ status: 'WORKING', started_at: base.started_at }, 90), false);
  // Data lama tanpa alasan: dianggap waktu habis bila selesai setelah durasi penuh
  assert.equal(canReopen({ ...base, finished_at: '2026-11-30T02:35:00Z' }, 90), true);
  assert.equal(canReopen({ ...base, finished_at: '2026-11-30T01:40:00Z' }, 90), false);
});

async function setup(t) {
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, url, body, headers = {}) => fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined
  });
  const exam = db.prepare('SELECT * FROM exams WHERE is_active = 1 LIMIT 1').get();
  const st = db.prepare('SELECT * FROM students LIMIT 1').get();
  const login = await call('POST', '/api/ujian/login', { exam_number: st.exam_number, password: st.password, token: exam.token }).then(r => r.json());
  const h = { 'X-Session-Token': login.sessionToken };
  const staff = async (u, p, role) => ({ Authorization: `Bearer ${(await call('POST', '/api/staff/login', { username: u, password: p, role }).then(r => r.json())).staffToken}` });
  const op = await staff('operator', 'admin123', 'operator');
  const sess = () => db.prepare('SELECT * FROM exam_sessions WHERE id = ?').get(login.sessionId);
  const pg = db.prepare("SELECT * FROM questions WHERE exam_id = ? AND type = 'PG' ORDER BY number LIMIT 1").get(exam.id);
  // Mundurkan waktu mulai: ujian sudah berjalan N menit
  const startedAgo = (min) => db.prepare('UPDATE exam_sessions SET started_at = ? WHERE id = ?').run(new Date(Date.now() - min * 60000).toISOString(), login.sessionId);
  return { db, call, exam, st, login, h, op, staff, sess, pg, startedAgo };
}

test('tambah waktu siswa yang masih mengerjakan: sisa waktu bertambah, jawaban diterima', async (t) => {
  const { call, exam, login, h, op, sess, pg, startedAgo } = await setup(t);
  startedAgo(exam.duration_minutes - 2); // sisa 2 menit
  const r = await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 15 }, op);
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json();
  assert.ok(body.remaining_seconds > 16 * 60 && body.remaining_seconds <= 17 * 60, String(body.remaining_seconds));
  const s = await call('GET', `/api/ujian/session/${login.sessionId}`, null, h).then(x => x.json());
  assert.ok(s.session.remaining_seconds > 16 * 60);
  startedAgo(exam.duration_minutes + 5); // durasi asli lewat, tapi batas khusus masih ada
  assert.equal((await call('POST', '/api/ujian/answer', { sessionId: login.sessionId, questionId: pg.id, chosenOption: 'A' }, h)).status, 200);
  assert.equal(sess().status, 'WORKING');
});

test('waktu habis: ujian tertutup TIMEOUT, operator membuka lagi + waktu, siswa bisa login & menjawab', async (t) => {
  const { call, exam, st, login, h, op, sess, pg, startedAgo } = await setup(t);
  startedAgo(exam.duration_minutes + 30);
  const late = await call('POST', '/api/ujian/answer', { sessionId: login.sessionId, questionId: pg.id, chosenOption: 'A' }, h);
  assert.equal(late.status, 400);
  assert.equal(sess().status, 'FINISHED');
  assert.equal(sess().finish_reason, 'TIMEOUT');

  const r = await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 20 }, op);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).reopened, true);
  assert.equal(sess().status, 'WORKING');
  assert.equal(sess().finished_at, null);

  const relog = await call('POST', '/api/ujian/login', { exam_number: st.exam_number, password: st.password, token: exam.token }).then(x => x.json());
  assert.ok(relog.sessionId, JSON.stringify(relog));
  const h2 = { 'X-Session-Token': relog.sessionToken };
  assert.equal((await call('POST', '/api/ujian/answer', { sessionId: relog.sessionId, questionId: pg.id, chosenOption: 'B' }, h2)).status, 200);
  const s = await call('GET', `/api/ujian/session/${relog.sessionId}`, null, h2).then(x => x.json());
  assert.ok(s.session.remaining_seconds > 19 * 60 && s.session.remaining_seconds <= 20 * 60);
});

test('dikumpulkan sendiri oleh siswa: tidak bisa dibuka lagi', async (t) => {
  const { db, call, exam, login, h, op, sess } = await setup(t);
  // Tandai semua esai lalu kumpulkan
  for (const q of db.prepare("SELECT id FROM questions WHERE exam_id = ? AND type = 'ESAI'").all(exam.id)) {
    await call('POST', '/api/ujian/essay-answered', { sessionId: login.sessionId, questionId: q.id, answered: true }, h);
  }
  assert.equal((await call('POST', '/api/ujian/finish', { sessionId: login.sessionId }, h)).status, 200);
  assert.equal(sess().finish_reason, 'SUBMIT');
  const r = await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 10 }, op);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /dikumpulkan/);
  assert.equal(sess().status, 'FINISHED');
});

test('hanya operator, menit 1–120', async (t) => {
  const { call, login, op, staff } = await setup(t);
  const pw = await staff('pengawas', 'pengawas123', 'pengawas');
  assert.equal((await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 10 }, pw)).status, 403);
  assert.equal((await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 0 }, op)).status, 400);
  assert.equal((await call('POST', `/api/operator/sessions/${login.sessionId}/extra-time`, { minutes: 500 }, op)).status, 400);
});

test('Pantauan operator: sisa waktu & boleh-dibuka-lagi ikut dikirim', async (t) => {
  const { call, op, login } = await setup(t);
  const ov = await call('GET', '/api/operator/overview', null, op).then(r => r.json());
  const row = ov.monitoring.find(m => m.session_id === login.sessionId);
  assert.equal(typeof row.remaining_seconds, 'number');
  assert.equal(row.can_reopen, false);
});

const operator = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');
const ujian = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');

test('panel operator: tombol Tambah waktu / Buka lagi + waktu, dengan pilihan menit', () => {
  // Isi baris Pantauan dibuat oleh monitorRowHtml (dipanggil renderMonitoringTable per sesi)
  const fn = operator.slice(operator.indexOf('function monitorRowHtml('), operator.indexOf('function loginDonutSvg('));
  assert.match(fn, /openExtraTime\(/);
  assert.match(fn, /Buka lagi/);
  assert.match(fn, /remaining_seconds/);
  assert.match(operator, /id="modalExtraTime"/);
  assert.match(operator, /id="extraTimeMinutes"/);
  assert.match(operator, /\/api\/operator\/sessions\/\$\{[^}]+\}\/extra-time/);
});

test('layar ujian: sisa waktu mengikuti server (waktu tambahan langsung terlihat)', () => {
  const poll = ujian.slice(ujian.indexOf('async function checkSessionStatusOnServer('), ujian.indexOf('async function checkSessionStatusOnServer(') + 2000);
  assert.match(poll, /remaining_seconds/);
});
