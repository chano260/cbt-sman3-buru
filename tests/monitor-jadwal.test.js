// Portal monitor CBT (halaman awal): jadwal tampil seperti di panel operator — satu blok per tanggal berisi
// kartu sesi (jam mulai + daftar mapel), tanggal lewat disembunyikan — tanpa tombol aktifkan dan tanpa token.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');
const { schoolToday } = require('../src/schoolDate');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('API jadwal publik mengirim tanggal hari ini (jam sekolah)', async (t) => {
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const body = await fetch(`http://127.0.0.1:${server.address().port}/api/jadwal-ujian`).then(r => r.json());
  assert.equal(body.today, schoolToday());
});

function loadGrouping() {
  const a = html.indexOf('function groupJadwalByDate(');
  assert.ok(a > 0, 'groupJadwalByDate ada');
  const end = html.indexOf('\n    }\n', a) + 6;
  return new Function(`${html.slice(a, end)}; return groupJadwalByDate;`)();
}

test('pengelompokan: tanggal → sesi (urut) → mapel; jam mulai per sesi; tanggal lewat dipisah, terbaru dulu', () => {
  const group = loadGrouping();
  const j = (id, date, session, time, active = 0) => ({ id, exam_date: date, session_name: session, start_time: time, is_active: active, subject: `M${id}` });
  const { upcoming, past } = group([
    j(1, '2026-12-07', 'Sesi 2', '10:00 WIT'), j(2, '2026-12-07', 'Sesi 1', '07:30 WIT', 1), j(3, '2026-12-07', 'Sesi 1', '07:30 WIT'),
    j(4, '2026-12-08', 'Sesi 1', '07:30 WIT'), j(5, '2026-12-05', 'Sesi 1', '07:30 WIT'), j(6, '2026-12-04', 'Sesi 3', '13:00 WIT')
  ], '2026-12-07');
  assert.deepEqual(upcoming.map(d => d.date), ['2026-12-07', '2026-12-08']);
  assert.equal(upcoming[0].isToday, true);
  assert.deepEqual(upcoming[0].sessions.map(s => s.session), ['Sesi 1', 'Sesi 2']);
  assert.deepEqual(upcoming[0].sessions[0].items.map(i => i.id), [2, 3]);
  assert.deepEqual(upcoming[0].sessions[0].times, ['07:30 WIT']);
  assert.equal(upcoming[0].sessions[0].active, 1);
  assert.equal(upcoming[0].total, 3);
  assert.deepEqual(past.map(d => d.date), ['2026-12-05', '2026-12-04']);
});

test('tampilan: blok tanggal, kartu sesi, tanggal sebelumnya tertutup; tanpa tombol aktifkan / token', () => {
  const fn = html.slice(html.indexOf('async function loadJadwal('), html.indexOf('function showBerandaView('));
  assert.match(fn, /groupJadwalByDate\(jadwal, today/);
  assert.match(fn, /class="jd-day/);
  assert.match(fn, /class="jd-session/);
  assert.match(fn, /<details class="jd-past"/);
  assert.match(fn, /Tanggal sebelumnya/);
  assert.match(fn, /Hari ini/);
  assert.doesNotMatch(fn, /Aktifkan|activate|token/i);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.jd-sessions\s*\{[^}]*grid-template-columns/);
});
