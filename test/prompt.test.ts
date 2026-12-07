import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestWindow, buildPrompt, cleanCompletion, isMidWord, systemPrompt, takePrefix, takeSuffix, CURSOR, SYSTEM_PROMPT } from '../src/prompt';

test('buildPrompt marks the cursor between prefix and suffix', () => {
  const p = buildPrompt({ fileName: 'a.ts', languageId: 'typescript', prefix: 'let x = ', suffix: ';\n' });
  assert.equal(p, `File: a.ts (typescript)\n\nlet x = ${CURSOR};\n`);
});

test('takePrefix keeps the last N lines including the cursor line', () => {
  assert.equal(takePrefix('a\nb\nc\nd', 2), 'c\nd');
  assert.equal(takePrefix('only', 5), 'only');
});

test('takeSuffix keeps the rest of the line plus N lines', () => {
  assert.equal(takeSuffix(')\nb\nc\nd', 2), ')\nb\nc');
  assert.equal(takeSuffix('', 3), '');
});

test('cleanCompletion passes a plain answer through', () => {
  assert.equal(cleanCompletion('(a, b) => a + b, 0)', '  return xs.reduce(', '\n}'), '(a, b) => a + b, 0)');
});

test('cleanCompletion strips code fences', () => {
  assert.equal(cleanCompletion('```ts\nreturn 1;\n```', '  ', '\n}'), 'return 1;');
});

test('cleanCompletion drops a restated cursor line', () => {
  assert.equal(cleanCompletion('  return xs.reduce((a, b) => a + b, 0)', '  return xs.reduce(', '\n}'), '(a, b) => a + b, 0)');
});

test('cleanCompletion drops an ending that repeats the text after the cursor', () => {
  assert.equal(cleanCompletion('if (!res.ok) throw new Error();\n}', '  ', '\n}'), 'if (!res.ok) throw new Error();');
  assert.equal(cleanCompletion('a, b)', 'foo(', ')'), 'a, b');
});

test('cleanCompletion keeps a closing character that the suffix does not have', () => {
  assert.equal(cleanCompletion('return 1;\n}', '  ', '\n\nfunction next() {}'), 'return 1;\n}');
});

test('cleanCompletion returns null for empty or whitespace answers', () => {
  assert.equal(cleanCompletion('', 'x', ''), null);
  assert.equal(cleanCompletion('   \n', 'x', ''), null);
  assert.equal(cleanCompletion('```\n```', 'x', ''), null);
});

test('cleanCompletion removes a stray cursor marker', () => {
  assert.equal(cleanCompletion(`${CURSOR}email: string;`, 'type U = { ', ' };'), 'email: string;');
});

test('isMidWord detects a cursor inside an identifier', () => {
  assert.equal(isMidWord('bar()'), true);
  assert.equal(isMidWord(')'), false);
  assert.equal(isMidWord(''), false);
});

test('buildPrompt puts related snippets before the file', () => {
  const p = buildPrompt({ fileName: 'a.ts', languageId: 'typescript', prefix: 'x', suffix: '', related: [{ fileName: 'b.ts', text: 'export const y = 1;' }] });
  assert.equal(p, `Related code from other files (reference only):\n\n--- b.ts\nexport const y = 1;\n\nFile: a.ts (typescript)\n\nx${CURSOR}`);
});

test('bestWindow finds the part of another file that matches what is being written', () => {
  const other = [
    ...Array.from({ length: 30 }, (_, i) => `const filler${i} = ${i};`),
    'export interface Invoice {',
    '  invoiceId: string;',
    '  amountCents: number;',
    '  customerEmail: string;',
    '}',
    ...Array.from({ length: 30 }, (_, i) => `const more${i} = ${i};`),
  ].join('\n');
  const best = bestWindow(other, 'function total(invoice: Invoice) {\n  return invoice.amountCents', 10);
  assert.ok(best);
  assert.match(best.text, /amountCents: number/);
});

test('bestWindow returns null when nothing is similar', () => {
  assert.equal(bestWindow('alpha beta gamma\ndelta epsilon', 'completely unrelated words here', 10), null);
});

test('buildPrompt adds recent edits after the related code', () => {
  const p = buildPrompt({ fileName: 'a.py', languageId: 'python', prefix: 'x', suffix: '', edits: '--- b.py, line 3\n- a\n+ b' });
  assert.equal(p, `Recent edits by the user (newest first):\n\n--- b.py, line 3\n- a\n+ b\n\nFile: a.py (python)\n\nx${CURSOR}`);
});

test('systemPrompt adds the project overview only when there is one', () => {
  assert.equal(systemPrompt(''), SYSTEM_PROMPT);
  assert.ok(systemPrompt('Dependencies: fastapi').endsWith('Dependencies: fastapi'));
});
