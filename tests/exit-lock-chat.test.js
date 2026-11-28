// Keluar aplikasi 3 kali mengunci ujian. Siswa yang terkunci chat dengan operator dari popup kunci;
// operator (atau pengawas) membuka kunci. Setelah dibuka, keluar lagi langsung mengunci lagi.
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
  const call = (method, url, body, headers = {}) => fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined
  });
  const exam = db.prepare('SELECT * FROM exams WHERE is_active = 1 LIMIT 1').get();
  const [student, other] = db.prepare('SELECT * FROM students LIMIT 2').all();
  const login = async (st) => call('POST', '/api/ujian/login', { exam_number: st.exam_number, password: st.password, token: exam.token }).then(r => r.json());
  const s = await login(student);
  const h = { 'X-Session-Token': s.sessionToken };
  const staff = async (username, password, role) => {
    const j = await call('POST', '/api/staff/login', { username, password, role }).then(r => r.json());
    return { Authorization: `Bearer ${j.staffToken}` };
  };
  const op = await staff('operator', 'admin123', 'operator');
  // Laporan keluar berurutan: abaikan jeda anti-dobel 3 detik
  const exit = async () => {
    db.prepare('UPDATE exam_exit_logs SET occurred_at = ? WHERE session_id = ?').run('2000-01-01T00:00:00.000Z', s.sessionId);
    return call('POST', '/api/ujian/violation', { sessionId: s.sessionId, reason: 'Pindah tab' }, h).then(r => r.json());
  };
  const sess = () => db.prepare('SELECT * FROM exam_sessions WHERE id = ?').get(s.sessionId);
  return { db, call, exam, student, other, login, s, h, op, staff, exit, sess };
}

test('keluar ke-1 dan ke-2 hanya peringatan; ke-3 mengunci; lanjut sendiri ditolak', async (t) => {
  const { call, s, h, exit, sess } = await setup(t);
  const e1 = await exit();
  assert.equal(e1.status, 'WORKING');
  assert.equal(e1.exits_left, 2);
  const e2 = await exit();
  assert.equal(e2.status, 'WORKING');
  assert.equal(e2.exits_left, 1);
  const e3 = await exit();
  assert.equal(e3.status, 'LOCKED');
  assert.equal(e3.exit_locked, 1);
  assert.equal(sess().status, 'LOCKED');
  assert.equal(sess().exit_locked, 1);

  const resume = await call('POST', '/api/ujian/self-resume', { sessionId: s.sessionId }, h);
  assert.equal(resume.status, 403);
  assert.match((await resume.json()).error, /operator/i);
  assert.equal(sess().status, 'LOCKED');
});

test('chat dua arah: siswa mengirim, operator melihat daftar & membalas, siswa menerima balasan', async (t) => {
  const { call, s, h, op, exit } = await setup(t);
  await exit(); await exit(); await exit();

  const sent = await call('POST', '/api/ujian/chat', { sessionId: s.sessionId, body: 'Maaf pak, tadi saya menyalin soal esai' }, h);
  assert.equal(sent.status, 200);

  const list = await call('GET', '/api/operator/chats', null, op).then(r => r.json());
  const row = list.chats.find(c => c.session_id === s.sessionId);
  assert.ok(row, 'siswa terkunci muncul di daftar');
  assert.equal(row.exit_locked, 1);
  assert.equal(row.unread, 1);
  assert.match(row.last_message, /menyalin soal esai/);
  assert.ok(row.full_name && row.room !== undefined && row.subject);
  assert.equal(list.unreadTotal, 1);
  assert.equal(list.lockedTotal, 1);

  const thread = await call('GET', `/api/operator/chats/${s.sessionId}`, null, op).then(r => r.json());
  // Pesan sistem "Ujian terkunci ..." di awal, lalu pesan siswa
  assert.deepEqual(thread.messages.map(m => m.sender), ['SYSTEM', 'STUDENT']);
  assert.match(thread.messages[0].body, /terkunci/);
  const after = await call('GET', '/api/operator/chats', null, op).then(r => r.json());
  assert.equal(after.chats.find(c => c.session_id === s.sessionId).unread, 0, 'dibuka = sudah dibaca');

  const reply = await call('POST', `/api/operator/chats/${s.sessionId}`, { body: 'Baik, jangan diulangi ya.' }, op);
  assert.equal(reply.status, 200);
  const mine = await call('GET', `/api/ujian/chat?sessionId=${s.sessionId}`, null, h).then(r => r.json());
  assert.deepEqual(mine.messages.map(m => m.sender), ['SYSTEM', 'STUDENT', 'OPERATOR']);
  assert.equal(mine.messages[2].body, 'Baik, jangan diulangi ya.');
});

test('operator membuka kunci dari chat: langsung lanjut tanpa token; keluar lagi langsung terkunci', async (t) => {
  const { call, s, h, op, exit, sess } = await setup(t);
  await exit(); await exit(); await exit();
  const un = await call('POST', `/api/operator/chats/${s.sessionId}/unlock`, null, op);
  assert.equal(un.status, 200);
  assert.equal(sess().status, 'WORKING');
  assert.equal(sess().exit_locked, 0);
  assert.equal(sess().need_token_reverify, 0);
  const msgs = await call('GET', `/api/ujian/chat?sessionId=${s.sessionId}`, null, h).then(r => r.json());
  assert.ok(msgs.messages.some(m => m.sender === 'SYSTEM' && /dibuka/i.test(m.body)));

  const again = await exit();
  assert.equal(again.status, 'LOCKED', 'keluar ke-4 langsung terkunci lagi');
  assert.equal(sess().exit_locked, 1);
});

test('pengawas juga bisa membuka kunci; tanda kunci-3-kali ikut hilang', async (t) => {
  const { call, s, exit, sess, staff, db } = await setup(t);
  await exit(); await exit(); await exit();
  const room = db.prepare('SELECT room FROM students WHERE id = ?').get(sess().student_id).room;
  const pw = db.prepare("SELECT * FROM users WHERE role = 'pengawas' LIMIT 1").get();
  db.prepare('UPDATE users SET room = ? WHERE id = ?').run(room, pw.id);
  const pg = await staff(pw.username, 'pengawas123', 'pengawas');
  const res = await call('POST', `/api/pengawas/unlock/${s.sessionId}`, null, pg);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(sess().status, 'WORKING');
  assert.equal(sess().exit_locked, 0);
});

test('chat: token sesi wajib, pesan kosong/terlalu panjang ditolak, hanya operator yang membaca semua chat', async (t) => {
  const { call, s, h, login, other, staff } = await setup(t);
  assert.equal((await call('POST', '/api/ujian/chat', { sessionId: s.sessionId, body: 'halo' })).status, 401);
  const o = await login(other);
  assert.equal((await call('GET', `/api/ujian/chat?sessionId=${s.sessionId}`, null, { 'X-Session-Token': o.sessionToken })).status, 401);
  assert.equal((await call('POST', '/api/ujian/chat', { sessionId: s.sessionId, body: '   ' }, h)).status, 400);
  assert.equal((await call('POST', '/api/ujian/chat', { sessionId: s.sessionId, body: 'x'.repeat(501) }, h)).status, 400);
  const guru = await staff('guru', 'guru123', 'guru');
  assert.equal((await call('GET', '/api/operator/chats', null, guru)).status, 403);
});

const ujian = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');
const operator = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');

test('layar ujian: popup kunci berisi chat; peringatan menyebut sisa kesempatan; popup hilang setelah dibuka', () => {
  assert.match(ujian, /id="exitLockOverlay"/);
  assert.match(ujian, /id="lockChatList"/);
  assert.match(ujian, /id="lockChatInput"/);
  assert.match(ujian, /function sendLockChat\(/);
  assert.match(ujian, /\/api\/ujian\/chat/);
  assert.match(ujian, /exits_left/);
  const poll = ujian.slice(ujian.indexOf('async function checkSessionStatusOnServer('), ujian.indexOf('async function checkSessionStatusOnServer(') + 1400);
  assert.match(poll, /hideExitLock\(\)/, 'sesi kembali Mengerjakan menutup popup kunci');
});

test('panel operator: menu Siswa terkunci dengan angka, chat, tombol Buka kunci, dan notifikasi', () => {
  assert.match(operator, /switchTab\('tab-chats', this\)/);
  assert.match(operator, /id="chatNavBadge"/);
  assert.match(operator, /id="tab-chats"/);
  assert.match(operator, /function openChatThread\(/);
  assert.match(operator, /function sendOperatorChat\(/);
  assert.match(operator, /\/api\/operator\/chats\/\$\{[^}]+\}\/unlock/);
  assert.match(operator, /function notifyNewChat\(/);
  assert.match(operator, /setInterval\(pollChats/);
});
