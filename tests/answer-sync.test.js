// Jawaban yang dipilih siswa harus benar-benar tersimpan: dicoba ulang saat jaringan putus / server sibuk,
// tidak tertimpa jawaban lama yang datang terlambat, dikirim ulang setelah kunci/token beres, dan
// ujian tidak dikumpulkan selagi masih ada jawaban yang belum tersimpan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAnswerSync } = require('../public/answer-sync');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

// Penjadwal palsu: jalankan timer secara manual
function fakeTimers() {
  const q = [];
  return {
    setTimeout: (fn, ms) => { q.push({ fn, ms }); return q.length; },
    clearTimeout: () => {},
    runAll: async () => { while (q.length) { const t = q.shift(); t.fn(); await new Promise(r => setImmediate(r)); } },
    pending: () => q.length
  };
}
const tick = () => new Promise(r => setImmediate(r));

test('jaringan putus: jawaban tetap menunggu lalu dikirim ulang sampai tersimpan', async () => {
  const timers = fakeTimers();
  let fail = 2;
  const sent = [];
  const states = [];
  const sync = createAnswerSync({
    send: async (body) => { sent.push(body); if (fail-- > 0) throw new TypeError('Failed to fetch'); return { status: 200, data: { saved: true } }; },
    timers, onState: (s) => states.push(s.pending)
  });
  sync.save(11, 'B');
  await tick();
  assert.equal(sync.pendingCount(), 1, 'belum tersimpan setelah gagal');
  await timers.runAll();
  assert.equal(sync.pendingCount(), 0, 'tersimpan setelah dicoba ulang');
  assert.equal(sent.length, 3);
  assert.ok(sent.every(b => b.questionId === 11 && b.chosenOption === 'B'));
  assert.equal(states[states.length - 1], 0);
});

test('server sibuk (5xx) juga dicoba ulang', async () => {
  const timers = fakeTimers();
  let n = 0;
  const sync = createAnswerSync({ send: async () => (++n === 1 ? { status: 503, data: {} } : { status: 200, data: { saved: true } }), timers });
  sync.save(5, 'A');
  await tick();
  assert.equal(sync.pendingCount(), 1);
  await timers.runAll();
  assert.equal(sync.pendingCount(), 0);
});

test('ganti jawaban cepat: yang dikirim selalu pilihan terakhir dengan nomor urut naik', async () => {
  const timers = fakeTimers();
  const sent = [];
  let release;
  const gate = new Promise(r => { release = r; });
  const sync = createAnswerSync({
    send: async (body) => { sent.push(body); if (sent.length === 1) await gate; return { status: 200, data: { saved: true } }; },
    timers
  });
  sync.save(7, 'A');
  sync.save(7, 'B'); // A masih dalam perjalanan
  sync.save(7, 'C');
  release();
  await tick(); await tick(); await tick();
  await timers.runAll();
  assert.equal(sync.pendingCount(), 0);
  assert.equal(sent[sent.length - 1].chosenOption, 'C');
  assert.ok(sent[sent.length - 1].clientSeq > sent[0].clientSeq);
  assert.ok(sent.length <= 2, 'pilihan di tengah (B) tidak perlu dikirim');
});

test('terkunci / perlu token: jawaban ditahan, dikirim lagi setelah resume()', async () => {
  const timers = fakeTimers();
  let blocked = true;
  const events = [];
  const sync = createAnswerSync({
    send: async () => (blocked ? { status: 423, data: { status: 'LOCKED' } } : { status: 200, data: { saved: true } }),
    timers, onBlocked: (code) => events.push(code)
  });
  sync.save(3, 'D');
  await tick();
  assert.deepEqual(events, [423]);
  assert.equal(sync.pendingCount(), 1);
  assert.equal(timers.pending(), 0, 'tidak terus mencoba selama terkunci');
  blocked = false;
  sync.resume();
  await tick(); await tick();
  assert.equal(sync.pendingCount(), 0);
});

test('flush() sebelum mengumpulkan: menunggu semua terkirim, melaporkan sisa yang gagal', async () => {
  const timers = fakeTimers();
  let ok = false;
  const sync = createAnswerSync({ send: async () => { if (!ok) throw new TypeError('offline'); return { status: 200, data: {} }; }, timers });
  sync.save(1, 'A'); sync.save(2, 'B');
  assert.equal(await sync.flush(), 2, 'dua jawaban belum tersimpan');
  ok = true;
  assert.equal(await sync.flush(), 0);
});

// ---------------- server: jawaban lama yang datang terlambat tidak menimpa jawaban baru
async function setup(t) {
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const exam = db.prepare('SELECT * FROM exams WHERE is_active = 1 LIMIT 1').get();
  const st = db.prepare('SELECT * FROM students LIMIT 1').get();
  const login = await fetch(`${base}/api/ujian/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ exam_number: st.exam_number, password: st.password, token: exam.token })
  }).then(r => r.json());
  const answer = (body) => fetch(`${base}/api/ujian/answer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': login.sessionToken },
    body: JSON.stringify({ sessionId: login.sessionId, ...body })
  });
  const pg = db.prepare("SELECT * FROM questions WHERE exam_id = ? AND type = 'PG' ORDER BY number LIMIT 1").get(exam.id);
  const stored = () => db.prepare('SELECT chosen_option FROM answers WHERE session_id = ? AND question_id = ?').get(login.sessionId, pg.id);
  return { answer, pg, stored };
}

test('server: kiriman lama (nomor urut lebih kecil) yang tiba terlambat diabaikan', async (t) => {
  const { answer, pg, stored } = await setup(t);
  assert.equal((await answer({ questionId: pg.id, chosenOption: 'B', clientSeq: 2 })).status, 200);
  const late = await answer({ questionId: pg.id, chosenOption: 'A', clientSeq: 1 });
  assert.equal(late.status, 200);
  const body = await late.json();
  assert.equal(body.stale, true);
  assert.equal(body.chosenOption, 'B', 'server memberi tahu jawaban yang tersimpan');
  assert.equal(stored().chosen_option, 'B');
  assert.equal((await answer({ questionId: pg.id, chosenOption: 'C', clientSeq: 3 })).status, 200);
  assert.equal(stored().chosen_option, 'C');
});

test('server: tanpa nomor urut (aplikasi lama) tetap menyimpan seperti biasa', async (t) => {
  const { answer, pg, stored } = await setup(t);
  await answer({ questionId: pg.id, chosenOption: 'B', clientSeq: 5 });
  await answer({ questionId: pg.id, chosenOption: 'D' });
  assert.equal(stored().chosen_option, 'D');
});

// ---------------- layar ujian memakai antrean simpan
const ujian = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');

test('layar ujian: pilih jawaban lewat antrean simpan, ada penanda status, kumpulkan menunggu semua tersimpan', () => {
  assert.match(ujian, /<script src="\/answer-sync\.js"><\/script>/);
  const sel = ujian.slice(ujian.indexOf('async function selectPgAnswer('), ujian.indexOf('async function selectPgAnswer(') + 500);
  assert.match(sel, /answerSync\.save\(/);
  assert.doesNotMatch(sel, /fetch\('\/api\/ujian\/answer'/);
  assert.match(ujian, /id="saveStatus"/);
  const finish = ujian.slice(ujian.indexOf('async function executeSubmitFinish('), ujian.indexOf('function showFinishedScreen('));
  assert.ok(finish.indexOf('answerSync.flush()') > -1 && finish.indexOf('answerSync.flush()') < finish.indexOf("fetch('/api/ujian/finish'"));
  assert.match(ujian, /addEventListener\('online'/);
  // Memuat ulang sesi tidak menghapus pilihan yang belum terkirim
  const load = ujian.slice(ujian.indexOf('async function loadExamSession('), ujian.indexOf('async function loadExamSession(') + 3000);
  assert.match(load, /answers = \{ \.\.\.\(data\.answers \|\| \{\}\), \.\.\.answerSync\.pendingAnswers\(\) \};/);
});
