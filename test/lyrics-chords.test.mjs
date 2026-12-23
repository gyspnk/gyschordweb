import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL('../docs/' + path, import.meta.url), 'utf8');
const src = read('js/lyrics-viewer.js');
const { findChordedLine, placeChordCenters } = vm.runInNewContext(
  src.slice(src.indexOf('function normalizeLine'), src.indexOf('function parseHex')) +
  src.slice(src.indexOf('function placeChordCenters'), src.indexOf('function fixLyricsChordCollisions')) +
  '({ findChordedLine, placeChordCenters })'
);

test('432 uses the correct repeated line and a separate second ending', () => {
  const song = JSON.parse(read('assets-lyrics.json')).find(s => s.number === '432');
  const entries = JSON.parse(read('assets/chord/432_Pengertian Yang Mendalam.chord.json')).pages[1];
  const starts = [0, 88, 176, 264, 348];
  const lines = [...song.verses[0].split('\n'), 'Te - ri - ma ka - sih'].map((text, i) => ({
    text, chords: entries.filter(e => e.noteIdx >= starts[i] && e.noteIdx < (starts[i+1] ?? Infinity))
  }));
  const match = verse => verse.split('\n').map((line, i) => findChordedLine(line, lines, i));
  assert.deepEqual(match(song.verses[0]).map(l => l.chords.length), [5, 5, 5, 6]);
  assert.deepEqual(match(song.verses[1]).at(-1).chords.map(c => c.noteIdx), [349, 351, 353]);
});

test('crowded chords stay ordered, including at the right edge and after transpose', () => {
  const anchors = [20, 95, 99, 100];
  for (const widths of [[10, 12, 18, 20], [30, 31, 42, 50]]) {
    const { centers, scale } = placeChordCenters(anchors, widths, 100);
    let right = 0;
    centers.forEach((center, i) => {
      const half = widths[i] * scale / 2;
      assert.ok(center - half >= right - 1e-6);
      right = center + half;
    });
    assert.ok(right <= 100.001);
  }
  const spaced = [20, 45, 70, 90];
  assert.deepEqual(placeChordCenters(spaced, [10, 10, 10, 10], 100).centers, spaced);
});
