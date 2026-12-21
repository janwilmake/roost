// The note format has copies that sessions follow: the skill for Claude Code on the Mac, and the Roost connector's
// server instructions for chats and cloud sessions. The parser's sections are the source of truth.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { INSTRUCTIONS, SET_TILE } from '../site/src/mcp.js';
import { inProgress, NOTE_SECTIONS, waitingForTeam, waitingForUs } from '../src/sessions.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const TEXTS = { skill: read('skills/roost/SKILL.md'), connector: INSTRUCTIONS };
// The counts of a customer header (docs/agent-api.md), which the texts name too.
const HEADER_COUNTS = ['Waiting for us', 'Waiting for them'];
const plain = (text) => text.replace(/[`"]/g, '');

/** The section headings of the format block: the lines from "About:" to the end of the block that are not items. */
function headings(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${NOTE_SECTIONS.about}:`));
  assert.ok(start >= 0, 'no format block');
  const block = [];
  for (const line of lines.slice(start)) {
    if (!line.trim() || line.startsWith('```')) break;
    if (!line.startsWith('- ')) block.push(line.slice(0, line.indexOf(':')));
  }
  return block;
}

test('note format: the skill, the connector and the API docs list the sections of the parser, in its order', () => {
  for (const [name, text] of Object.entries({ ...TEXTS, docs: read('docs/agent-api.md') })) {
    assert.deepEqual(headings(text), Object.values(NOTE_SECTIONS), name);
  }
});

test('note format: the skill and the connector name no other "Waiting for" section', () => {
  const known = new Set([...Object.values(NOTE_SECTIONS), ...HEADER_COUNTS]);
  for (const [name, text] of Object.entries(TEXTS)) {
    for (const [named] of plain(text).matchAll(/Waiting for \w+/g)) assert.ok(known.has(named), `${name} names ${named}`);
  }
});

test('note format: the skill and the connector give the counting rule of the parser', () => {
  const { you, team, progress } = NOTE_SECTIONS;
  for (const [name, text] of Object.entries(TEXTS)) {
    const rule = plain(text);
    assert.ok(rule.includes(`The badge counts the items under ${you}`), `${name}: the badge`);
    assert.ok(rule.includes(`move it to ${team}: Roost shows a blue dot for it`), `${name}: the blue dot`);
    assert.ok(rule.includes(`move it to ${progress}`) && rule.includes('Roost shows the gray wip badge for it'), `${name}: the wip badge`);
  }
  assert.match(SET_TILE.inputSchema.properties.notes.description, /in the format of the server instructions/);
});

test('note format: the parser counts the sections the rule names, and no others', () => {
  const { about, you, others, team, progress } = NOTE_SECTIONS;
  const notes = `${about}: x\n${you}:\n- a\n${others}:\n- b\n- c\n${team}:\n- d\n- e\n- f\n${progress}:\n- g\n- h\n- i\n- j`;
  assert.equal(waitingForUs(notes), 1);
  assert.equal(waitingForTeam(notes), 3);
  assert.equal(inProgress(notes), 4);
});
