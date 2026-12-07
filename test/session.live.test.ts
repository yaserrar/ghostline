// Talks to the real `claude` binary with your login. Run with `npm run test:live`.
// GHOSTLINE_MODEL picks the model (default haiku).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeSession } from '../src/session';
import { buildPrompt, cleanCompletion, type Snippet } from '../src/prompt';
import { buildSummary, topLevelSymbols } from '../src/project';

const live = process.env.GHOSTLINE_LIVE === '1';
const model = process.env.GHOSTLINE_MODEL ?? 'haiku';
const never = () => new AbortController().signal;

function makeSession(restartAfter: number) {
  const logs: string[] = [];
  const session = new ClaudeSession({
    claudePath: '', model, restartAfter, timeoutMs: 20_000,
    log: (l) => logs.push(l), onStatus: () => {},
  });
  const ask = (prefix: string, suffix: string, signal = never()) =>
    session.complete(buildPrompt({ fileName: 'a.ts', languageId: 'typescript', prefix, suffix }), signal);
  return { session, ask, logs };
}

test('a newer request interrupts the running one, aborts interrupt, restarts after N', { skip: !live, timeout: 120_000 }, async () => {
  const { session, ask, logs } = makeSession(4);
  try {
    const first = await ask('function sum(xs: number[]) {\n  return xs.reduce(', '\n}');
    assert.ok(first, 'got a completion');
    const cleaned = cleanCompletion(first.text, '  return xs.reduce(', '\n}');
    console.log(`first (cold): ${first.ms} ms -> ${JSON.stringify(cleaned)}`);
    assert.match(cleaned ?? '', /\+/);

    // Three requests at once: the first two are interrupted, the newest answers.
    const t = Date.now();
    const a = ask('const isEven = (n: number) => ', ';');
    const b = ask('const isOdd = (n: number) => ', ';');
    const c = ask('const double = (n: number) => ', ';');
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    console.log(`a: ${JSON.stringify(ra)} | b: ${JSON.stringify(rb)} | c: ${rc?.ms} ms ${JSON.stringify(rc?.text)} (wall ${Date.now() - t} ms)`);
    assert.equal(ra, null);
    assert.equal(rb, null);
    assert.ok(rc);
    assert.match(rc.text, /\*|\+/);

    // Aborting the running request (the user typed on) resolves it at once.
    const ctl = new AbortController();
    const d = ask('const triple = (n: number) => ', ';', ctl.signal);
    setTimeout(() => ctl.abort(), 100);
    const ta = Date.now();
    assert.equal(await d, null);
    assert.ok(Date.now() - ta < 500, 'abort resolves immediately');

    const e = await ask('const square = (n: number) => ', ';');
    assert.ok(e, 'still answers after an interrupt');
    // first, double, triple (interrupted), square: the 4th turn's result line triggers the restart.
    const f = await ask('const half = (n: number) => ', ';');
    assert.ok(logs.some((l) => l.includes('starting a fresh one')), `restarted after 4 turns; log: ${logs.join(' | ')}`);
    assert.ok(f, 'still answers after the restart');
    console.log(`after restart: ${f.ms} ms`);
  } finally {
    session.dispose();
  }
});

// A realistic overview: a FastAPI + SQLAlchemy project of about 60 files.
function fakeOverview(): string {
  const files = [
    { path: 'app/database.py', symbols: topLevelSymbols('app/database.py', 'DATABASE_URL = "sqlite:///./app.db"\nengine = 1\nSessionLocal = 1\nBase = 1\ndef get_db():\n  pass\n') },
    ...Array.from({ length: 60 }, (_, i) => ({
      path: `app/${['routers', 'services', 'schemas', 'models'][i % 4]}/thing_${i}.py`,
      symbols: topLevelSymbols('x.py', `class Thing${i}Create:\n  pass\nclass Thing${i}Read:\n  pass\ndef list_thing_${i}(db):\n  pass\ndef get_thing_${i}(db, id):\n  pass\n`),
    })),
  ];
  return buildSummary({
    manifests: [{ path: 'requirements.txt', deps: ['fastapi', 'uvicorn', 'sqlalchemy', 'alembic', 'pydantic', 'pydantic-settings', 'httpx', 'pytest', 'python-jose', 'passlib'] }],
    files,
    rootFiles: ['alembic.ini', 'Dockerfile', 'docker-compose.yml', 'README.md'],
  });
}

const RELATED: Snippet[] = [
  { fileName: 'src/types.ts', text: 'export interface Item {\n  id: string;\n  name: string;\n  price: number;\n  tags: string[];\n}\n\nexport interface User {\n  id: string;\n  name: string;\n  email: string;\n  createdAt: Date;\n}' },
  { fileName: 'src/api/client.ts', text: 'export async function request<T>(path: string, init?: RequestInit): Promise<T> {\n  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers: { "content-type": "application/json", ...init?.headers } });\n  if (!res.ok) throw new ApiError(res.status, await res.text());\n  return res.json() as Promise<T>;\n}' },
  { fileName: 'src/util/strings.ts', text: 'export function truncate(s: string, n: number): string {\n  return s.length > n ? s.slice(0, n - 1) + "…" : s;\n}\n\nexport const isBlank = (s: string) => s.trim().length === 0;' },
];
const EDITS = '--- src/api/users.ts, line 12\n- export async function getUser(userId: string) {\n+ export async function getUser(accountId: string) {\n--- src/types.ts, line 9\n+   createdAt: Date;';

const CASES: [string, string][] = [
  ['const x = [1, 2, 3].map(', ''],
  ['export function slugify(s: string): string {\n  return s.toLowerCase()', '\n}'],
  ['const isEmail = (v: string) => /', '/.test(v);'],
  ['async function getUser(id: string) {\n  const res = await fetch(`/api/users/${id}`);\n  ', '\n}'],
  ['type User = { id: string; name: string; ', ' };'],
  ['function clamp(n: number, min: number, max: number) {\n  return ', '\n}'],
  ['const total = items.reduce(', ''],
  ['function capitalize(s: string) {\n  return ', '\n}'],
];

async function speed(label: string, overview: string, withContext: boolean): Promise<number> {
  const logs: string[] = [];
  const session = new ClaudeSession({
    claudePath: '', model, restartAfter: 50, timeoutMs: 20_000, overview,
    log: (l) => logs.push(l), onStatus: () => {},
  });
  try {
    // warm() spawns the process and sends a quiet warm-up turn, so even the first real call is fast.
    session.warm();
    const until = Date.now() + 15_000;
    while (!logs.some((l) => l.startsWith('warmed up')) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    let chars = 0;
    const times: number[] = [];
    for (const [prefix, suffix] of CASES) {
      const prompt = buildPrompt({
        fileName: 'a.ts', languageId: 'typescript', prefix, suffix,
        related: withContext ? RELATED : [], edits: withContext ? EDITS : '',
      });
      chars = prompt.length;
      const r = await session.complete(prompt, never());
      assert.ok(r);
      times.push(r.ms);
      console.log(`  ${r.ms} ms  ${JSON.stringify(cleanCompletion(r.text, prefix.split('\n').at(-1) ?? '', suffix))}`);
    }
    times.sort((x, y) => x - y);
    const median = times[Math.floor(times.length / 2)];
    console.log(`${model}, ${label} (system prompt +${overview.length} chars, request ~${chars} chars): median ${median} ms, best ${times[0]} ms, worst ${times.at(-1)} ms`);
    return median;
  } finally {
    session.dispose();
  }
}

test('speed: warm completions, without and with project context', { skip: !live, timeout: 180_000 }, async () => {
  const plain = await speed('plain', '', false);
  const full = await speed('project context', fakeOverview(), true);
  console.log(`difference: ${full - plain > 0 ? '+' : ''}${full - plain} ms`);
});
