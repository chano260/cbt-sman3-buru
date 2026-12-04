// Tanggal "hari ini" menurut jam sekolah (Maluku = WIT, UTC+9), bukan jam UTC server.
// Bisa diganti lewat variabel lingkungan SCHOOL_TZ bila sekolah di zona lain.
const SCHOOL_TZ = process.env.SCHOOL_TZ || 'Asia/Jayapura';

function schoolToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: SCHOOL_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// Ujian yang tanggalnya sudah lewat dimatikan otomatis saat tanggal berganti.
// Jadwal tanpa tanggal tidak disentuh. Mengembalikan jumlah ujian yang dimatikan.
function deactivatePastExams(db, today = schoolToday()) {
  return db.prepare(`
    UPDATE exams SET is_active = 0
    WHERE is_active = 1 AND exam_date IS NOT NULL AND exam_date != '' AND exam_date < ?
  `).run(today).changes;
}

// ---- Token mati otomatis pada jam tertentu (bawaan 14:00 WIT, diatur operator; kosong = tidak otomatis)
const AUTO_OFF_DEFAULT = '14:00';

function getAutoOffTime(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'auto_off_time'").get();
  return row ? String(row.value || '') : AUTO_OFF_DEFAULT;
}

// Selisih zona sekolah terhadap UTC (menit) pada saat `now`
function schoolOffsetMinutes(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: SCHOOL_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(now).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((asUtc - Math.floor(now.getTime() / 1000) * 1000) / 60000);
}

// Waktu batas hari ini (jam sekolah) sebagai Date
function cutoffInstant(time, now = new Date()) {
  const [h, m] = String(time).split(':').map(Number);
  const [y, mo, d] = schoolToday(now).split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, m) - schoolOffsetMinutes(now) * 60000);
}

// Waktu mulai ujian berdasarkan tanggal (YYYY-MM-DD) & jam (HH:MM) di zona waktu sekolah (WIT)
function examStartInstant(examDate, startTime, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(examDate || '')) || !/^\d{2}:\d{2}$/.test(String(startTime || ''))) {
    return null;
  }
  const [y, mo, d] = String(examDate).split('-').map(Number);
  const [h, m] = String(startTime).split(':').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, m) - schoolOffsetMinutes(now) * 60000);
}

// Setelah jam batas, ujian yang aktif dimatikan (token mati, login baru ditolak). Ujian yang diaktifkan
// setelah jam batas (mis. ujian susulan) tidak ikut. Siswa yang sedang mengerjakan tetap sampai waktunya habis.
// Waktu aktivasi kosong (tidak diketahui) tidak disentuh; ujian aktif dari sebelum fitur ini diisi saat db dibuka.
function deactivateAfterCutoff(db, now = new Date()) {
  const time = getAutoOffTime(db);
  if (!/^\d{2}:\d{2}$/.test(time)) return 0;
  const cutoff = cutoffInstant(time, now);
  if (now < cutoff) return 0;
  return db.prepare(`
    UPDATE exams SET is_active = 0
    WHERE is_active = 1 AND activated_at IS NOT NULL AND activated_at < ?
  `).run(cutoff.toISOString()).changes;
}

// Dipanggil saat Pantauan dibuka, siswa login, dan tiap menit
function retireExams(db, now = new Date()) {
  return deactivatePastExams(db, schoolToday(now)) + deactivateAfterCutoff(db, now);
}

module.exports = { SCHOOL_TZ, schoolToday, deactivatePastExams, getAutoOffTime, cutoffInstant, examStartInstant, deactivateAfterCutoff, retireExams };
