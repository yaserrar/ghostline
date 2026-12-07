// Remembers what the user changed recently, as before/after line blocks, so a completion can
// continue what they are doing (a rename on line 10 hints at the change on line 40).
// Pure, no VS Code imports: the extension feeds it document texts after each change.

export interface EditRecord {
  file: string;
  /** First changed line in the current text, 0-based. */
  start: number;
  /** The lines as they were before this burst of edits. */
  before: string[];
  /** How many lines from `start` hold the edited text now. */
  afterLen: number;
  /** When the record last changed, for ordering. */
  at: number;
}

export class EditTracker {
  private shadows = new Map<string, string[]>();
  private records: EditRecord[] = [];
  private clock = 0;

  constructor(private max = 12, private maxFileChars = 300_000) {}

  /** Remembers a file's text as the starting point; call when it opens. */
  track(file: string, text: string): void {
    if (text.length > this.maxFileChars) return;
    this.shadows.set(file, text.split('\n'));
  }

  forget(file: string): void {
    this.shadows.delete(file);
    this.records = this.records.filter((r) => r.file !== file);
  }

  /** Records the change from the remembered text to `text`. */
  change(file: string, text: string): void {
    const old = this.shadows.get(file);
    if (text.length > this.maxFileChars) {
      this.forget(file);
      return;
    }
    const now = text.split('\n');
    this.shadows.set(file, now);
    if (!old) return;

    // The changed block: old[a, b) became now[a, c).
    let a = 0;
    while (a < old.length && a < now.length && old[a] === now[a]) a++;
    let b = old.length;
    let c = now.length;
    while (b > a && c > a && old[b - 1] === now[c - 1]) {
      b--;
      c--;
    }
    if (a === b && a === c) return;
    const delta = c - b;

    // Records of this file that touch the change (adjacent lines count) merge into it.
    let start = a;
    let oldEnd = b;
    let before: string[] | undefined;
    const keep: EditRecord[] = [];
    const merged: EditRecord[] = [];
    for (const r of this.records) {
      if (r.file === file && r.start <= b && r.start + r.afterLen >= a) merged.push(r);
      else keep.push(r);
    }
    merged.sort((x, y) => x.start - y.start);
    if (merged.length) {
      start = Math.min(a, merged[0].start);
      oldEnd = Math.max(b, ...merged.map((r) => r.start + r.afterLen));
      // Rebuild the original lines: unchanged old lines, with each record's own "before" in its place.
      before = [];
      let i = start;
      for (const r of merged) {
        before.push(...old.slice(i, r.start), ...r.before);
        i = r.start + r.afterLen;
      }
      before.push(...old.slice(i, oldEnd));
    } else {
      before = old.slice(a, b);
    }

    // Records below the change move by the number of lines it added or removed.
    for (const r of keep) if (r.file === file && r.start >= b) r.start += delta;

    const record: EditRecord = { file, start, before, afterLen: oldEnd + delta - start, at: ++this.clock };
    this.records = [...keep, record];
    // An edit that was undone is no edit.
    if (this.sameAsBefore(record, now)) this.records.pop();
    if (this.records.length > this.max) this.records.sort((x, y) => x.at - y.at).splice(0, this.records.length - this.max);
  }

  private sameAsBefore(r: EditRecord, now: string[]): boolean {
    const after = now.slice(r.start, r.start + r.afterLen);
    return after.length === r.before.length && after.every((l, i) => l === r.before[i]);
  }

  /**
   * The newest edits as diff-like text, or '' when there are none.
   * @param skip leaves out an edit, e.g. the one the cursor is in (already in the prompt)
   */
  describe(count: number, skip?: (r: EditRecord) => boolean, maxLines = 8): string {
    if (count <= 0) return '';
    const newest = [...this.records].sort((x, y) => y.at - x.at);
    const parts: string[] = [];
    for (const r of newest) {
      if (parts.length >= count) break;
      if (skip?.(r)) continue;
      const now = this.shadows.get(r.file);
      if (!now) continue;
      const after = now.slice(r.start, r.start + r.afterLen);
      // Only the lines that differ, so a long block with one changed word stays short.
      let head = 0;
      while (head < r.before.length && head < after.length && r.before[head] === after[head]) head++;
      let tail = 0;
      while (tail < r.before.length - head && tail < after.length - head && r.before[r.before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
      const removed = r.before.slice(head, r.before.length - tail);
      const added = after.slice(head, after.length - tail);
      if (removed.every((l) => !l.trim()) && added.every((l) => !l.trim())) continue;
      const clip = (lines: string[], sign: string) =>
        lines.slice(0, maxLines).map((l) => `${sign} ${l}`).concat(lines.length > maxLines ? [`${sign} …`] : []);
      parts.push([`--- ${r.file}, line ${r.start + head + 1}`, ...clip(removed, '-'), ...clip(added, '+')].join('\n'));
    }
    return parts.join('\n');
  }

  /** The current records (for tests). */
  list(): EditRecord[] {
    return [...this.records];
  }
}
