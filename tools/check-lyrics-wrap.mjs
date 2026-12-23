// Run with node tools/check-lyrics-wrap.mjs after installing Playwright Chromium.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const read = path => readFileSync(new URL('../docs/' + path, import.meta.url), 'utf8');
const lyrics = JSON.parse(read('assets-lyrics.json')).find(song => song.number === '432');
const entries = JSON.parse(read('assets/chord/432_Pengertian Yang Mendalam.chord.json')).pages[1];
// First phrase, normalized to its printed lyric bounds in the PDF.
const chords = [0, .22, .36, .53, .79].map((pos, i) => ({ pos, chord: entries[i].chord }));
const source = read('js/lyrics-viewer.js');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  await page.setContent('<div class="lyrics-verse-text lyrics-chords-on" style="text-align:center;font:22px/1.6 serif"><div class="lyrics-chorded-line"></div></div>');
  await page.addStyleTag({ content: read('css/04-viewer.css') });
  await page.addScriptTag({ content:
    source.slice(source.indexOf('function applyLyricsChordStyle'), source.indexOf('// Re-layout wrap')) +
    source.slice(source.indexOf('function placeChordCenters'), source.indexOf('function refreshLyricsChordTexts'))
  });
  const line = lyrics.verses[0].split('\n')[0];
  await page.evaluate(({ line, chords }) => {
    renderLyricLine(document.querySelector('.lyrics-chorded-line'), line, { chords });
  }, { line, chords });
  for (const width of [245, 342, 760, 245]) {
    const rows = await page.evaluate(width => {
      document.querySelector('.lyrics-verse-text').style.width = width + 'px';
      layoutWrappedChords();
      return [...document.querySelectorAll('.lyrics-line')].map(p => ({
        text: p.textContent,
        chords: [...p.previousElementSibling.children].map(el => el.dataset.raw)
      }));
    }, width);
    assert.equal(rows.map(r => r.text).join(' '), line);
    assert.deepEqual(rows.flatMap(r => r.chords), chords.map(c => c.chord));
    assert.ok(rows.every(r => r.chords.length), JSON.stringify(rows));
    assert.equal(rows.length === 1, width === 760);
  }
} finally {
  await browser.close();
}
