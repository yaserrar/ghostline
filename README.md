# Ghostline

Inline code completions (grey ghost text, `Tab` to accept) in VS Code, answered by Claude through the
Claude Code CLI you are already logged in to. No API key.

Personal tool: it runs your own `claude` binary with your own login. Don't publish it or run it for
other people (see [Anthropic's Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance)).

## How it works

- One `claude -p` process stays open in stream-json mode, so each completion skips process start-up.
- It runs with its own short system prompt, no tools, no MCP servers, no skills and none of your hooks,
  in an empty temp folder. The context is about 1k tokens instead of 20k+, and Claude can't touch your files.
- Thinking is off. Claude Code turns it on for Haiku, which made Haiku 4-5 times slower.
- The answer is taken from the stream as soon as the message ends.
- While you type, a newer request interrupts the one still running, so it never waits behind it.
- A fresh process sends a tiny warm-up turn, so the first real completion isn't the slow one.
- After 10 completions (`ghostline.restartAfter`) it starts a fresh process so the conversation stays small.
- **Project overview.** When a folder is open, Ghostline scans it and puts a short overview in the
  system prompt: the dependencies from `requirements.txt`, `pyproject.toml`, `package.json`, `go.mod`,
  `Cargo.toml`, `pubspec.yaml` and the like, and the names each code file defines, for example
  `app/database.py: DATABASE_URL = "sqlite:///./app.db", engine, SessionLocal, Base, get_db()`.
  So Claude knows you use FastAPI, SQLAlchemy and SQLite, and where `Base` lives, without being told.
  The overview stays the same between requests, so Claude Code's prompt cache keeps it cheap. When a
  file changes it is rebuilt, and the session restarts to pick it up (when idle, at most every 30 s).
  **Ghostline: Show Project Overview** shows exactly what is sent.
- **Code behind the names near the cursor.** If a name you are using is defined in another file of the
  project, that definition goes along with the request, even when the file isn't open. So are the
  matching parts of the files the current file imports, and of other open files of the same language.
  Up to 4 pieces, 5,000 characters in all (`ghostline.relatedFiles`).
- **Recent edits.** Your last 3 edits (`ghostline.recentEdits`) go along as before/after lines, so a
  completion can carry on what you are doing, such as a rename.
- **Files kept private.** Ghostline never reads or sends files matching `ghostline.exclude` (`.env*`,
  keys, certificates, anything named secret or credential) and stays quiet in them. Connection strings
  in the overview have passwords replaced by `***`, and values of names that look like secrets are left out.
- Recent answers are cached by prompt: undo, or backspace and retype, brings a suggestion back at once.
- If you type exactly what the suggestion predicted, it shows the rest without a new request.
- After you accept a suggestion, the next one is asked for right away.

## Speed

Measured on an M3, warm, time from request to answer:

| Model            | Median | Range          |
| ---------------- | ------ | -------------- |
| Haiku (default)  | 0.83 s | 0.55 - 1.0 s   |
| Sonnet           | 1.7 s  | 1.0 - 3.4 s    |

The project context costs little: with a 5,400-character overview, three related snippets and two
recent edits, Haiku's median went from 866 ms to 904 ms (+38 ms, one run of 8 completions each;
`npm run test:live` prints both).

Add `ghostline.debounceMs` (150 ms) for the pause before asking. Copilot is still faster
(a few hundred ms) because it runs a small model built only for completion; the rest of the time
here is Claude's time to first token, which no setting on this side can remove.

## Install

```bash
npm install
npm run package                      # builds ghostline-0.2.0.vsix
code --install-extension ghostline-0.2.0.vsix --force
```

Reload VS Code. The status bar shows `✦ Haiku`; click it for the options menu (on/off, model,
wait before asking, log, restart, all settings).

## Use

- Pause while typing: a suggestion appears after `ghostline.debounceMs` plus Claude's time.
- `Tab` accepts, `Esc` dismisses, `Alt+\` (`Option+\` on Mac) asks for one right away.
- **Ghostline: Show Log** shows each completion's time; **Ghostline: Restart** starts a fresh process.
- **Ghostline: Show Project Overview** shows what Claude is told about the open folder.

## Settings

| Setting                                 | Default                                    |                                                                                                       |
| --------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `ghostline.enabled`                     | `true`                                     |                                                                                                       |
| `ghostline.model`                       | `haiku`                                    | anything `claude --model` accepts; `sonnet` is smarter but about twice as slow                        |
| `ghostline.claudePath`                  | `""`                                       | empty: looks in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.claude/local`, `~/.local/bin`, then `PATH` |
| `ghostline.debounceMs`                  | `150`                                      | pause after typing before asking                                                                      |
| `ghostline.restartAfter`                | `10`                                       | completions per process                                                                               |
| `ghostline.timeoutMs`                   | `15000`                                    |                                                                                                       |
| `ghostline.prefixLines` / `suffixLines` | `80` / `20`                                | context sent around the cursor                                                                        |
| `ghostline.relatedFiles`                | `4`                                        | pieces of code from other files per request; `0` turns it off                                         |
| `ghostline.projectContext`              | `true`                                     | the project overview and the lookup of names near the cursor                                          |
| `ghostline.recentEdits`                 | `3`                                        | recent edits sent with each request; `0` turns it off                                                 |
| `ghostline.exclude`                     | `.env*`, keys, certificates, `*secret*`, `*credential*` | globs Ghostline never reads, sends or completes in                                        |
| `ghostline.disabledLanguages`           | plaintext, markdown, commit messages, logs |                                                                                                       |

Every completion counts toward your Claude plan's usage limits. If you also run GitHub Copilot,
turn one of them off so they don't compete for the same ghost text.

If `ANTHROPIC_API_KEY` is set in the environment VS Code was started from, `claude` uses that key
(and bills it) instead of your subscription.

## Develop

```bash
npm test                              # unit tests: prompt, project overview, imports, recent edits
npm run test:live                     # real Claude: interrupts, restart, warm-up, speed table
GHOSTLINE_MODEL=sonnet npm run test:live
npm run test:e2e                      # downloads a separate VS Code into .vscode-test/ and checks real completions,
                                      # including in a small FastAPI test project
GHOSTLINE_VSCODE=1.148.0 npm run test:e2e   # a specific VS Code version
```

`GHOSTLINE_DEBUG=1` in the environment VS Code starts from logs every request, cancel and interrupt.
