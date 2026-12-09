const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDb } = require('../src/db');
const { createApp } = require('../src/app');

async function setup(t, appOpts = {}) {
  const db = initDb(':memory:');
  db.prepare("INSERT INTO settings (key, value) VALUES ('auto_off_time', '') ON CONFLICT(key) DO UPDATE SET value = ''").run();
  const app = createApp(db, { enforceDefaultPasswordChange: false, defaultMinFinishMinutes: 15, ...appOpts });
  const server = app.listen(0);
  t.after(() => { server.close(); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };
  const staffHeaders = async (username, password, role) => {
    const { data } = await req('POST', '/api/staff/login', { username, password, role });
    return { Authorization: `Bearer ${data.staffToken}` };
  };
  const op = await staffHeaders('operator', 'admin123', 'operator');
  const pw = await staffHeaders('pengawas', 'pengawas123', 'pengawas');
  const exam = db.prepare('SELECT * FROM exams WHERE is_active = 1 LIMIT 1').get();
  const students = db.prepare("SELECT * FROM students WHERE class_name = 'XII IPA 1' ORDER BY id").all();
  return { db, req, op, pw, exam, students };
}

test('anti-cheat: minFinishMinutes memblokir selesai terlalu cepat lalu mengizinkan setelah batas waktu minimal atau waktu habis', async (t) => {
  const { db, req, op, exam, students } = await setup(t);
  db.prepare("DELETE FROM questions WHERE exam_id = ? AND type != 'PG'").run(exam.id);
  const st = students[0];

  // Pengaturan tidak valid ditolak
  const bad = await req('POST', '/api/operator/anti-cheat-config', { minFinishMinutes: 999, maxLateMinutes: 0 }, op);
  assert.equal(bad.status, 400);

  const login = await req('POST', '/api/ujian/login', {
    exam_number: st.exam_number, password: st.password, token: exam.token
  });
  assert.equal(login.status, 200);
  const sHeaders = { 'X-Session-Token': login.data.sessionToken };

  // Baru mulai (< 15 menit): tidak boleh finish
  const early = await req('POST', '/api/ujian/finish', { sessionId: login.data.sessionId }, sHeaders);
  assert.equal(early.status, 400);
  assert.equal(early.data.code, 'TOO_EARLY_FINISH');
  assert.ok(early.data.min_finish_seconds >= 900);
  assert.ok(early.data.wait_seconds > 0);

  // Mundurkan started_at 16 menit ke belakang -> boleh finish
  const sixteenMinAgo = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  db.prepare('UPDATE exam_sessions SET started_at = ? WHERE id = ?').run(sixteenMinAgo, login.data.sessionId);
  const okFinish = await req('POST', '/api/ujian/finish', { sessionId: login.data.sessionId }, sHeaders);
  assert.equal(okFinish.status, 200);
  assert.equal(okFinish.data.status, 'FINISHED');

  // Jika waktu ujian sudah habis total (deadline lewat), tetap boleh finish walau minFinishMinutes lebih besar
  const st2 = students[1];
  const updCfg = await req('POST', '/api/operator/anti-cheat-config', { minFinishMinutes: 45, maxLateMinutes: 0 }, op);
  assert.equal(updCfg.status, 200);
  assert.equal(updCfg.data.minFinishMinutes, 45);
  const login2 = await req('POST', '/api/ujian/login', {
    exam_number: st2.exam_number, password: st2.password, token: exam.token
  });
  assert.equal(login2.status, 200);
  const expiredDeadline = new Date(Date.now() - 5000).toISOString();
  db.prepare('UPDATE exam_sessions SET deadline_at = ? WHERE id = ?').run(expiredDeadline, login2.data.sessionId);
  const expiredFinish = await req('POST', '/api/ujian/finish', { sessionId: login2.data.sessionId }, {
    'X-Session-Token': login2.data.sessionToken
  });
  assert.equal(expiredFinish.status, 200);
});

test('anti-cheat: tutup pintu sesi dan batas telat memblokir login baru tetapi mengizinkan sesi WORKING melanjutkan', async (t) => {
  const { db, req, op, exam, students } = await setup(t);
  const [stWorking, stBlockedLogin, stBlockedDirect] = students;

  // stWorking masuk sebelum pintu ditutup
  const workingRes = await req('POST', '/api/ujian/login', {
    exam_number: stWorking.exam_number, password: stWorking.password, token: exam.token
  });
  assert.equal(workingRes.status, 200);

  // Operator menutup pintu masuk sesi
  const closeRes = await req('POST', '/api/operator/sessions/toggle-entry', {
    exam_date: exam.exam_date, session_name: exam.session_name, closed: true
  }, op);
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.data.closed, true);

  // Siswa baru lewat login maupun start-direct ditolak 403 ENTRY_CLOSED
  const blockedLogin = await req('POST', '/api/ujian/login', {
    exam_number: stBlockedLogin.exam_number, password: stBlockedLogin.password, token: exam.token
  });
  assert.equal(blockedLogin.status, 403);
  assert.equal(blockedLogin.data.code, 'ENTRY_CLOSED');

  const blockedDirect = await req('POST', '/api/ujian/start-direct', {
    studentId: stBlockedDirect.id, nisnLast4: stBlockedDirect.nisn.slice(-4)
  });
  assert.equal(blockedDirect.status, 403);
  assert.equal(blockedDirect.data.code, 'ENTRY_CLOSED');

  // Siswa yang sudah berstatus WORKING tetap bisa login/lanjut kembali
  const resumeRes = await req('POST', '/api/ujian/login', {
    exam_number: stWorking.exam_number, password: stWorking.password, token: exam.token
  });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.data.sessionId, workingRes.data.sessionId);

  // Buka kembali pintu masuk, lalu uji batas keterlambatan (maxLateMinutes = 10)
  await req('POST', '/api/operator/sessions/toggle-entry', {
    exam_date: exam.exam_date, session_name: exam.session_name, closed: false
  }, op);
  await req('POST', '/api/operator/anti-cheat-config', { minFinishMinutes: 15, maxLateMinutes: 10 }, op);

  // Simulasikan ujian sudah diaktifkan dan terjadwal mulai 25 menit lalu
  const past = new Date(Date.now() - 25 * 60 * 1000).toISOString();
  db.prepare('UPDATE exams SET activated_at = ?, start_time = ? WHERE id = ?').run(past, '00:00 WIT', exam.id);
  const lateRes = await req('POST', '/api/ujian/login', {
    exam_number: stBlockedLogin.exam_number, password: stBlockedLogin.password, token: exam.token
  });
  assert.equal(lateRes.status, 403);
  assert.equal(lateRes.data.code, 'ENTRY_CLOSED');
});

test('anti-cheat: overview operator & ruang pengawas menandai selesai cepat dan masuk telat', async (t) => {
  const { db, req, op, pw, exam, students } = await setup(t);
  const st = students[0];

  const login = await req('POST', '/api/ujian/login', {
    exam_number: st.exam_number, password: st.password, token: exam.token
  });
  assert.equal(login.status, 200);

  // Tandai ujian sudah dimulai 20 menit lalu, lalu siswa menyelesaikan sesi hanya dalam 4 menit
  const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const fourMinAgo = new Date(Date.now() - 4 * 60 * 1000).toISOString();
  db.prepare('UPDATE exams SET activated_at = ?, start_time = ? WHERE id = ?').run(twentyMinAgo, '00:00 WIT', exam.id);
  db.prepare("UPDATE exam_sessions SET started_at = ?, finished_at = ?, status = 'FINISHED', finish_reason = 'SUBMIT' WHERE id = ?")
    .run(fourMinAgo, new Date().toISOString(), login.data.sessionId);

  const ov = await req('GET', '/api/operator/overview', undefined, op);
  assert.equal(ov.status, 200);
  assert.equal(ov.data.antiCheat.minFinishMinutes, 15);
  const monRow = ov.data.monitoring.find(r => r.session_id === login.data.sessionId);
  assert.ok(monRow);
  assert.ok(monRow.duration_used_seconds >= 230 && monRow.duration_used_seconds <= 260);
  assert.equal(monRow.is_fast_finish, true);
  assert.equal(monRow.is_late_entry, true);
  assert.ok(monRow.late_minutes >= 15);

  const room = await req('GET', `/api/pengawas/room?examId=${exam.id}`, undefined, pw);
  assert.equal(room.status, 200);
  const pwRow = room.data.students.find(r => r.student_id === st.id);
  assert.ok(pwRow);
  assert.equal(pwRow.is_fast_finish, true);
  assert.equal(pwRow.is_late_entry, true);
  assert.ok(pwRow.late_minutes >= 15);

  // Siswa kedua masuk saat ujian sudah lewat 20 menit -> respons login ikut menandai is_late_entry
  const stLate = students[1];
  const lateLogin = await req('POST', '/api/ujian/login', {
    exam_number: stLate.exam_number, password: stLate.password, token: exam.token
  });
  assert.equal(lateLogin.status, 200);
  assert.equal(lateLogin.data.is_late_entry, true);
  assert.ok(lateLogin.data.late_minutes >= 19);
});

test('anti-cheat: ujian.html, operator.html, dan pengawas.html menyertakan pop-up masuk telat, acak opsi PG, dan hitung mundur waktu minimal', () => {
  const ujianHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');
  const opHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');
  const pwHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'pengawas.html'), 'utf8');
  assert.match(ujianHtml, /canShuffleOpts/);
  assert.match(ujianHtml, /orderedOpts/);
  assert.match(ujianHtml, /minFinishWaitRemaining/);
  assert.match(ujianHtml, /maybePopupLateEntry/);
  assert.match(ujianHtml, /maybePopupEntryBlocked/);
  assert.match(opHtml, /alertNewLateEntries/);
  assert.match(opHtml, /monAlertFilter/);
  assert.match(opHtml, /monAnomalyBar/);
  assert.match(opHtml, /downloadAnomalyCsv/);
  assert.match(opHtml, /REKAP_INDIKASI/);
  assert.match(opHtml, /printAnomalyReport/);
  assert.match(opHtml, /retakeSession/);
  assert.match(pwHtml, /cbt_pw_late_alerted/);
  assert.match(pwHtml, /pwAlertFilter/);
});

test('ujian ulang per siswa: menghapus sesi & jawaban siswa terpilih saja tanpa mengganggu siswa lain', async (t) => {
  const { db, req, op, pw, exam, students } = await setup(t);
  db.prepare("DELETE FROM questions WHERE exam_id = ? AND type != 'PG'").run(exam.id);
  const q1 = db.prepare("SELECT id FROM questions WHERE exam_id = ? AND type = 'PG' LIMIT 1").get(exam.id);
  const [stRetake, stKeep] = students;

  // Kedua siswa login, menjawab, lalu selesai
  const l1 = await req('POST', '/api/ujian/login', { exam_number: stRetake.exam_number, password: stRetake.password, token: exam.token });
  const l2 = await req('POST', '/api/ujian/login', { exam_number: stKeep.exam_number, password: stKeep.password, token: exam.token });
  assert.equal(l1.status, 200);
  assert.equal(l2.status, 200);

  await req('POST', '/api/ujian/answer', { sessionId: l1.data.sessionId, questionId: q1.id, chosenOption: 'A' }, { 'X-Session-Token': l1.data.sessionToken });
  await req('POST', '/api/ujian/answer', { sessionId: l2.data.sessionId, questionId: q1.id, chosenOption: 'B' }, { 'X-Session-Token': l2.data.sessionToken });
  const past = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  db.prepare("UPDATE exam_sessions SET started_at = ?, finished_at = ?, status = 'FINISHED', finish_reason = 'SUBMIT' WHERE id IN (?, ?)").run(past, new Date().toISOString(), l1.data.sessionId, l2.data.sessionId);

  // Pengawas tidak boleh memanggil retake (khusus operator)
  const forbidden = await req('POST', `/api/operator/sessions/${l1.data.sessionId}/retake`, {}, pw);
  assert.equal(forbidden.status, 403);

  // Operator klik Ujian Ulang untuk stRetake saja
  const ret = await req('POST', `/api/operator/sessions/${l1.data.sessionId}/retake`, {}, op);
  assert.equal(ret.status, 200);
  assert.equal(ret.data.ok, true);

  // Sesi stKeep tetap FINISHED dengan jawabannya utuh
  const keepSess = db.prepare('SELECT status FROM exam_sessions WHERE id = ?').get(l2.data.sessionId);
  assert.equal(keepSess.status, 'FINISHED');
  const keepAns = db.prepare('SELECT chosen_option FROM answers WHERE session_id = ?').get(l2.data.sessionId);
  assert.equal(keepAns.chosen_option, 'B');

  // stRetake bisa login ulang dari awal dengan sesi baru
  const relogin = await req('POST', '/api/ujian/login', { exam_number: stRetake.exam_number, password: stRetake.password, token: exam.token });
  assert.equal(relogin.status, 200);
  assert.notEqual(relogin.data.sessionId, l1.data.sessionId);
  assert.equal(relogin.data.status, 'WORKING');
});

test('rekap nilai akhir: tersembunyi secara bawaan dan tampil per tingkat kelas (mis. XI & XII) saat diaktifkan operator', async (t) => {
  const { db, req, op, exam, students } = await setup(t, { defaultMinFinishMinutes: 0 });
  db.prepare("DELETE FROM questions WHERE exam_id = ? AND type != 'PG'").run(exam.id);
  const st = students[0]; // kelas XII IPA 1
  const q1 = db.prepare("SELECT id, answer_key FROM questions WHERE exam_id = ? AND type = 'PG' ORDER BY number ASC LIMIT 1").get(exam.id);

  // Buat satu ujian lama yang sudah selesai milik siswa yang sama agar muncul 2 mapel berurutan
  const oldExamId = Number(db.prepare(`
    INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, is_active, is_scheduled)
    VALUES ('PAS', 'Matematika', 'XII IPA 1', '2026-11-30', '07:30 WIT', 'Sesi 1', 90, 'OLD01', 0, 1)
  `).run().lastInsertRowid);
  const oldQId = Number(db.prepare(`
    INSERT INTO questions (exam_id, number, type, question_text, option_a, option_b, option_c, option_d, option_e, answer_key)
    VALUES (?, 1, 'PG', '1+1=?', '1', '2', '3', '4', '5', 'B')
  `).run(oldExamId).lastInsertRowid);
  const oldSessId = Number(db.prepare(`
    INSERT INTO exam_sessions (exam_id, student_id, status, started_at, finished_at, finish_reason)
    VALUES (?, ?, 'FINISHED', '2026-11-30T00:00:00.000Z', '2026-11-30T01:00:00.000Z', 'SUBMIT')
  `).run(oldExamId, st.id).lastInsertRowid);
  db.prepare("INSERT INTO answers (session_id, question_id, chosen_option, updated_at) VALUES (?, ?, 'B', '2026-11-30T00:30:00.000Z')").run(oldSessId, oldQId);

  // Login & jawab 1 soal benar pada ujian aktif saat ini
  const login = await req('POST', '/api/ujian/login', { exam_number: st.exam_number, password: st.password, token: exam.token });
  assert.equal(login.status, 200);
  await req('POST', '/api/ujian/answer', { sessionId: login.data.sessionId, questionId: q1.id, chosenOption: q1.answer_key }, { 'X-Session-Token': login.data.sessionToken });

  // Bawaan (belum diaktifkan): finish TIDAK membocorkan final_scores
  const finHidden = await req('POST', '/api/ujian/finish', { sessionId: login.data.sessionId }, { 'X-Session-Token': login.data.sessionToken });
  assert.equal(finHidden.status, 200);
  assert.equal(finHidden.data.final_scores, undefined);

  // Operator aktifkan hanya untuk kelas X -> siswa XII tetap tidak mendapat final_scores
  const cfgX = await req('POST', '/api/operator/final-scores-config', { grades: ['X'] }, op);
  assert.equal(cfgX.status, 200);
  const finOnlyX = await req('POST', '/api/ujian/finish', { sessionId: login.data.sessionId }, { 'X-Session-Token': login.data.sessionToken });
  assert.equal(finOnlyX.data.final_scores, undefined);

  // Operator aktifkan untuk XI & XII -> siswa XII mendapat seluruh rekap nilai dari pertama sampai terakhir
  const cfgXiXii = await req('POST', '/api/operator/final-scores-config', { grades: ['XI', 'XII'] }, op);
  assert.equal(cfgXiXii.status, 200);
  assert.deepEqual(cfgXiXii.data.grades, ['XI', 'XII']);
  const finShown = await req('POST', '/api/ujian/finish', { sessionId: login.data.sessionId }, { 'X-Session-Token': login.data.sessionToken });
  assert.equal(finShown.status, 200);
  assert.ok(Array.isArray(finShown.data.final_scores));
  assert.equal(finShown.data.final_scores.length, 2);
  assert.equal(finShown.data.final_scores[0].subject, 'Matematika');
  assert.equal(finShown.data.final_scores[0].score, 100);
  assert.equal(finShown.data.final_scores[1].subject, exam.subject);
  assert.ok(finShown.data.final_scores[1].score > 0);
});

test('sesi susulan: menyalin soal dari ujian lama ke Sesi Susulan hari ini dan bisa aktif bersamaan', async (t) => {
  const { db, req, op, exam, students } = await setup(t);
  const opHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'operator.html'), 'utf8');
  assert.match(opHtml, /createSusulanFromExam/);
  assert.match(opHtml, /modalSusulan/);
  assert.match(opHtml, /submitSusulanModal/);

  // Nonaktifkan ujian bawaan dan buat dua ujian lama dari tanggal lewat (2026-11-30)
  db.prepare("UPDATE exams SET is_active = 0, exam_date = '2026-11-30' WHERE id = ?").run(exam.id);
  const old2Id = Number(db.prepare(`
    INSERT INTO exams (title, subject, class_target, exam_date, start_time, session_name, duration_minutes, token, is_active, is_scheduled)
    VALUES ('PAS', 'Sejarah', 'XII IPA 1', '2026-11-30', '11:30 WIT', 'Sesi 3', 90, 'OLD02', 0, 1)
  `).run().lastInsertRowid);
  db.prepare(`
    INSERT INTO questions (exam_id, number, type, question_text, option_a, option_b, option_c, option_d, option_e, answer_key)
    VALUES (?, 1, 'PG', 'Proklamasi tahun?', '1945', '1946', '1947', '1948', '1949', 'A')
  `).run(old2Id);

  const [stMarked, stOther] = students;
  const s1 = await req('POST', `/api/operator/exams/${exam.id}/create-susulan`, { allowed_student_ids: [stMarked.id] }, op);
  assert.equal(s1.status, 200);
  assert.equal(s1.data.ok, true);
  assert.equal(s1.data.session_name, 'Sesi Susulan');
  assert.equal(s1.data.is_active, 1);
  assert.ok(s1.data.copiedCount > 0);
  assert.deepEqual(s1.data.allowed_student_ids, [stMarked.id]);

  const s2 = await req('POST', `/api/operator/exams/${old2Id}/create-susulan`, { allowed_student_ids: [stMarked.id] }, op);
  assert.equal(s2.status, 200);
  assert.equal(s2.data.copiedCount, 1);

  // Siswa yang ditandai melihat 2 pilihan mapel susulannya; siswa lain di kelas yang sama tidak bisa masuk (404)
  const loginMarked = await req('POST', '/api/ujian/login', {
    exam_number: stMarked.exam_number, password: stMarked.password, allowElectivePick: true
  });
  assert.equal(loginMarked.status, 200);
  assert.equal(loginMarked.data.needsElectiveChoice, true);
  assert.equal(loginMarked.data.electiveChoices.length, 2);

  const loginOther = await req('POST', '/api/ujian/login', {
    exam_number: stOther.exam_number, password: stOther.password, allowElectivePick: true
  });
  assert.equal(loginOther.status, 404);

  // Setelah operator menambahkan stOther ke peserta susulan s2, stOther kini bisa masuk ke s2 saja
  const updAllowed = await req('POST', `/api/operator/exams/${s2.data.id}/allowed-students`, {
    student_ids: [stMarked.id, stOther.id]
  }, op);
  assert.equal(updAllowed.status, 200);
  const loginOtherAfter = await req('POST', '/api/ujian/login', {
    exam_number: stOther.exam_number, password: stOther.password, allowElectivePick: true
  });
  assert.equal(loginOtherAfter.status, 200);
  assert.equal(loginOtherAfter.data.electiveChoices.length, 1);
  assert.equal(loginOtherAfter.data.electiveChoices[0].id, s2.data.id);

  // Uji lanjut susulan tanpa login ulang: stMarked menyelesaikan s1 -> finish mengembalikan s2 di next_susulan_exams -> continue-susulan langsung membuka sesi s2
  db.prepare("DELETE FROM questions WHERE exam_id = ? AND type != 'PG'").run(s1.data.id);
  const startS1 = await req('POST', '/api/ujian/login', {
    exam_number: stMarked.exam_number, password: stMarked.password, token: s1.data.token, chosenExamId: s1.data.id
  });
  assert.equal(startS1.status, 200);
  db.prepare('UPDATE exam_sessions SET started_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 20 * 60 * 1000).toISOString(), startS1.data.sessionId);
  const finS1 = await req('POST', '/api/ujian/finish', { sessionId: startS1.data.sessionId }, {
    'X-Session-Token': startS1.data.sessionToken
  });
  assert.equal(finS1.status, 200);
  assert.ok(Array.isArray(finS1.data.next_susulan_exams));
  assert.equal(finS1.data.next_susulan_exams.length, 1);
  assert.equal(finS1.data.next_susulan_exams[0].id, s2.data.id);

  const cont = await req('POST', '/api/ujian/continue-susulan', { sessionId: startS1.data.sessionId, examId: s2.data.id }, {
    'X-Session-Token': startS1.data.sessionToken
  });
  assert.equal(cont.status, 200);
  assert.equal(cont.data.exam.id, s2.data.id);
  assert.ok(cont.data.sessionToken);
  assert.notEqual(cont.data.sessionId, startS1.data.sessionId);

  const ujianHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');
  assert.match(ujianHtml, /continueToNextSusulan/);
  assert.match(ujianHtml, /nextSusulanBox/);
});
