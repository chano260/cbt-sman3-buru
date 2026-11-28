// Halaman selesai ujian: tombol Keluar kembali ke halaman login siswa, bukan ke portal monitor CBT (/).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'ujian.html'), 'utf8');

test('tombol Keluar di halaman selesai menuju login siswa', () => {
  const screen = html.slice(html.indexOf('id="screenFinished"'), html.indexOf('</div>\n  </div>', html.indexOf('id="screenFinished"')));
  const keluar = screen.match(/<a href="([^"]*)"[^>]*>\s*Keluar\s*<\/a>/);
  assert.ok(keluar, 'tombol Keluar ada');
  assert.equal(keluar[1], '/ujian.html');
});

test('layar siswa tidak punya tautan ke portal monitor', () => {
  assert.doesNotMatch(html, /href="\/"/);
  assert.doesNotMatch(html, /href="\/index\.html"/);
});
