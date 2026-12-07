// Keeps an index of the workspace: dependencies, the top-level names each code file defines, and
// the files' text. From it come the project overview (in the system prompt) and, per request,
// the code behind the names near the cursor and the files the current file imports.

import * as vscode from 'vscode';
import { bestWindow, type Snippet } from './prompt';
import {
  CODE_EXTENSIONS, MANIFESTS, SKIP_DIRS, buildSummary, definitionWindow, identifiersNearEnd, importSpecifiers,
  isManifest, langOf, parseManifest, resolveImport, topLevelSymbols, type SymbolDef,
} from './project';

interface Entry {
  symbols: SymbolDef[];
  text?: string;
}

export interface IndexOptions {
  log: (line: string) => void;
  /** True for workspace paths that must never be read or sent (ghostline.exclude). */
  isExcluded: (relativePath: string) => boolean;
  /** Called with the new overview when it changes. */
  onOverview: (overview: string) => void;
}

const MAX_FILES = 3000;
const MAX_FILE_BYTES = 200_000;
const MAX_TEXT_TOTAL = 40_000_000;
const CODE_GLOB = `**/*.{${CODE_EXTENSIONS.join(',')}}`;
const MANIFEST_GLOB = `**/{${MANIFESTS.join(',')},requirements*.txt}`;
const SKIP_GLOB = `**/{${SKIP_DIRS.join(',')}}/**`;
const SKIP_SEGMENT = new RegExp(`(^|/)(${SKIP_DIRS.map((d) => d.replace(/\./g, '\\.')).join('|')})/`);

export class ProjectIndex implements vscode.Disposable {
  private files = new Map<string, Entry>();
  private manifests = new Map<string, string[]>();
  private rootFiles: string[] = [];
  private byName = new Map<string, { path: string; line: number }[]>();
  private textBytes = 0;
  private overviewText = '';
  private rebuildTimer?: NodeJS.Timeout;
  private watchers: vscode.Disposable[] = [];
  private scanning?: Promise<void>;
  private generation = 0;

  constructor(private opts: IndexOptions) {}

  get overview(): string {
    return this.overviewText;
  }

  /** Scans the workspace (again) and starts watching it. Resolves when the first overview is ready. */
  start(): Promise<void> {
    this.stopWatching();
    const gen = ++this.generation;
    this.files.clear();
    this.manifests.clear();
    this.byName.clear();
    this.textBytes = 0;
    this.scanning = this.scan(gen).catch((err) => this.opts.log(`project scan failed: ${String(err)}`));
    this.watch();
    return this.scanning;
  }

  stop(): void {
    this.generation++;
    this.stopWatching();
    this.files.clear();
    this.manifests.clear();
    this.byName.clear();
    this.rootFiles = [];
    this.textBytes = 0;
    this.setOverview('');
  }

  dispose(): void {
    this.stop();
    clearTimeout(this.rebuildTimer);
  }

  private rel(uri: vscode.Uri): string {
    return vscode.workspace.asRelativePath(uri);
  }

  private wanted(uri: vscode.Uri): boolean {
    if (uri.scheme !== 'file') return false;
    const rel = this.rel(uri);
    return !SKIP_SEGMENT.test(rel) && !this.opts.isExcluded(rel);
  }

  private async scan(gen: number): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      this.setOverview('');
      return;
    }
    const started = Date.now();
    const [code, manifests] = await Promise.all([
      vscode.workspace.findFiles(CODE_GLOB, SKIP_GLOB, MAX_FILES),
      vscode.workspace.findFiles(MANIFEST_GLOB, SKIP_GLOB, 50),
    ]);
    const rootFiles: string[] = [];
    for (const folder of folders) {
      try {
        for (const [name, type] of await vscode.workspace.fs.readDirectory(folder.uri)) {
          if (type !== vscode.FileType.File || name.startsWith('.') || langOf(name) || isManifest(name)) continue;
          const uri = vscode.Uri.joinPath(folder.uri, name);
          if (this.wanted(uri)) rootFiles.push(this.rel(uri));
        }
      } catch {
        // unreadable folder: skip it
      }
    }
    if (gen !== this.generation) return;
    this.rootFiles = rootFiles.sort();

    const queue = [...manifests, ...code].filter((u) => this.wanted(u));
    const workers = Array.from({ length: 16 }, async () => {
      for (let uri = queue.shift(); uri; uri = queue.shift()) {
        if (gen !== this.generation) return;
        await this.readFile(uri);
      }
    });
    await Promise.all(workers);
    if (gen !== this.generation) return;
    this.rebuild();
    this.opts.log(
      `project indexed in ${Date.now() - started} ms: ${this.files.size} code files, ${this.manifests.size} dependency files, overview ${this.overviewText.length} chars`,
    );
  }

  private async readFile(uri: vscode.Uri): Promise<void> {
    const rel = this.rel(uri);
    let text: string;
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > MAX_FILE_BYTES) {
        this.remove(rel);
        return;
      }
      text = new TextDecoder().decode(bytes);
    } catch {
      this.remove(rel);
      return;
    }
    if (isManifest(rel)) {
      this.manifests.set(rel, parseManifest(rel, text));
      return;
    }
    this.remove(rel);
    const symbols = topLevelSymbols(rel, text);
    const keepText = this.textBytes + text.length < MAX_TEXT_TOTAL;
    if (keepText) this.textBytes += text.length;
    this.files.set(rel, { symbols, text: keepText ? text : undefined });
    for (const s of symbols) {
      const list = this.byName.get(s.name) ?? [];
      list.push({ path: rel, line: s.line });
      this.byName.set(s.name, list);
    }
  }

  private remove(rel: string): void {
    this.manifests.delete(rel);
    const old = this.files.get(rel);
    if (!old) return;
    if (old.text) this.textBytes -= old.text.length;
    this.files.delete(rel);
    for (const s of old.symbols) {
      const list = (this.byName.get(s.name) ?? []).filter((d) => d.path !== rel);
      if (list.length) this.byName.set(s.name, list);
      else this.byName.delete(s.name);
    }
  }

  private watch(): void {
    if (!vscode.workspace.workspaceFolders?.length) return;
    const onChange = async (uri: vscode.Uri) => {
      if (!this.wanted(uri)) return;
      const gen = this.generation;
      await this.readFile(uri);
      if (gen === this.generation) this.scheduleRebuild();
    };
    const onDelete = (uri: vscode.Uri) => {
      this.remove(this.rel(uri));
      this.scheduleRebuild();
    };
    for (const glob of [CODE_GLOB, MANIFEST_GLOB]) {
      const w = vscode.workspace.createFileSystemWatcher(glob);
      w.onDidCreate(onChange);
      w.onDidChange(onChange);
      w.onDidDelete(onDelete);
      this.watchers.push(w);
    }
  }

  private stopWatching(): void {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
  }

  private scheduleRebuild(): void {
    clearTimeout(this.rebuildTimer);
    this.rebuildTimer = setTimeout(() => this.rebuild(), 1500);
  }

  private rebuild(): void {
    const overview = buildSummary({
      manifests: [...this.manifests].map(([path, deps]) => ({ path, deps })).sort((a, b) => a.path.localeCompare(b.path)),
      files: [...this.files].map(([path, e]) => ({ path, symbols: e.symbols, text: langOf(path) === 'js' ? e.text : undefined })),
      rootFiles: this.rootFiles,
    });
    this.setOverview(overview);
  }

  private setOverview(overview: string): void {
    if (overview === this.overviewText) return;
    this.overviewText = overview;
    this.opts.onOverview(overview);
  }

  /** The text of a workspace file: the open editor's (unsaved changes included) or the indexed copy. */
  private textOf(rel: string): string | undefined {
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isClosed && doc.uri.scheme === 'file' && this.rel(doc.uri) === rel) return doc.getText();
    }
    return this.files.get(rel)?.text;
  }

  /**
   * Code for the request at the cursor, best first: where the names near the cursor are defined,
   * then the parts of imported files that match what is being written.
   */
  snippets(document: vscode.TextDocument, query: string, max: number): Snippet[] {
    if (max <= 0 || !this.files.size) return [];
    const rel = this.rel(document.uri);
    const text = document.getText();
    const own = new Set(topLevelSymbols(rel, text).map((s) => s.name));
    const known = new Set(this.files.keys());
    const imported = new Set<string>();
    for (const spec of importSpecifiers(rel, text)) {
      const path = resolveImport(rel, spec, known);
      if (path && path !== rel) imported.add(path);
    }

    const out: Snippet[] = [];
    const used = new Set<string>();
    for (const name of identifiersNearEnd(query).slice(0, 40)) {
      if (out.length >= max) break;
      if (own.has(name)) continue;
      const defs = (this.byName.get(name) ?? []).filter((d) => d.path !== rel);
      // A name defined in many files (`main`, `handler`) says nothing about which one is meant.
      if (!defs.length || defs.length > 3) continue;
      const def = defs.find((d) => imported.has(d.path)) ?? defs[0];
      const key = `${def.path}:${name}`;
      if (used.has(key)) continue;
      const fileText = this.textOf(def.path);
      if (fileText === undefined) continue;
      // The open copy may have moved the definition since it was indexed.
      const line = topLevelSymbols(def.path, fileText).find((s) => s.name === name)?.line;
      if (line === undefined) continue;
      used.add(key);
      used.add(def.path);
      out.push({ fileName: def.path, text: definitionWindow(fileText, line) });
    }
    for (const path of imported) {
      if (out.length >= max) break;
      if (used.has(path)) continue;
      const fileText = this.textOf(path);
      const best = fileText === undefined ? null : bestWindow(fileText, query, 20);
      if (!best) continue;
      used.add(path);
      out.push({ fileName: path, text: best.text });
    }
    return out;
  }
}
