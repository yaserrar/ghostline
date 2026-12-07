import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditTracker } from '../src/edits';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

test('typing on one line becomes one before/after edit', () => {
  const t = new EditTracker();
  const base = lines(5);
  t.track('a.py', base.join('\n'));
  let doc = [...base];
  for (const text of ['line 3 x', 'line 3 xy', 'line 3 xyz']) {
    doc[2] = text;
    t.change('a.py', doc.join('\n'));
  }
  assert.equal(t.list().length, 1);
  assert.equal(t.describe(3), '--- a.py, line 3\n- line 3\n+ line 3 xyz');
});

test('a rename and a later edit elsewhere are two edits, newest first', () => {
  const t = new EditTracker();
  const doc = ['def get(user_id):', '    return db.find(user_id)', '', '', '', 'x = 1'];
  t.track('a.py', doc.join('\n'));
  doc[0] = 'def get(account_id):';
  t.change('a.py', doc.join('\n'));
  doc[5] = 'x = 2';
  t.change('a.py', doc.join('\n'));
  assert.equal(t.describe(3), '--- a.py, line 6\n- x = 1\n+ x = 2\n--- a.py, line 1\n- def get(user_id):\n+ def get(account_id):');
  assert.equal(t.describe(1), '--- a.py, line 6\n- x = 1\n+ x = 2');
});

test('added lines shift the edits below them, and merge with edits they touch', () => {
  const t = new EditTracker();
  const doc = lines(10);
  t.track('a.ts', doc.join('\n'));
  doc[8] = 'changed 9';
  t.change('a.ts', doc.join('\n'));
  doc.splice(1, 0, 'new A', 'new B');
  t.change('a.ts', doc.join('\n'));
  const recs = t.list().sort((a, b) => a.start - b.start);
  assert.equal(recs.length, 2);
  assert.equal(recs[1].start, 10, 'the edit on line 9 moved down by two lines');
  assert.equal(doc[recs[1].start], 'changed 9');

  // An edit next to the inserted lines joins that record.
  doc[3] = 'line 2 changed';
  t.change('a.ts', doc.join('\n'));
  assert.equal(t.list().length, 2);
  assert.match(t.describe(1), /^--- a\.ts, line 2\n- line 2\n\+ new A\n\+ new B\n\+ line 2 changed$/);
});

test('an undone edit disappears', () => {
  const t = new EditTracker();
  const base = lines(3);
  t.track('a.go', base.join('\n'));
  t.change('a.go', ['line 1', 'oops', 'line 3'].join('\n'));
  t.change('a.go', base.join('\n'));
  assert.equal(t.list().length, 0);
  assert.equal(t.describe(3), '');
});

test('the skip filter and the limit apply, and untracked files are ignored', () => {
  const t = new EditTracker(2);
  t.change('never-opened.py', 'x');
  assert.equal(t.list().length, 0);
  for (const f of ['a', 'b', 'c']) {
    t.track(f, 'one\ntwo');
    t.change(f, 'one\nTWO');
  }
  assert.deepEqual(t.list().map((r) => r.file).sort(), ['b', 'c'], 'keeps the newest two');
  assert.equal(t.describe(3, (r) => r.file === 'c'), '--- b, line 2\n- two\n+ TWO');
});
