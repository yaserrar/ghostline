import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSummary, definitionWindow, globToRegExp, identifiersNearEnd, importSpecifiers, makeMatcher, parseManifest,
  resolveImport, topLevelSymbols,
} from '../src/project';

// A small FastAPI + SQLAlchemy + Alembic project, the case this feature was built for.
const DATABASE_PY = [
  'from sqlalchemy import create_engine',
  'from sqlalchemy.orm import sessionmaker, declarative_base',
  '',
  'SQLALCHEMY_DATABASE_URL = "sqlite:///./app.db"',
  'SECRET_KEY = "postgres://admin:hunter2@db/x"',
  '',
  'engine = create_engine(SQLALCHEMY_DATABASE_URL, connect_args={"check_same_thread": False})',
  'SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)',
  'Base = declarative_base()',
  '',
  'def get_db():',
  '    db = SessionLocal()',
  '    try:',
  '        yield db',
  '    finally:',
  '        db.close()',
  '',
  '_private = 1',
].join('\n');

test('globs match workspace paths', () => {
  const m = makeMatcher(['**/.env*', '**/*.pem', 'secrets/**', '*credential*']);
  assert.equal(m('.env'), true);
  assert.equal(m('api/.env.local'), true);
  assert.equal(m('certs/server.pem'), true);
  assert.equal(m('secrets/prod.json'), true);
  assert.equal(m('config/aws_credentials.json'), true);
  assert.equal(m('app/env.py'), false);
  assert.equal(m('app/main.py'), false);
  assert.equal(globToRegExp('src/{a,b}/*.ts').test('src/b/x.ts'), true);
  assert.equal(globToRegExp('src/{a,b}/*.ts').test('src/c/x.ts'), false);
});

test('parseManifest reads Python and JS dependency files', () => {
  assert.deepEqual(parseManifest('requirements.txt', 'fastapi==0.110\nsqlalchemy>=2  # orm\n-r dev.txt\nalembic\nuvicorn[standard]\n'), [
    'fastapi', 'sqlalchemy', 'alembic', 'uvicorn',
  ]);
  const pyproject = '[project]\nname = "api"\ndependencies = [\n  "fastapi>=0.110",\n  "alembic",\n]\n\n[tool.poetry.dependencies]\npython = "^3.12"\npydantic = "^2"\n';
  assert.deepEqual(parseManifest('pyproject.toml', pyproject), ['fastapi', 'alembic', 'pydantic']);
  assert.deepEqual(parseManifest('web/package.json', '{"dependencies":{"react":"^19"},"devDependencies":{"vite":"^6"}}'), ['react', 'vite']);
  assert.deepEqual(parseManifest('package.json', '{ not json'), []);
  assert.deepEqual(parseManifest('go.mod', 'module x\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.0\n)\nrequire golang.org/x/net v0.1.0\n'), [
    'github.com/gin-gonic/gin', 'golang.org/x/net',
  ]);
});

test('topLevelSymbols finds Python definitions and shows connection strings, never secrets', () => {
  const defs = topLevelSymbols('app/database.py', DATABASE_PY);
  assert.deepEqual(defs.map((d) => d.name), ['SQLALCHEMY_DATABASE_URL', 'SECRET_KEY', 'engine', 'SessionLocal', 'Base', 'get_db', '_private']);
  assert.equal(defs[0].value, 'sqlite:///./app.db');
  assert.equal(defs[1].value, undefined, 'a value under a secret-looking name is not shown');
  assert.equal(defs.find((d) => d.name === 'get_db')?.kind, 'function');
});

test('topLevelSymbols hides passwords in connection strings', () => {
  const defs = topLevelSymbols('db.py', 'DATABASE_URL = "postgresql://app:pa55@localhost/app"\n');
  assert.equal(defs[0].value, 'postgresql://***@localhost/app');
});

test('topLevelSymbols finds TypeScript definitions', () => {
  const ts = 'import x from "y";\nexport interface Invoice {\n  id: string;\n}\nexport async function total(i: Invoice) {}\nconst local = 1;\nexport default class Api {}\n';
  assert.deepEqual(topLevelSymbols('src/a.ts', ts).map((d) => `${d.kind}:${d.name}`), ['class:Invoice', 'function:total', 'value:local', 'class:Api']);
});

test('buildSummary lists dependencies and the names each file defines', () => {
  const models = 'from app.database import Base\n\nclass User(Base):\n    __tablename__ = "users"\n';
  const s = buildSummary({
    manifests: [{ path: 'requirements.txt', deps: ['fastapi', 'sqlalchemy', 'alembic'] }],
    files: [
      { path: 'app/models.py', symbols: topLevelSymbols('app/models.py', models) },
      { path: 'app/database.py', symbols: topLevelSymbols('app/database.py', DATABASE_PY) },
      { path: 'main.py', symbols: [] },
    ],
    rootFiles: ['alembic.ini'],
  });
  assert.match(s, /requirements\.txt: fastapi, sqlalchemy, alembic/);
  assert.match(s, /Other files: alembic\.ini/);
  assert.match(s, /app\/database\.py: SQLALCHEMY_DATABASE_URL = "sqlite:\/\/\/\.\/app\.db", SECRET_KEY, SessionLocal, Base, get_db\(\)/);
  assert.match(s, /app\/models\.py: User/);
  assert.doesNotMatch(s, /hunter2|_private/);
  assert.ok(s.indexOf('main.py') < s.indexOf('app/database.py'), 'shallow paths first');
});

test('buildSummary keeps to its budget and counts what it left out', () => {
  const files = Array.from({ length: 200 }, (_, i) => ({ path: `pkg/module_${i}.py`, symbols: [{ name: `Thing${i}`, line: 0, kind: 'class' as const }] }));
  const s = buildSummary({ manifests: [], files, rootFiles: [], budget: 1000 });
  assert.ok(s.length <= 1100, `length ${s.length}`);
  assert.match(s, /… and \d+ more files/);
});

test('definitionWindow takes the definition with its decorators', () => {
  const py = 'import x\n\n@router.get("/users")\ndef list_users(db):\n    return db.query(User).all()\n\n\ndef other():\n    pass\n';
  assert.equal(definitionWindow(py, 3), '@router.get("/users")\ndef list_users(db):\n    return db.query(User).all()');
  const ts = 'export interface Invoice {\n  id: string;\n  cents: number;\n}\nexport const x = 1;\n';
  assert.equal(definitionWindow(ts, 0), 'export interface Invoice {\n  id: string;\n  cents: number;\n}');
});

test('identifiersNearEnd lists names nearest the cursor first', () => {
  assert.deepEqual(identifiersNearEnd('from app import models\ntarget_metadata = models'), ['models', 'target_metadata', 'import', 'app', 'from']);
});

test('importSpecifiers and resolveImport find workspace files', () => {
  const known = new Set(['app/__init__.py', 'app/database.py', 'app/models.py', 'alembic/env.py', 'src/lib/api.ts', 'src/lib/index.ts', 'src/ui/Button.tsx']);
  const env = 'from logging.config import fileConfig\nfrom app.database import Base, engine\nfrom app import models\nimport sqlalchemy\n';
  const specs = importSpecifiers('alembic/env.py', env);
  const resolved = specs.map((s) => resolveImport('alembic/env.py', s, known)).filter(Boolean);
  assert.deepEqual([...new Set(resolved)].sort(), ['app/__init__.py', 'app/database.py', 'app/models.py']);
  assert.equal(resolveImport('app/models.py', '.database', known), 'app/database.py');
  assert.equal(resolveImport('src/ui/Button.tsx', '../lib/api', known), 'src/lib/api.ts');
  assert.equal(resolveImport('src/ui/Button.tsx', '../lib', known), 'src/lib/index.ts');
  assert.equal(resolveImport('src/ui/Button.tsx', '@/lib/api', known), 'src/lib/api.ts');
  assert.equal(resolveImport('src/ui/Button.tsx', 'react', known), undefined);
});
