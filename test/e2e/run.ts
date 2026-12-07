// Downloads a separate copy of VS Code into .vscode-test/ and runs the suite inside it with only
// this extension enabled. Your own VS Code and its settings are not touched.
import { runTests } from '@vscode/test-electron';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * A small FastAPI + SQLAlchemy project opened as the workspace. Its names are unusual on purpose
 * (`Model`, `total_pence`), so Claude can only get them right from Ghostline's project context.
 */
function makeProject(dir: string): void {
  const files: Record<string, string> = {
    'requirements.txt': 'fastapi\nuvicorn\nsqlalchemy\nalembic\npydantic\n',
    'alembic.ini': '[alembic]\nscript_location = alembic\n',
    '.env': 'SHOP_SECRET=do-not-send\n',
    'app/__init__.py': '',
    'app/database.py': [
      'from sqlalchemy import create_engine',
      'from sqlalchemy.orm import declarative_base, sessionmaker',
      '',
      'SHOP_DB_URL = "sqlite:///./shop.db"',
      '',
      'engine = create_engine(SHOP_DB_URL, connect_args={"check_same_thread": False})',
      'ShopSession = sessionmaker(bind=engine)',
      'Model = declarative_base()',
      '',
    ].join('\n'),
    'app/schemas.py': [
      'from pydantic import BaseModel',
      '',
      '',
      'class OrderOut(BaseModel):',
      '    order_ref: str',
      '    total_pence: int',
      '    placed_by_email: str',
      '',
    ].join('\n'),
    'app/models.py': [
      'from sqlalchemy import Column, Integer, String',
      'from app.database import Model',
      '',
      '',
      'class Order(Model):',
      '    __tablename__ = "orders"',
      '    id = Column(Integer, primary_key=True)',
      '    ref = Column(String, unique=True)',
      '    pence = Column(Integer)',
      '    email = Column(String)',
      '',
    ].join('\n'),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  mkdirSync(join(dir, 'alembic'), { recursive: true });
  mkdirSync(join(dir, 'app', 'routers'), { recursive: true });
}

async function main() {
  const root = resolve(__dirname, '../../..');
  const userData = mkdtempSync(join(tmpdir(), 'ghostline-e2e-'));
  const project = mkdtempSync(join(tmpdir(), 'ghostline-e2e-project-'));
  makeProject(project);
  console.log(`Ghostline log: ${join(userData, 'ghostline.log')}`);
  await runTests({
    // GHOSTLINE_VSCODE picks the VS Code version (e.g. 1.148.0); default: the latest stable.
    version: process.env.GHOSTLINE_VSCODE || undefined,
    extensionDevelopmentPath: root,
    extensionTestsPath: resolve(__dirname, 'suite'),
    extensionTestsEnv: { GHOSTLINE_LOG_FILE: join(userData, 'ghostline.log'), GHOSTLINE_DEBUG: '1' },
    launchArgs: [project, '--disable-workspace-trust', '--disable-extensions', '--user-data-dir', userData, '--skip-welcome', '--skip-release-notes'],
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
