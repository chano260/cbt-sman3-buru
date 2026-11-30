// Antrean simpan jawaban PG. Pilihan siswa tidak boleh hilang diam-diam:
// - jaringan putus / server sibuk (5xx): dicoba ulang otomatis (1, 2, 4, 8, 10 detik, ...)
// - ganti jawaban cepat: hanya pilihan terakhir yang dikirim, dengan nomor urut (clientSeq) yang selalu naik,
//   sehingga server mengabaikan kiriman lama yang datang terlambat
// - terkunci (423) / perlu token (428): ditahan, lalu dikirim lagi lewat resume() setelah beres
// - flush(): dipanggil sebelum mengumpulkan; mengembalikan jumlah jawaban yang masih belum tersimpan
(function (root) {
  function createAnswerSync(opts) {
    const send = opts.send;
    const timers = opts.timers || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };
    const onState = opts.onState || function () {};
    const onBlocked = opts.onBlocked || function () {};
    const onFinished = opts.onFinished || function () {};

    const pending = new Map();   // questionId -> { option, seq }
    const inflight = new Map();  // questionId -> Promise
    let lastSeq = 0;
    let blocked = null;          // 423 / 428 selama sesi belum bisa menerima jawaban
    let stopped = false;         // ujian selesai / sesi tidak berlaku
    let retryTimer = null;
    let attempt = 0;
    let lastError = false;

    // Nomor urut berbasis jam: tetap naik walau halaman dimuat ulang
    function nextSeq() {
      lastSeq = Math.max(lastSeq + 1, Date.now());
      return lastSeq;
    }

    function emit() {
      onState({ pending: pending.size, sending: inflight.size, error: lastError && pending.size > 0, blocked });
    }

    function scheduleRetry() {
      if (retryTimer || stopped) return;
      const delay = Math.min(1000 * Math.pow(2, attempt), 10000);
      attempt++;
      retryTimer = timers.setTimeout(() => { retryTimer = null; kickAll(); }, delay);
    }

    function sendOne(qid) {
      if (stopped || blocked || inflight.has(qid) || !pending.has(qid)) return inflight.get(qid) || Promise.resolve();
      const item = pending.get(qid);
      const p = (async () => {
        let res;
        try {
          res = await send({ questionId: qid, chosenOption: item.option, clientSeq: item.seq });
        } catch (e) {
          res = null;
        }
        inflight.delete(qid);
        const status = res ? res.status : 0;
        if (status >= 200 && status < 300) {
          const cur = pending.get(qid);
          if (cur && cur.seq === item.seq) pending.delete(qid);
          lastError = false;
          attempt = 0;
          if (pending.has(qid)) sendOne(qid); // ada pilihan lebih baru selama terkirim
        } else if (status === 423 || status === 428) {
          blocked = status;
          onBlocked(status);
        } else if (status === 401 || (res && res.data && res.data.status === 'FINISHED')) {
          stopped = true;
          if (status !== 401) onFinished();
        } else if (status >= 400 && status < 500) {
          // Tidak mungkin berhasil walau dicoba ulang (soal tidak ada, pilihan tidak sah)
          const cur = pending.get(qid);
          if (cur && cur.seq === item.seq) pending.delete(qid);
        } else {
          lastError = true;
          scheduleRetry();
        }
        emit();
      })();
      inflight.set(qid, p);
      emit();
      return p;
    }

    function kickAll() {
      return Promise.all([...pending.keys()].map(sendOne));
    }

    function save(questionId, option) {
      pending.set(questionId, { option, seq: nextSeq() });
      emit();
      sendOne(questionId);
    }

    function resume() {
      blocked = null;
      attempt = 0;
      emit();
      kickAll();
    }

    // Kirim semua sekarang (tanpa menunggu jadwal coba ulang) dan tunggu hasilnya
    async function flush() {
      if (retryTimer) { timers.clearTimeout(retryTimer); retryTimer = null; }
      attempt = 0;
      for (let round = 0; round < 3 && pending.size && !blocked && !stopped; round++) {
        await Promise.all([...inflight.values()]);
        await kickAll();
        if (lastError) break;
      }
      await Promise.all([...inflight.values()]);
      return pending.size;
    }

    function pendingAnswers() {
      const out = {};
      pending.forEach((v, k) => { out[k] = v.option; });
      return out;
    }

    return { save, resume, flush, pendingAnswers, pendingCount: () => pending.size };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createAnswerSync };
  } else {
    root.createAnswerSync = createAnswerSync;
  }
})(typeof window !== 'undefined' ? window : globalThis);
