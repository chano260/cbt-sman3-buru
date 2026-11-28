// Bunyi saat ujian selesai: lonceng keras + suara "Ujian sudah selesai".
// - Aplikasi Android SMAN 3 Buru: diputar oleh aplikasi (AndroidExambro.playFinishSound) lewat
//   stream alarm bervolume penuh, karena WebView Android tidak punya pembaca teks.
// - Browser / Safe Exam Browser (Apple): lonceng dibuat Web Audio, lalu pembaca teks bahasa Indonesia
//   (speechSynthesis; di Apple suara "Damayanti"). Volume halaman dibuat penuh; volume perangkat
//   tetap mengikuti tombol volume perangkat.
// Safari/SEB hanya mengizinkan bunyi setelah siswa menekan tombol, jadi prime() dipanggil saat tombol
// Mulai dan Kumpulkan ditekan, sebelum menunggu jawaban server.
(function (root) {
  const FINISH_TEXT = 'Ujian sudah selesai. Jawaban Anda sudah tersimpan.';
  const TIMEUP_TEXT = 'Waktu habis. Ujian sudah selesai. Jawaban Anda sudah tersimpan.';

  function createFinishSound(env) {
    env = env || {};
    let ctx = null;

    function audioContext() {
      const Ctx = env.AudioContext || env.webkitAudioContext;
      if (!Ctx) return null;
      if (!ctx) {
        try { ctx = new Ctx(); } catch (e) { ctx = null; }
      }
      return ctx;
    }

    function prime() {
      const c = audioContext();
      if (c && c.state !== 'running' && c.resume) {
        try { c.resume(); } catch (e) { /* abaikan */ }
      }
      // iOS: ucapan kosong di dalam ketukan membuka izin pembaca teks untuk ucapan berikutnya
      const synth = env.speechSynthesis;
      if (synth && env.SpeechSynthesisUtterance) {
        try {
          const u = new env.SpeechSynthesisUtterance('');
          u.volume = 0;
          synth.speak(u);
        } catch (e) { /* abaikan */ }
      }
    }

    // Tiga nada naik, diulang dua kali, lewat kompresor supaya terdengar keras tanpa pecah
    function chime() {
      const c = audioContext();
      if (!c) return 0;
      if (c.state !== 'running' && c.resume) { try { c.resume(); } catch (e) { /* abaikan */ } }
      let out = c.destination;
      if (c.createDynamicsCompressor) {
        const comp = c.createDynamicsCompressor();
        comp.threshold.value = -10;
        comp.ratio.value = 4;
        comp.connect(c.destination);
        out = comp;
      }
      const notes = [1047, 1319, 1568, 1047, 1319, 1568];
      const step = 0.28;
      const t0 = c.currentTime + 0.05;
      notes.forEach((freq, i) => {
        const start = t0 + i * step + (i >= 3 ? 0.25 : 0);
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(1, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + step * 1.6);
        osc.connect(gain);
        gain.connect(out);
        osc.start(start);
        osc.stop(start + step * 1.7);
      });
      return Math.round((notes.length * step + 0.6) * 1000);
    }

    function speak(text) {
      const synth = env.speechSynthesis;
      if (!synth || !env.SpeechSynthesisUtterance) return;
      try {
        const u = new env.SpeechSynthesisUtterance(text);
        u.lang = 'id-ID';
        u.volume = 1;
        u.rate = 0.95;
        const voices = (synth.getVoices && synth.getVoices()) || [];
        const id = voices.find(v => /^id([-_]|$)/i.test(v.lang || ''));
        if (id) u.voice = id;
        synth.speak(u);
      } catch (e) { /* abaikan */ }
    }

    function play(text) {
      const message = text || FINISH_TEXT;
      const bridge = env.AndroidExambro;
      if (bridge && typeof bridge.playFinishSound === 'function') {
        try { bridge.playFinishSound(message); return; } catch (e) { /* jatuh ke Web Audio */ }
      }
      const wait = chime();
      const later = env.setTimeout ? env.setTimeout.bind(env) : (fn) => fn();
      later(() => speak(message), wait);
    }

    return { prime, play };
  }

  const api = { createFinishSound, FINISH_TEXT, TIMEUP_TEXT };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.FINISH_TEXT = FINISH_TEXT;
    root.TIMEUP_TEXT = TIMEUP_TEXT;
    root.finishSound = createFinishSound(root);
  }
})(typeof window !== 'undefined' ? window : globalThis);
