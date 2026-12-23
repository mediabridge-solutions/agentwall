import test from 'node:test';
import assert from 'node:assert/strict';
import { loadNotes, markdown } from '../src/notes.js';

test('published editorial figures render in place with historical counts', async () => {
  const notes = await loadNotes();
  for (const n of notes) assert.doesNotMatch(n.html, /::figure/);
  const december = notes.find(n => n.slug.startsWith('day-109-')).html;
  assert.match(december, /<td>109<\/td><td>69<\/td>/);
  assert.match(december, /<td>346<\/td><td>59<\/td>/);
  assert.match(december, /href="\/agents\/aurelia">Aurelia<\/a> finishes the story/);
  assert.match(markdown('::figure groups'), /21 of 78/);
});

test('figure directives only accept registered names', () => {
  assert.throws(() => markdown('::figure unknown'), /Unknown editorial figure/);
  assert.doesNotMatch(markdown('::figure <svg>'), /<svg>/);
});
