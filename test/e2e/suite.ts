// Runs inside the test copy of VS Code. Each case puts the cursor somewhere, waits for Ghostline's
// ghost text, accepts it with the real "accept inline suggestion" command, and checks the file.
import * as vscode from 'vscode';
import assert from 'node:assert/strict';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function open(language: string, content: string, line: number, character: number) {
  const doc = await vscode.workspace.openTextDocument({ language, content });
  const editor = await vscode.window.showTextDocument(doc);
  const pos = new vscode.Position(line, character);
  editor.selection = new vscode.Selection(pos, pos);
  return { doc, editor };
}

/** Accepts whatever inline suggestion shows up within `ms`; returns the document text after. */
async function acceptSuggestion(doc: vscode.TextDocument, ms: number, retrigger: boolean): Promise<string> {
  const before = doc.getText();
  const deadline = Date.now() + ms;
  let lastTrigger = 0;
  while (Date.now() < deadline) {
    if (retrigger && Date.now() - lastTrigger > 6000) {
      await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
      lastTrigger = Date.now();
    }
    await sleep(300);
    await vscode.commands.executeCommand('editor.action.inlineSuggest.commit');
    if (doc.getText() !== before) return doc.getText();
  }
  return doc.getText();
}

async function check(name: string, fn: () => Promise<void>, failures: string[]) {
  const t = Date.now();
  try {
    await fn();
    console.log(`  ✔ ${name} (${Date.now() - t} ms)`);
  } catch (err) {
    failures.push(name);
    console.log(`  ✘ ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  await sleep(1500); // let the follow-up request after an accept settle before the editor goes away
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('local.ghostline');
  assert.ok(ext, 'extension is installed in the test instance');
  await ext.activate();
  await vscode.workspace.getConfiguration('editor').update('inlineSuggest.enabled', true, vscode.ConfigurationTarget.Global);
  const failures: string[] = [];
  console.log('Ghostline e2e');

  await check('manual trigger completes a reduce call mid-line', async () => {
    const content = 'function sum(xs: number[]): number {\n  return xs.reduce(\n}\n';
    const { doc } = await open('typescript', content, 1, '  return xs.reduce('.length);
    const after = await acceptSuggestion(doc, 25_000, true);
    const line = after.split('\n')[1];
    console.log(`    line 2 is now: ${JSON.stringify(line)}`);
    assert.notEqual(after, content, 'a suggestion was accepted');
    assert.match(line, /\+/, 'the completion adds the numbers');
    assert.equal(after.split('\n').filter((l) => l.trim() === '}').length, 1, 'no duplicated closing brace');
  }, failures);

  await check('typing triggers a suggestion on its own', async () => {
    const content = 'interface User {\n  id: string;\n  name: string;\n}\n\nfunction greet(user: User): string {\n  \n}\n';
    const { doc } = await open('typescript', content, 6, 2);
    await vscode.commands.executeCommand('type', { text: 'return ' });
    const after = await acceptSuggestion(doc, 20_000, false);
    const line = after.split('\n')[6];
    console.log(`    line 7 is now: ${JSON.stringify(line)}`);
    assert.match(line, /^\s+return .*name/, 'the completion uses user.name');
  }, failures);

  await check('uses names from another open file, and undo brings the suggestion back from cache', async () => {
    const types = await vscode.workspace.openTextDocument({
      language: 'typescript',
      content: 'export interface Invoice {\n  invoiceNumber: string;\n  amountDueCents: number;\n  customerEmailAddress: string;\n}\n',
    });
    await vscode.window.showTextDocument(types, { preview: false });
    const content = 'function amountDue(invoice: Invoice): number {\n  return invoice.\n}\n';
    const { doc } = await open('typescript', content, 1, '  return invoice.'.length);
    const after = await acceptSuggestion(doc, 25_000, true);
    const line = after.split('\n')[1];
    console.log(`    line 2 is now: ${JSON.stringify(line)}`);
    assert.match(line, /amountDueCents/, 'the field name comes from the other file');

    await vscode.commands.executeCommand('undo');
    assert.equal(doc.getText(), content);
    const t = Date.now();
    const again = await acceptSuggestion(doc, 3_000, true);
    console.log(`    after undo: back in ${Date.now() - t} ms`);
    assert.equal(again.split('\n')[1], line, 'the same suggestion comes back from the cache');
  }, failures);

  await check('stays quiet in plain text', async () => {
    const content = 'Shopping list:\n- ';
    const { doc } = await open('plaintext', content, 1, 2);
    const after = await acceptSuggestion(doc, 5_000, true);
    assert.equal(after, content);
  }, failures);

  await check('turning it off stops suggestions', async () => {
    await vscode.workspace.getConfiguration('ghostline').update('enabled', false, vscode.ConfigurationTarget.Global);
    try {
      const content = 'const double = (n: number) => \n';
      const { doc } = await open('typescript', content, 0, 'const double = (n: number) => '.length);
      const after = await acceptSuggestion(doc, 5_000, true);
      assert.equal(after, content);
    } finally {
      await vscode.workspace.getConfiguration('ghostline').update('enabled', true, vscode.ConfigurationTarget.Global);
    }
  }, failures);

  await check('works again after turning it back on', async () => {
    const content = 'const double = (n: number) => \n';
    const { doc } = await open('typescript', content, 0, 'const double = (n: number) => '.length);
    const after = await acceptSuggestion(doc, 25_000, true);
    console.log(`    line 1 is now: ${JSON.stringify(after.split('\n')[0])}`);
    assert.match(after.split('\n')[0], /n \* 2|2 \* n|n \+ n/);
  }, failures);

  await check('the status bar menu changes a setting', async () => {
    const cfg = () => vscode.workspace.getConfiguration('ghostline');
    assert.equal(cfg().get('debounceMs'), 150);
    const menu = vscode.commands.executeCommand('ghostline.menu');
    await sleep(800);
    // Items: Turn off, Model, Wait before asking, (separator), Show log, Restart, All settings.
    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
    await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await sleep(800);
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem'); // 75 ms is first
    await menu;
    await sleep(300);
    try {
      assert.equal(cfg().get('debounceMs'), 75);
    } finally {
      await cfg().update('debounceMs', undefined, vscode.ConfigurationTarget.Global);
    }
  }, failures);

  // The rest runs in the FastAPI test project opened as the workspace (see run.ts).
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(root, 'the test project is open');
  const openInProject = async (path: string, content: string, line: number, character: number) => {
    const uri = vscode.Uri.joinPath(root, path);
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc);
    const pos = new vscode.Position(line, character);
    editor.selection = new vscode.Selection(pos, pos);
    return { doc, editor };
  };

  await check('the project overview lists dependencies and names, and leaves .env out', async () => {
    const until = Date.now() + 10_000;
    let text = '';
    while (Date.now() < until) {
      await vscode.commands.executeCommand('ghostline.showOverview');
      text = vscode.window.activeTextEditor?.document.getText() ?? '';
      if (text.includes('app/schemas.py')) break;
      await sleep(500);
    }
    console.log(`    overview:\n${text.split('\n').map((l) => `      ${l}`).join('\n')}`);
    assert.match(text, /requirements\.txt: fastapi, uvicorn, sqlalchemy, alembic, pydantic/);
    assert.match(text, /app\/database\.py: SHOP_DB_URL = "sqlite:\/\/\/\.\/shop\.db", .*Model/);
    assert.match(text, /alembic\.ini/);
    assert.doesNotMatch(text, /\.env|do-not-send/);
  }, failures);

  await check('alembic env.py: imports the oddly named base class from the overview', async () => {
    const content = [
      'from logging.config import fileConfig',
      '',
      'from alembic import context',
      'from sqlalchemy import engine_from_config, pool',
      '',
      'from app.database import ',
      '',
      'config = context.config',
      'if config.config_file_name is not None:',
      '    fileConfig(config.config_file_name)',
      '',
    ].join('\n');
    const { doc } = await openInProject('alembic/env.py', content, 5, 'from app.database import '.length);
    const after = await acceptSuggestion(doc, 25_000, true);
    const line = after.split('\n')[5];
    console.log(`    line 6 is now: ${JSON.stringify(line)}`);
    assert.match(line, /\bModel\b/, 'imports Model, the declarative base this project uses');
  }, failures);

  await check('router: fills a schema from a file that is not open', async () => {
    const content = [
      'from fastapi import APIRouter',
      'from app.schemas import OrderOut',
      '',
      'router = APIRouter()',
      '',
      '',
      '@router.get("/orders/{ref}")',
      'def read_order(ref: str) -> OrderOut:',
      '    order = load(ref)',
      '    return OrderOut(',
      '',
    ].join('\n');
    const { doc } = await openInProject('app/routers/orders.py', content, 9, '    return OrderOut('.length);
    const after = await acceptSuggestion(doc, 25_000, true);
    const filled = after.split('\n').slice(9).join('\n');
    console.log(`    now: ${JSON.stringify(filled)}`);
    assert.match(filled, /total_pence/, 'uses the field name from app/schemas.py');
  }, failures);

  if (failures.length) throw new Error(`${failures.length} e2e check(s) failed: ${failures.join(', ')}`);
}
