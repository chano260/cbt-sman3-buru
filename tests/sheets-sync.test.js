const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

test('Google Sheets webhook config validates URL and syncs per-subject PG scores cleanly', async (t) => {
  const received = [];
  const mockWebhook = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(resolve => mockWebhook.listen(0, '127.0.0.1', resolve));
  t.after(() => mockWebhook.close());
  const webhookUrl = `http://127.0.0.1:${mockWebhook.address().port}/exec`;

  const db = initDb(':memory:');
  const app = createApp(db, { enforceDefaultPasswordChange: false, allowLocalWebhookForTest: true });
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = await fetch(`${base}/api/staff/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'operator', password: 'admin123', role: 'operator' })
  }).then(r => r.json());
  const auth = { Authorization: `Bearer ${login.staffToken}`, 'Content-Type': 'application/json' };

  // 1. Tolak URL sembarangan (anti-SSRF)
  const bad = await fetch(`${base}/api/operator/sheets-config`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ url: 'https://evil.example.com/steal', autoSync: true })
  });
  assert.equal(bad.status, 400);

  // 2. Simpan webhook valid
  const okCfg = await fetch(`${base}/api/operator/sheets-config`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ url: webhookUrl, autoSync: true })
  });
  assert.equal(okCfg.status, 200);

  // 3. Buat sesi selesai + jawaban benar untuk 1 siswa
  const now = new Date().toISOString();
  const st = db.prepare('SELECT id, full_name FROM students ORDER BY id ASC LIMIT 1').get();
  const exam = db.prepare('SELECT id, subject FROM exams ORDER BY id ASC LIMIT 1').get();
  const q = db.prepare("SELECT id, answer_key FROM questions WHERE exam_id = ? AND type = 'PG' LIMIT 1").get(exam.id);
  const sessId = db.prepare("INSERT INTO exam_sessions (student_id, exam_id, status, started_at, finished_at, last_activity_at) VALUES (?, ?, 'FINISHED', ?, ?, ?)")
    .run(st.id, exam.id, now, now, now).lastInsertRowid;
  db.prepare('INSERT INTO answers (session_id, question_id, chosen_option, updated_at) VALUES (?, ?, ?, ?)')
    .run(sessId, q.id, q.answer_key, now);

  // 4. Sinkronkan ke mock Google Sheets webhook
  const syncRes = await fetch(`${base}/api/operator/sheets-sync`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ examId: exam.id })
  });
  assert.equal(syncRes.status, 200);
  const syncJson = await syncRes.json();
  assert.equal(syncJson.syncedSheets, 1);
  assert.equal(syncJson.totalRows, 1);

  assert.equal(received.length, 1);
  assert.equal(received[0].school, 'SMA Negeri 3 Buru');
  assert.equal(received[0].sheets.length, 1);
  assert.equal(received[0].sheets[0].rows[0][10], 'Sumber');
  assert.equal(received[0].sheets[0].rows[1][3], st.full_name);
  assert.equal(received[0].sheets[0].rows[1][10], 'Aplikasi CBT');
});
