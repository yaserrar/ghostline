// Pure helpers: what we send to Claude and how we clean what comes back. No VS Code imports,
// so they can be unit-tested with plain Node.

export const CURSOR = '<CURSOR>';

export const SYSTEM_PROMPT = [
  'You are a code completion engine inside a code editor.',
  `Each user message holds part of a file with a ${CURSOR} marker where the user's cursor is.`,
  `Reply with only the exact text to insert at ${CURSOR}: no code fences, no explanation, no quotes around it.`,
  'Never repeat code that is already before or after the cursor.',
  'Keep it short: if the cursor is inside a line, finish that line; otherwise complete at most the current statement or block.',
  'Match the indentation and style of the surrounding code.',
  'If nothing sensible can be inserted, reply with an empty message.',
  'A message may start with related code from other files and with the user\'s recent edits: use them for names, types, imports and style, and to continue what the user is in the middle of doing, but only ever insert text at the cursor.',
  'Each message is independent of the earlier ones.',
].join('\n');

/**
 * The system prompt, with the project overview after the rules when there is one. It is the same
 * for every request in a session, so Claude Code's prompt cache keeps it cheap.
 */
export function systemPrompt(projectOverview: string): string {
  if (!projectOverview.trim()) return SYSTEM_PROMPT;
  return `${SYSTEM_PROMPT}\n\nOverview of the user's project (reference only, may be incomplete):\n\n${projectOverview.trim()}`;
}

export interface Snippet {
  fileName: string;
  text: string;
}

export interface PromptInput {
  fileName: string;
  languageId: string;
  /** Text before the cursor (already limited to the lines we want to send). */
  prefix: string;
  /** Text after the cursor (already limited). */
  suffix: string;
  /** Code from other files: definitions of names near the cursor, imported files, similar open files. */
  related?: Snippet[];
  /** The user's recent edits as diff-like text (see EditTracker.describe). */
  edits?: string;
}

export function buildPrompt({ fileName, languageId, prefix, suffix, related = [], edits = '' }: PromptInput): string {
  let head = related.length
    ? 'Related code from other files (reference only):\n\n' +
      related.map((s) => `--- ${s.fileName}\n${s.text}`).join('\n\n') +
      '\n\n'
    : '';
  if (edits.trim()) head += `Recent edits by the user (newest first):\n\n${edits.trim()}\n\n`;
  return `${head}File: ${fileName} (${languageId})\n\n${prefix}${CURSOR}${suffix}`;
}

const WORD = /[A-Za-z_$][\w$]{2,}/g;

function words(text: string): Set<string> {
  return new Set(text.match(WORD) ?? []);
}

/**
 * The window of `size` lines in `text` that shares the most identifiers with `query`
 * (Jaccard similarity), the same idea Copilot uses to pick code from neighbouring tabs.
 * Returns null when nothing in the file is similar enough.
 */
export function bestWindow(text: string, query: string, size = 20, minScore = 0.08): { text: string; score: number } | null {
  const q = words(query);
  if (q.size === 0) return null;
  const lines = text.split('\n');
  let best: { text: string; score: number } | null = null;
  const step = Math.max(1, Math.floor(size / 4));
  for (let start = 0; start < Math.max(1, lines.length - size + step); start += step) {
    const chunk = lines.slice(start, start + size).join('\n');
    const w = words(chunk);
    if (w.size === 0) continue;
    let shared = 0;
    for (const x of w) if (q.has(x)) shared++;
    const score = shared / (w.size + q.size - shared);
    if (score >= minScore && (!best || score > best.score)) best = { text: chunk.trimEnd(), score };
  }
  return best;
}

/** The last `maxLines` lines before the cursor, including the partial cursor line. */
export function takePrefix(textBefore: string, maxLines: number): string {
  const lines = textBefore.split('\n');
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

/** The rest of the cursor line plus the next `maxLines` lines. */
export function takeSuffix(textAfter: string, maxLines: number): string {
  return textAfter.split('\n').slice(0, maxLines + 1).join('\n');
}

const FENCE = /^```[\w+-]*\n([\s\S]*?)\n?```\s*$/;

/**
 * Turns the model's reply into the text to insert, or null when there is nothing useful.
 * @param linePrefix the cursor line up to the cursor
 * @param suffix the text after the cursor that was sent
 */
export function cleanCompletion(raw: string, linePrefix: string, suffix: string): string | null {
  let text = raw.replace(/\r\n/g, '\n');

  const fenced = FENCE.exec(text.trim());
  if (fenced) text = fenced[1];
  text = text.split(CURSOR).join('');

  // The model sometimes restates the cursor line before continuing it.
  const typed = linePrefix.trimStart();
  if (typed.length > 0 && text.trimStart().startsWith(typed)) {
    text = text.trimStart().slice(typed.length);
  }

  // Drop an ending that repeats what already follows the cursor (a closing `}` or `)`, say).
  const max = Math.min(text.length, suffix.length, 400);
  for (let k = max; k > 0; k--) {
    const head = suffix.slice(0, k);
    if (head.trim().length > 0 && text.endsWith(head)) {
      text = text.slice(0, text.length - k);
      break;
    }
  }

  text = text.trimEnd();
  return text.trim().length === 0 ? null : text;
}

/** True when the cursor sits right before a word character, i.e. in the middle of an identifier. */
export function isMidWord(lineSuffix: string): boolean {
  return /^[\w$]/.test(lineSuffix);
}
