import * as vscode from 'vscode';
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { bestWindow, buildPrompt, cleanCompletion, isMidWord, takePrefix, takeSuffix, type Snippet } from './prompt';
import { ClaudeSession, type SessionStatus } from './session';
import { EditTracker } from './edits';
import { makeMatcher } from './project';
import { ProjectIndex } from './workspace';

interface Settings {
  enabled: boolean;
  model: string;
  claudePath: string;
  debounceMs: number;
  restartAfter: number;
  timeoutMs: number;
  prefixLines: number;
  suffixLines: number;
  relatedFiles: number;
  projectContext: boolean;
  recentEdits: number;
  exclude: string[];
  disabledLanguages: string[];
}

const DEFAULT_EXCLUDE = ['**/.env*', '**/*.pem', '**/*.key', '**/*.p12', '**/id_rsa*', '**/*secret*', '**/*credential*'];

function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration('ghostline');
  return {
    enabled: c.get('enabled', true),
    model: c.get('model', 'haiku'),
    claudePath: c.get('claudePath', ''),
    debounceMs: c.get('debounceMs', 150),
    restartAfter: c.get('restartAfter', 10),
    timeoutMs: c.get('timeoutMs', 15000),
    prefixLines: c.get('prefixLines', 80),
    suffixLines: c.get('suffixLines', 20),
    relatedFiles: c.get('relatedFiles', 4),
    projectContext: c.get('projectContext', true),
    recentEdits: c.get('recentEdits', 3),
    exclude: c.get('exclude', DEFAULT_EXCLUDE),
    disabledLanguages: c.get('disabledLanguages', []),
  };
}

/** The last suggestion, so typing the characters it predicted doesn't trigger a new request. */
interface LastSuggestion {
  uri: string;
  textBefore: string;
  text: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Recent answers by exact prompt, so undo, backspace-and-retype or moving back costs nothing. */
class PromptCache {
  private map = new Map<string, string | null>();
  constructor(private size = 64) {}
  get(key: string): string | null | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, value: string | null): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.size) this.map.delete(this.map.keys().next().value as string);
  }
  clear(): void {
    this.map.clear();
  }
}

/** Families of languages whose files are worth reading for each other. */
const FAMILY: Record<string, string> = {
  typescript: 'js', typescriptreact: 'js', javascript: 'js', javascriptreact: 'js', vue: 'js', svelte: 'js',
  c: 'c', cpp: 'c', 'objective-c': 'c', 'objective-cpp': 'c',
};
const family = (id: string) => FAMILY[id] ?? id;

/** Most characters of code from other files in one request, so the prompt stays quick to read. */
const RELATED_CHARS = 5000;

/** Code from other open files that shares the most names with the lines around the cursor. */
function relatedSnippets(document: vscode.TextDocument, query: string, max: number, excluded: (doc: vscode.TextDocument) => boolean): Snippet[] {
  if (max <= 0) return [];
  const visible = new Set(vscode.window.visibleTextEditors.map((e) => e.document.uri.toString()));
  const found: (Snippet & { score: number; visible: boolean })[] = [];
  for (const doc of vscode.workspace.textDocuments) {
    if (doc === document || doc.isClosed || family(doc.languageId) !== family(document.languageId)) continue;
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') continue;
    if (excluded(doc)) continue;
    const text = doc.getText();
    if (text.length > 300_000) continue;
    const best = bestWindow(text, query, 20);
    if (best) found.push({ fileName: vscode.workspace.asRelativePath(doc.uri), text: best.text, score: best.score, visible: visible.has(doc.uri.toString()) });
  }
  return found
    .sort((a, b) => b.score + (b.visible ? 0.05 : 0) - (a.score + (a.visible ? 0.05 : 0)))
    .slice(0, max)
    .map(({ fileName, text }) => ({ fileName, text }));
}

/** Project snippets first (they are picked by name), then similar open files, within the limits. */
function mergeSnippets(lists: Snippet[][], max: number): Snippet[] {
  const out: Snippet[] = [];
  const seen = new Set<string>();
  let chars = 0;
  for (const s of lists.flat()) {
    if (out.length >= max) break;
    const key = `${s.fileName}\n${s.text}`;
    if (seen.has(key) || chars + s.text.length > RELATED_CHARS) continue;
    seen.add(key);
    chars += s.text.length;
    out.push(s);
  }
  return out;
}

export function activate(context: vscode.ExtensionContext): void {
  let settings = readSettings();
  let isExcludedPath = makeMatcher(settings.exclude);
  const isExcluded = (doc: vscode.TextDocument) =>
    doc.uri.scheme === 'file' && isExcludedPath(vscode.workspace.asRelativePath(doc.uri));
  const output = vscode.window.createOutputChannel('Ghostline');
  // GHOSTLINE_LOG_FILE copies the log to a file; the e2e tests use it to show what happened.
  const logFile = process.env.GHOSTLINE_LOG_FILE;
  // GHOSTLINE_DEBUG=1 also logs every request, cancel and interrupt.
  const debug = process.env.GHOSTLINE_DEBUG === '1' ? (line: string) => log(`debug: ${line}`) : () => {};
  const log = (line: string) => {
    const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
    output.appendLine(stamped);
    if (logFile) appendFileSync(logFile, stamped + '\n');
  };

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'ghostline.menu';
  status.show();
  let sessionStatus: SessionStatus = 'stopped';
  let statusDetail = '';
  const render = () => {
    const name = settings.model.charAt(0).toUpperCase() + settings.model.slice(1);
    if (!settings.enabled) {
      status.text = '$(circle-slash) Ghostline';
      status.tooltip = 'Ghostline is off. Click for options.';
    } else if (sessionStatus === 'error') {
      status.text = '$(warning) Ghostline';
      status.tooltip = `${statusDetail}\nClick for options.`;
    } else if (sessionStatus === 'busy') {
      status.text = `$(loading~spin) ${name}`;
      status.tooltip = 'Ghostline is asking Claude for a completion.';
    } else {
      status.text = `$(sparkle) ${name}`;
      status.tooltip = `Ghostline: completions from Claude ${name} through Claude Code. Click for options.`;
    }
  };

  const session = new ClaudeSession({
    claudePath: settings.claudePath,
    model: settings.model,
    restartAfter: settings.restartAfter,
    timeoutMs: settings.timeoutMs,
    log,
    debug,
    overview: '',
    onStatus: (s, detail) => {
      sessionStatus = s;
      statusDetail = detail ?? '';
      render();
      if (s === 'error' && detail) void vscode.window.showWarningMessage(`Ghostline: ${detail}`);
    },
  });
  render();

  // The project overview goes into the system prompt; a changed one starts a fresh session.
  const index = new ProjectIndex({
    log,
    isExcluded: (rel) => isExcludedPath(rel),
    onOverview: (overview) => session.setOverview(settings.projectContext ? overview : ''),
  });
  const startIndex = () => {
    if (!settings.enabled || !settings.projectContext) {
      index.stop();
      return Promise.resolve();
    }
    return index.start();
  };
  // Warm up once the first overview is ready (or after 3 s), so the warm session already has it.
  void Promise.race([startIndex(), sleep(3000)]).then(() => {
    if (settings.enabled) session.warm();
  });

  // Recent edits, as before/after lines, so completions can continue what the user is doing.
  const edits = new EditTracker();
  const trackable = (doc: vscode.TextDocument) =>
    (doc.uri.scheme === 'file' || doc.uri.scheme === 'untitled') &&
    !settings.disabledLanguages.includes(doc.languageId) &&
    !isExcluded(doc);
  const editKey = (doc: vscode.TextDocument) => (doc.isUntitled ? doc.uri.toString() : vscode.workspace.asRelativePath(doc.uri));
  for (const doc of vscode.workspace.textDocuments) if (trackable(doc)) edits.track(editKey(doc), doc.getText());

  let last: LastSuggestion | undefined;
  const cache = new PromptCache();

  const provider: vscode.InlineCompletionItemProvider = {
    async provideInlineCompletionItems(document, position, ctx, token) {
      if (!settings.enabled || settings.disabledLanguages.includes(document.languageId) || isExcluded(document)) return [];
      // Leave the suggest widget alone while it is open.
      if (ctx.selectedCompletionInfo) return [];

      const line = document.lineAt(position.line).text;
      const lineBefore = line.slice(0, position.character);
      const lineAfter = line.slice(position.character);
      if (isMidWord(lineAfter)) return [];

      const textBefore = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
      const uri = document.uri.toString();

      // The user typed exactly what the last suggestion predicted: show the rest, no new request.
      if (last && last.uri === uri && textBefore.startsWith(last.textBefore)) {
        const typed = textBefore.slice(last.textBefore.length);
        if (typed.length > 0 && last.text.startsWith(typed) && typed.length < last.text.length) {
          return [new vscode.InlineCompletionItem(last.text.slice(typed.length), new vscode.Range(position, position))];
        }
      }

      const manual = ctx.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
      const end = document.lineAt(document.lineCount - 1).range.end;
      const textAfter = document.getText(new vscode.Range(position, end));
      const prefix = takePrefix(textBefore, settings.prefixLines);
      const suffix = takeSuffix(textAfter, settings.suffixLines);
      const fileName = document.isUntitled ? 'untitled' : basename(document.fileName);
      // The cache key leaves the related snippets out: they change when other files do, the answer rarely does.
      const key = `${uri}\n${buildPrompt({ fileName, languageId: document.languageId, prefix, suffix })}`;
      const item = (text: string) => {
        last = { uri, textBefore, text };
        const it = new vscode.InlineCompletionItem(text, new vscode.Range(position, position));
        it.command = { command: 'ghostline.accepted', title: 'Ghostline: next suggestion', arguments: [uri] };
        return it;
      };

      const cached = cache.get(key);
      if (typeof cached === 'string') {
        log(`from cache, ${document.languageId}, ${cached.length} chars`);
        return [item(cached)];
      }
      if (cached === null && !manual) return [];

      if (!manual) {
        await sleep(settings.debounceMs);
        if (token.isCancellationRequested) return [];
      }

      const query = takePrefix(textBefore, 15);
      const here = editKey(document);
      const related = mergeSnippets(
        [
          settings.projectContext ? index.snippets(document, query, settings.relatedFiles) : [],
          relatedSnippets(document, query, settings.relatedFiles, isExcluded),
        ],
        settings.relatedFiles,
      );
      const prompt = buildPrompt({
        fileName,
        languageId: document.languageId,
        prefix,
        suffix,
        related,
        // The edit the cursor is in is already in the prompt.
        edits: edits.describe(settings.recentEdits, (r) => r.file === here && r.start <= position.line && position.line <= r.start + r.afterLen),
      });
      debug(`prompt ${prompt.length} chars, ${related.length} related snippets: ${related.map((r) => r.fileName).join(', ')}`);

      const abort = new AbortController();
      const sub = token.onCancellationRequested(() => abort.abort());
      const asked = Date.now();
      debug(`ask line ${position.line + 1}:${position.character + 1} (${manual ? 'manual' : 'auto'})`);
      try {
        const result = await session.complete(prompt, abort.signal);
        if (!result) {
          debug(`no answer after ${Date.now() - asked} ms${token.isCancellationRequested ? ' (cancelled by VS Code)' : ''}`);
          return [];
        }
        const text = cleanCompletion(result.text, lineBefore, suffix);
        cache.set(key, text);
        log(`${result.ms} ms, ${document.languageId}, ${text ? `${text.length} chars` : 'nothing to insert'}`);
        if (token.isCancellationRequested) debug('answer arrived after VS Code cancelled the request');
        if (!text || token.isCancellationRequested) return [];
        return [item(text)];
      } finally {
        sub.dispose();
      }
    },
  };

  context.subscriptions.push(
    output,
    status,
    { dispose: () => session.dispose() },
    index,
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (trackable(doc)) edits.track(editKey(doc), doc.getText());
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && trackable(e.document)) edits.change(editKey(e.document), e.document.getText());
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => edits.forget(editKey(doc))),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void startIndex()),
    vscode.commands.registerCommand('ghostline.showOverview', async () => {
      const text = settings.projectContext
        ? index.overview || '(nothing yet: open a folder, or wait for the scan to finish)'
        : '(off: ghostline.projectContext is false)';
      const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: `What Ghostline tells Claude about this project:\n\n${text}\n` });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, provider),
    vscode.commands.registerCommand('ghostline.toggle', async () => {
      await vscode.workspace
        .getConfiguration('ghostline')
        .update('enabled', !settings.enabled, vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('ghostline.restart', () => {
      log('restart requested');
      session.restart();
    }),
    vscode.commands.registerCommand('ghostline.showLog', () => output.show()),
    // After a suggestion is accepted, ask for the next one right away instead of after the wait.
    vscode.commands.registerCommand('ghostline.accepted', (uri: string) => {
      const editor = vscode.window.activeTextEditor;
      if (!settings.enabled || !editor || editor.document.isClosed || editor.document.uri.toString() !== uri) return;
      void vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    }),
    vscode.commands.registerCommand('ghostline.menu', () => showMenu(() => settings)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('ghostline')) return;
      const before = settings;
      settings = readSettings();
      isExcludedPath = makeMatcher(settings.exclude);
      cache.clear();
      session.update({
        claudePath: settings.claudePath,
        model: settings.model,
        restartAfter: settings.restartAfter,
        timeoutMs: settings.timeoutMs,
      });
      // Stop first: clearing the overview of a running session would start a fresh one.
      if (!settings.enabled && before.enabled) session.stop();
      const rescan =
        before.enabled !== settings.enabled ||
        before.projectContext !== settings.projectContext ||
        JSON.stringify(before.exclude) !== JSON.stringify(settings.exclude);
      const scanned = rescan ? startIndex() : Promise.resolve();
      if (!settings.projectContext) session.setOverview('');
      if (settings.enabled && !before.enabled) {
        // Start once the overview is back, so the new session doesn't restart for it a moment later.
        void Promise.race([scanned, sleep(3000)]).then(() => session.restart());
      } else if (settings.enabled && (before.model !== settings.model || before.claudePath !== settings.claudePath)) {
        session.restart();
      }
      render();
    }),
  );
}

const MODELS = [
  { value: 'haiku', label: 'Haiku', detail: 'Recommended: fastest, about 0.8 s per suggestion' },
  { value: 'sonnet', label: 'Sonnet', detail: 'Smarter, about 1-2 s and less steady' },
  { value: 'opus', label: 'Opus', detail: 'Most capable, slowest, uses the most of your plan' },
];
const WAITS = [
  { value: 75, label: '75 ms', detail: 'Fastest, most requests while you type' },
  { value: 150, label: '150 ms', detail: 'Default' },
  { value: 300, label: '300 ms', detail: 'Fewer requests' },
  { value: 600, label: '600 ms', detail: 'Only when you really pause' },
];

const update = (key: string, value: unknown) =>
  vscode.workspace.getConfiguration('ghostline').update(key, value, vscode.ConfigurationTarget.Global);

/** The menu behind the status bar item. Every choice writes the normal ghostline.* settings. */
async function showMenu(current: () => Settings): Promise<void> {
  const s = current();
  const model = MODELS.find((m) => m.value === s.model)?.label ?? s.model;
  type Item = vscode.QuickPickItem & { run?: () => Thenable<unknown> | void };
  const items: Item[] = [
    s.enabled
      ? { label: '$(circle-slash) Turn Ghostline off', run: () => update('enabled', false) }
      : { label: '$(sparkle) Turn Ghostline on', run: () => update('enabled', true) },
    { label: '$(hubot) Model', description: model, run: () => pickModel(s.model) },
    { label: '$(watch) Wait before asking', description: `${s.debounceMs} ms`, run: () => pickWait(s.debounceMs) },
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(output) Show log', run: () => vscode.commands.executeCommand('ghostline.showLog') },
    { label: '$(book) Show project overview', description: 'what Claude is told about this project', run: () => vscode.commands.executeCommand('ghostline.showOverview') },
    { label: '$(debug-restart) Restart', description: 'start a fresh Claude session', run: () => vscode.commands.executeCommand('ghostline.restart') },
    { label: '$(gear) All settings…', run: () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.ghostline') },
  ];
  const picked = await vscode.window.showQuickPick(items, { title: 'Ghostline', placeHolder: 'Choose an option' });
  await picked?.run?.();
}

async function pickModel(currentModel: string): Promise<void> {
  const items = MODELS.map((m) => ({
    label: `${m.value === currentModel ? '$(check)' : '$(blank)'} ${m.label}`,
    detail: m.detail,
    value: m.value,
  }));
  const picked = await vscode.window.showQuickPick(items, { title: 'Ghostline: Model' });
  if (picked && picked.value !== currentModel) await update('model', picked.value);
}

async function pickWait(currentMs: number): Promise<void> {
  const options = WAITS.some((w) => w.value === currentMs)
    ? WAITS
    : [...WAITS, { value: currentMs, label: `${currentMs} ms`, detail: 'Current custom value' }];
  const items = options.map((w) => ({
    label: `${w.value === currentMs ? '$(check)' : '$(blank)'} ${w.label}`,
    detail: w.detail,
    value: w.value,
  }));
  const picked = await vscode.window.showQuickPick(items, { title: 'Ghostline: Wait before asking' });
  if (picked && picked.value !== currentMs) await update('debounceMs', picked.value);
}

export function deactivate(): void {
  // Disposables registered in activate() stop the claude process.
}
