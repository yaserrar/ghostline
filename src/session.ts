// One long-lived `claude -p` process in stream-json mode. Completions are sent to it as user
// messages, so the process start-up cost is paid once instead of on every keystroke.
// No VS Code imports: this file is also exercised by the live test in plain Node.
//
// Speed notes (measured, see README):
// - The answer is taken from the streamed text as soon as the message ends, not from the
//   `result` line that comes after it.
// - A request that is no longer wanted is interrupted with a control message, so a newer one
//   never waits behind it. Interrupts are handled as soon as they arrive; the newer prompt is
//   written once the interrupted turn's `result` line is back (a few ms later). Only one prompt
//   is ever in the CLI: it merges queued prompts, which would break the one-result-per-prompt order.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { systemPrompt } from './prompt';

export type SessionStatus = 'stopped' | 'starting' | 'ready' | 'busy' | 'error';

export interface SessionOptions {
  /** Path to the `claude` binary; empty means "find it". */
  claudePath: string;
  model: string;
  /** Start a fresh process after this many completions, so the conversation stays small. */
  restartAfter: number;
  /** Give up on a completion after this long. */
  timeoutMs: number;
  /** Overview of the user's project, added to the system prompt (see setOverview). */
  overview?: string;
  log: (line: string) => void;
  /** Extra detail (requests, interrupts, results); a no-op unless debugging. */
  debug?: (line: string) => void;
  onStatus: (status: SessionStatus, detail?: string) => void;
}

export interface CompletionResult {
  text: string;
  ms: number;
}

interface Job {
  signal: AbortSignal;
  resolve: (result: CompletionResult | null) => void;
  startedAt: number;
  text: string;
  /** The caller has its answer (or null); later events for this job are ignored. */
  done: boolean;
  /** The warm-up turn: no spinner in the status bar. */
  quiet?: boolean;
}

/**
 * The first turn of a fresh process is 0.5-1 s slower than the rest (connection and session
 * set-up). A tiny turn right after start-up pays that cost before the user is waiting.
 */
const WARMUP_PROMPT = `File: warmup.txt (plaintext)\n\n${'<CURSOR>'}`;

const CANDIDATES = [
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
  join(homedir(), '.claude', 'local', 'claude'),
  join(homedir(), '.local', 'bin', 'claude'),
  join(homedir(), '.npm-global', 'bin', 'claude'),
];

/** VS Code started from the Dock does not get the shell PATH, so look in the usual places first. */
export function findClaude(configured: string): string {
  if (configured.trim()) return configured.trim();
  return CANDIDATES.find((p) => existsSync(p)) ?? 'claude';
}

export function claudeArgs(model: string, overview = ''): string[] {
  return [
    '-p',
    '--model', model,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    // Stream the answer token by token, so it can be used before the turn's `result` line.
    '--include-partial-messages',
    '--system-prompt', systemPrompt(overview),
    // A completion engine needs no tools, MCP servers or skills; leaving them out keeps the
    // prompt around 1k tokens instead of 20k+ and stops the model from acting on files.
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    // Claude Code turns thinking on for Haiku, which made it 4-5x slower (hundreds of hidden
    // tokens per completion). Your own hooks (SessionStart and so on) have nothing to do here.
    '--settings', JSON.stringify({ alwaysThinkingEnabled: false, disableAllHooks: true }),
    // Don't fill the Claude Code session history with completion chatter.
    '--no-session-persistence',
  ];
}

export class ClaudeSession {
  private proc?: ChildProcessWithoutNullStreams;
  /** The job written to the process, until its `result` line arrives. */
  private current?: Job;
  /** The newest request, waiting for the current turn to end. */
  private queued?: Job & { prompt: string };
  private timer?: NodeJS.Timeout;
  private turns = 0;
  private interrupts = 0;
  private recentCrashes: number[] = [];
  private failed = false;
  private disposed = false;
  /** The overview the running process was started with. */
  private spawnedOverview = '';
  private lastOverviewRestart = 0;
  private overviewTimer?: NodeJS.Timeout;
  private readonly cwd: string;

  constructor(private opts: SessionOptions) {
    // An empty folder, so no CLAUDE.md or project settings are picked up.
    this.cwd = join(tmpdir(), 'ghostline');
    mkdirSync(this.cwd, { recursive: true });
  }

  update(opts: Partial<SessionOptions>): void {
    this.opts = { ...this.opts, ...opts };
  }

  /** Starts (and warms up) the process ahead of the first completion. */
  warm(): void {
    if (!this.proc && !this.failed && !this.disposed) this.spawn(true);
  }

  /**
   * Asks for a completion. A newer request interrupts the one still running, whose promise
   * resolves to null: while the user keeps typing, only the latest text matters.
   */
  complete(prompt: string, signal: AbortSignal): Promise<CompletionResult | null> {
    if (signal.aborted || this.failed || this.disposed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const job = { prompt, signal, resolve, startedAt: Date.now(), text: '', done: false };
      signal.addEventListener('abort', () => {
        if (this.queued === job) {
          this.queued = undefined;
          this.settle(job, null);
        } else {
          this.interrupt(job);
        }
      }, { once: true });

      if (this.current) {
        this.interrupt(this.current);
        if (this.queued) this.settle(this.queued, null);
        this.queued = job;
        this.opts.onStatus('busy');
      } else {
        this.start(job);
      }
    });
  }

  private start(job: Job & { prompt: string }): void {
    if (!this.proc) this.spawn(false);
    const proc = this.proc;
    if (!proc) {
      this.settle(job, null);
      return;
    }
    this.current = job;
    job.startedAt = Date.now();
    if (!job.quiet) this.opts.onStatus('busy');
    proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: job.prompt } }) + '\n');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.opts.log(`no answer after ${this.opts.timeoutMs} ms, restarting claude`);
      this.kill();
    }, this.opts.timeoutMs);
  }

  /**
   * Sets the project overview. The system prompt is fixed for a process's lifetime, so a changed
   * overview needs a fresh process: it starts right away (with its warm-up) when nothing is
   * running, at most once every 30 s, otherwise after the current turn or at the next planned
   * restart.
   */
  setOverview(overview: string): void {
    this.opts.overview = overview;
    this.refreshOverview();
  }

  private overviewStale(): boolean {
    return !!this.proc && (this.opts.overview ?? '') !== this.spawnedOverview;
  }

  private refreshOverview(): void {
    clearTimeout(this.overviewTimer);
    if (!this.overviewStale() || this.failed || this.disposed) return;
    if (this.current || this.queued) return; // onResult tries again
    const wait = this.lastOverviewRestart + 30_000 - Date.now();
    if (wait > 0) {
      this.overviewTimer = setTimeout(() => this.refreshOverview(), wait);
      return;
    }
    this.lastOverviewRestart = Date.now();
    this.opts.log(`project overview changed (${(this.opts.overview ?? '').length} chars), starting a fresh session`);
    this.kill();
    this.spawn(true);
  }

  /** Kills the process and starts a fresh one. Also clears an error state. */
  restart(): void {
    this.failed = false;
    this.recentCrashes = [];
    this.kill();
    this.spawn(true);
  }

  /** Stops the process without disposing; restart() or the next completion starts it again. */
  stop(): void {
    this.kill();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.overviewTimer);
    this.kill();
  }

  /** Resolves the job with null and tells the CLI to stop working on it. */
  private interrupt(job: Job): void {
    if (job.done) return;
    this.settle(job, null);
    if (this.proc && this.current === job) {
      this.interrupts++;
      this.opts.debug?.(`interrupt sent (${job.quiet ? 'warm-up' : 'request'})`);
      const request = { type: 'control_request', request_id: `ghostline-${this.interrupts}`, request: { subtype: 'interrupt' } };
      this.proc.stdin.write(JSON.stringify(request) + '\n');
    }
  }

  private settle(job: Job, result: CompletionResult | null): void {
    if (job.done) return;
    job.done = true;
    job.resolve(job.signal.aborted ? null : result);
    if (this.proc && !this.queued && (!this.current || this.current.done)) this.opts.onStatus('ready');
  }

  /** A `result` line ends the current turn; then the queued request, if any, goes in. */
  private onResult(msg: { subtype?: string; result?: unknown; is_error?: boolean }): void {
    const job = this.current;
    this.current = undefined;
    clearTimeout(this.timer);
    this.opts.debug?.(`result ${msg.subtype ?? ''}${job ? '' : ' with no current job'}`);
    if (!job) return;
    this.turns++;
    if (!job.done) {
      if (msg.is_error || typeof msg.result !== 'string') {
        this.opts.log(`claude returned an error: ${String(msg.result ?? msg.subtype).slice(0, 300)}`);
        this.settle(job, null);
      } else {
        this.settle(job, { text: msg.result, ms: Date.now() - job.startedAt });
      }
    }
    const next = this.queued;
    this.queued = undefined;
    if (this.turns >= this.opts.restartAfter) {
      this.opts.log(`${this.turns} completions in this session, starting a fresh one`);
      this.kill();
      this.spawn(!next);
    }
    if (next && !next.done) this.start(next);
    else if (this.overviewStale()) this.refreshOverview();
  }

  private spawn(warmup: boolean): void {
    if (this.disposed || this.failed) return;
    const bin = findClaude(this.opts.claudePath);
    this.turns = 0;
    this.spawnedOverview = this.opts.overview ?? '';
    this.opts.onStatus('starting');
    this.opts.log(`starting ${bin} with model ${this.opts.model}${this.spawnedOverview ? `, project overview ${this.spawnedOverview.length} chars` : ''}`);

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(bin, claudeArgs(this.opts.model, this.spawnedOverview), { cwd: this.cwd, env: process.env });
    } catch (err) {
      this.fail(`could not start claude: ${String(err)}`);
      return;
    }
    this.proc = proc;
    // stream-json mode prints nothing until the first message arrives, so treat a live process as ready.
    this.opts.onStatus('ready');

    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.stdin.on('error', () => { /* the exit handler reports it */ });
    proc.on('error', (err) => {
      if (this.proc === proc) this.fail(`could not start ${bin}: ${err.message}. Set ghostline.claudePath.`);
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (this.proc !== proc) return;
      let msg: {
        type?: string;
        subtype?: string;
        result?: unknown;
        is_error?: boolean;
        event?: { type?: string; delta?: { type?: string; text?: string } };
      };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === 'result') {
        this.onResult(msg);
        return;
      }
      if (msg.type !== 'stream_event' || !msg.event) return;
      const job = this.current;
      if (!job || job.done) return;
      const ev = msg.event;
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        job.text += ev.delta.text ?? '';
      } else if (ev.type === 'message_stop') {
        // The answer is complete; the `result` line follows a little later.
        this.settle(job, { text: job.text, ms: Date.now() - job.startedAt });
      }
    });

    if (warmup) {
      const started = Date.now();
      this.start({
        prompt: WARMUP_PROMPT, signal: new AbortController().signal, startedAt: started, text: '', done: false, quiet: true,
        resolve: (r) => this.opts.log(r ? `warmed up in ${Date.now() - started} ms` : 'warm-up interrupted by a real request'),
      });
    }

    proc.on('exit', (code, sig) => {
      if (this.proc !== proc) return; // an old process we replaced on purpose
      this.proc = undefined;
      this.dropJobs();
      if (this.disposed) return;
      this.opts.log(`claude exited (code ${code ?? sig})${stderr ? `: ${stderr.trim().slice(-500)}` : ''}`);
      const now = Date.now();
      this.recentCrashes = [...this.recentCrashes.filter((t) => now - t < 60_000), now];
      if (this.recentCrashes.length >= 3) {
        this.fail('claude keeps exiting; see the Ghostline log, then run "Ghostline: Restart"');
      } else {
        this.opts.onStatus('stopped');
      }
    });
  }

  private dropJobs(): void {
    clearTimeout(this.timer);
    const jobs = [this.current, this.queued];
    this.current = undefined;
    this.queued = undefined;
    for (const job of jobs) if (job) this.settle(job, null);
  }

  private kill(): void {
    const proc = this.proc;
    this.proc = undefined;
    this.dropJobs();
    if (proc) {
      proc.stdin.end();
      proc.kill();
    }
    if (!this.failed) this.opts.onStatus('stopped');
  }

  private fail(detail: string): void {
    this.failed = true;
    this.proc = undefined;
    this.dropJobs();
    this.opts.log(detail);
    this.opts.onStatus('error', detail);
  }
}
