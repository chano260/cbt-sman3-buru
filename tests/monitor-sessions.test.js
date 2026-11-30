// Pantauan langsung (panel operator): siswa dikelompokkan per sesi (tanggal + sesi) dengan tab sesi,
// dan ada kotak cari nama / nomor peserta / NISN yang berlaku di semua sesi.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');

function load(names) {
  const src = names.map(n => {
    const a = html.indexOf(`function ${n}(`);
    assert.ok(a > 0, `${n} ada`);
    return html.slice(a, html.indexOf('\n    }\n', a) + 6);
  }).join('\n');
  return new Function(`${src}; return { ${names.join(', ')} };`)();
}

const exams = {
  1: { id: 1, subject: 'Matematika', exam_date: '2026-11-30', session_name: 'Sesi 1', start_time: '07:30 WIT', is_active: 0 },
  2: { id: 2, subject: 'Kimia', exam_date: '2026-11-30', session_name: 'Sesi 1', start_time: '07:30 WIT', is_active: 0 },
  3: { id: 3, subject: 'Sejarah', exam_date: '2026-11-30', session_name: 'Sesi 3', start_time: '11:30 WIT', is_active: 1 },
  4: { id: 4, subject: 'Fisika', exam_date: '2026-11-28', session_name: 'Sesi 2', start_time: '09:30 WIT', is_active: 0 }
};
const row = (id, exam_id, status, name) => ({ session_id: id, exam_id, status, full_name: name, exam_number: `26-${id}`, nisn: `00${id}` });
const rows = [row(1, 1, 'FINISHED', 'Ahmad'), row(2, 2, 'WORKING', 'Budi'), row(3, 3, 'WORKING', 'Citra'), row(4, 3, 'LOCKED', 'Dewi'), row(5, 4, 'FINISHED', 'Eka')];

test('pengelompokan per sesi: hari ini dulu (urut sesi), lalu tanggal sebelumnya; ringkasan status & mapel', () => {
  const { groupMonitoringBySession } = load(['groupMonitoringBySession']);
  const groups = groupMonitoringBySession(rows, exams, '2026-11-30');
  assert.deepEqual(groups.map(g => g.key), ['2026-11-30|Sesi 1', '2026-11-30|Sesi 3', '2026-11-28|Sesi 2']);
  const s1 = groups[0];
  assert.equal(s1.isToday, true);
  assert.deepEqual(s1.subjects, ['Kimia', 'Matematika']);
  assert.deepEqual(s1.times, ['07:30 WIT']);
  assert.equal(s1.rows.length, 2);
  assert.deepEqual({ w: s1.working, f: s1.finished, l: s1.locked }, { w: 1, f: 1, l: 0 });
  assert.equal(groups[1].active, true, 'Sesi 3 sedang aktif');
  assert.equal(groups[1].locked, 1);
});

test('tab bawaan: sesi yang sedang aktif hari ini', () => {
  const { groupMonitoringBySession, defaultMonitorSession } = load(['groupMonitoringBySession', 'defaultMonitorSession']);
  const groups = groupMonitoringBySession(rows, exams, '2026-11-30');
  assert.equal(defaultMonitorSession(groups), '2026-11-30|Sesi 3');
  const noActive = groupMonitoringBySession(rows, { ...exams, 3: { ...exams[3], is_active: 0 } }, '2026-11-30');
  assert.equal(defaultMonitorSession(noActive), '2026-11-30|Sesi 3', 'tanpa sesi aktif: sesi terakhir hari ini');
  assert.equal(defaultMonitorSession([]), 'ALL');
});

test('cari: nama, nomor peserta, atau NISN; tanpa beda huruf besar/kecil; semua kata harus cocok', () => {
  const { matchMonitorSearch } = load(['matchMonitorSearch']);
  const r = { full_name: 'Muhamad Fadil', exam_number: '2611001173', nisn: '0091234' };
  assert.equal(matchMonitorSearch(r, 'fadil'), true);
  assert.equal(matchMonitorSearch(r, 'MUHAMAD fad'), true);
  assert.equal(matchMonitorSearch(r, '1173'), true);
  assert.equal(matchMonitorSearch(r, '0091234'), true);
  assert.equal(matchMonitorSearch(r, 'agung'), false);
  assert.equal(matchMonitorSearch(r, ''), true);
});

test('tampilan: tab sesi, kotak cari, judul kelompok per sesi', () => {
  const card = html.slice(html.indexOf('Pantauan langsung seluruh ruang'), html.indexOf('id="monitoringBody"'));
  assert.match(card, /id="monSessionTabs"/);
  assert.match(card, /id="monSearch"[^>]*oninput="renderMonitoringTable\(\)"/);
  const fn = html.slice(html.indexOf('function renderMonitoringTable('), html.indexOf('function loginDonutSvg('));
  assert.match(fn, /groupMonitoringBySession\(/);
  assert.match(fn, /matchMonitorSearch\(/);
  assert.match(fn, /class="mon-group-row"/);
  assert.match(html, /function selectMonitorSession\(/);
});

test('server: siswa yang ikut beberapa sesi hari ini muncul di setiap sesinya', async (t) => {
  const { initDb } = require('../src/db');
  const { createApp } = require('../src/app');
  const { schoolToday } = require('../src/schoolDate');
  const db = initDb(':memory:');
  const server = createApp(db, { enforceDefaultPasswordChange: false }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const today = schoolToday();
  const st = db.prepare('SELECT * FROM students LIMIT 1').get();
  const ins = db.prepare(`INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, is_active, is_scheduled)
    VALUES (?, ?, ?, ?, '07:30 WIT', ?, 90, ?, 0, 1)`);
  const e1 = ins.run('A', 'Matematika', st.class_name, today, 'Sesi 1', 'MTK01').lastInsertRowid;
  const e2 = ins.run('B', 'Sejarah', st.class_name, today, 'Sesi 3', 'SEJ01').lastInsertRowid;
  const sess = db.prepare(`INSERT INTO exam_sessions (exam_id, student_id, status, current_question_number, last_activity_at, violation_count, started_at)
    VALUES (?, ?, ?, 1, ?, 0, ?)`);
  const now = new Date().toISOString();
  sess.run(e1, st.id, 'FINISHED', now, now);
  sess.run(e2, st.id, 'WORKING', now, now);
  const login = await fetch(`${base}/api/staff/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'operator', password: 'admin123', role: 'operator' }) }).then(r => r.json());
  const ov = await fetch(`${base}/api/operator/overview`, { headers: { Authorization: `Bearer ${login.staffToken}` } }).then(r => r.json());
  const mine = ov.monitoring.filter(m => m.student_id === st.id).map(m => m.exam_id).sort();
  assert.deepEqual(mine, [Number(e1), Number(e2)].sort());
});
