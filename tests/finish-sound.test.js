// Saat ujian selesai terdengar bunyi lonceng keras + suara "Ujian sudah selesai".
// Aplikasi Android memutar sendiri lewat stream alarm bervolume penuh; browser/SEB memakai Web Audio
// dan pembaca teks (speechSynthesis) bahasa Indonesia.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFinishSound, FINISH_TEXT, TIMEUP_TEXT } = require('../public/finish-sound');

function fakeAudio() {
  const log = { oscillators: 0, resumed: 0, started: [] };
  class Ctx {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
    resume() { log.resumed++; this.state = 'running'; return Promise.resolve(); }
    createOscillator() { log.oscillators++; return { frequency: { setValueAtTime() {} }, type: '', connect() {}, start(t) { log.started.push(t); }, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    createDynamicsCompressor() { return { connect() {}, threshold: { value: 0 }, ratio: { value: 0 } }; }
  }
  return { Ctx, log };
}

function fakeSpeech() {
  const spoken = [];
  return {
    spoken,
    synth: { speak(u) { spoken.push(u); }, cancel() {}, getVoices() { return [{ lang: 'id-ID', name: 'Damayanti' }]; } },
    Utterance: function (text) { this.text = text; }
  };
}

test('browser / SEB: lonceng Web Audio + suara bahasa Indonesia, volume penuh', () => {
  const { Ctx, log } = fakeAudio();
  const sp = fakeSpeech();
  const fs1 = createFinishSound({ AudioContext: Ctx, speechSynthesis: sp.synth, SpeechSynthesisUtterance: sp.Utterance });
  fs1.prime();
  assert.equal(log.resumed, 1, 'audio dibuka saat siswa menekan tombol');
  fs1.play(FINISH_TEXT);
  assert.ok(log.oscillators >= 3, 'lonceng beberapa nada');
  const said = sp.spoken.find(u => u.text === FINISH_TEXT);
  assert.ok(said, 'mengucapkan pesan selesai');
  assert.equal(said.lang, 'id-ID');
  assert.equal(said.volume, 1);
  assert.equal(said.voice.name, 'Damayanti');
});

test('aplikasi Android: suara diputar oleh aplikasi (stream alarm), bukan Web Audio', () => {
  const { Ctx, log } = fakeAudio();
  const sp = fakeSpeech();
  const calls = [];
  const fs1 = createFinishSound({
    AudioContext: Ctx, speechSynthesis: sp.synth, SpeechSynthesisUtterance: sp.Utterance,
    AndroidExambro: { playFinishSound: (t) => calls.push(t) }
  });
  fs1.play(TIMEUP_TEXT);
  assert.deepEqual(calls, [TIMEUP_TEXT]);
  assert.equal(log.oscillators, 0);
  assert.equal(sp.spoken.filter(u => u.text).length, 0);
});

test('tanpa dukungan suara apa pun: tidak error', () => {
  const fs1 = createFinishSound({});
  fs1.prime();
  fs1.play(FINISH_TEXT);
  assert.match(FINISH_TEXT, /Ujian sudah selesai/);
  assert.match(TIMEUP_TEXT, /Waktu habis/);
});

const ujian = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');

test('layar ujian: audio dibuka saat tombol ditekan, bunyi diputar saat selesai', () => {
  assert.match(ujian, /<script src="\/finish-sound\.js"><\/script>/);
  const submit = ujian.slice(ujian.indexOf('async function executeSubmitFinish('), ujian.indexOf('function showFinishedScreen('));
  assert.ok(submit.indexOf('finishSound.prime()') > -1 && submit.indexOf('finishSound.prime()') < submit.indexOf("fetch('/api/ujian/finish'"), 'dibuka sebelum menunggu server');
  const shown = ujian.slice(ujian.indexOf('function showFinishedScreen('), ujian.indexOf('// Security & Timer Watch'));
  assert.match(shown, /finishSound\.play\(/);
  // Waktu habis (tanpa tombol): audio sudah dibuka saat siswa menekan Mulai
  const start = ujian.slice(ujian.indexOf('async function confirmAndStartDirectExam('), ujian.indexOf('async function confirmAndStartDirectExam(') + 600);
  assert.match(start, /finishSound\.prime\(\)/);
});

test('aplikasi Android punya bridge playFinishSound dengan TTS Indonesia di stream alarm', () => {
  const java = fs.readFileSync(path.join(__dirname, '..', 'android-exambro', 'app', 'src', 'main', 'java', 'id', 'sch', 'sman3buru', 'ujian', 'MainActivity.java'), 'utf8');
  assert.match(java, /@JavascriptInterface\s+public void playFinishSound\(String text\)/);
  assert.match(java, /TextToSpeech/);
  assert.match(java, /new Locale\("id", "ID"\)/);
  assert.match(java, /KEY_PARAM_STREAM, AudioManager\.STREAM_ALARM/);
});
