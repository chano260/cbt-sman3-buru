// Batas waktu ujian per siswa. Biasanya: waktu mulai + durasi ujian. Operator bisa memberi tambahan waktu
// (mis. aplikasi siswa gangguan); tambahan disimpan sebagai deadline_at milik sesi itu.

function sessionDeadlineMs(session, durationMinutes) {
  if (session && session.deadline_at) {
    const d = Date.parse(session.deadline_at);
    if (Number.isFinite(d)) return d;
  }
  return Date.parse(session.started_at) + (Number(durationMinutes) || 90) * 60000;
}

function secondsLeft(session, durationMinutes, now = Date.now()) {
  return Math.max(0, Math.floor((sessionDeadlineMs(session, durationMinutes) - now) / 1000));
}

// Tambah N menit: ke batas yang masih berlaku, atau dari sekarang bila waktunya sudah habis
function extendDeadline(session, durationMinutes, minutes, now = Date.now()) {
  const base = Math.max(now, sessionDeadlineMs(session, durationMinutes));
  return new Date(base + Number(minutes) * 60000).toISOString();
}

// Ujian yang sudah selesai boleh dibuka lagi bila tertutup karena waktu habis (TIMEOUT) atau ditutup operator
// (CLOSED) — bukan bila siswa mengumpulkan sendiri (SUBMIT). Data lama tanpa alasan: dianggap waktu habis
// bila ditutup setelah durasi penuh.
function canReopen(session, durationMinutes) {
  if (!session || session.status !== 'FINISHED') return false;
  if (session.finish_reason) return session.finish_reason !== 'SUBMIT';
  if (!session.finished_at || !session.started_at) return false;
  const usedMin = (Date.parse(session.finished_at) - Date.parse(session.started_at)) / 60000;
  return usedMin >= (Number(durationMinutes) || 90) - 1;
}

module.exports = { sessionDeadlineMs, secondsLeft, extendDeadline, canReopen };
