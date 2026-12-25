# Changelog

## 1.1.0

A large update from the private build this project comes from: a safer server, a
more reliable agent loop, and better web tools. Still zero dependencies.

### Update now if you run 1.0.0

1.0.0 trusted everything that could reach its port. In that version:

- the server listened on every network interface, also without a password, so
  anyone on the same network could run commands through it;
- any website open in your browser could send it commands;
- `GET /.env` returned your `.env` file, passwords and keys included;
- `read_document` and the archive tools ignored the file sandbox.

All four are fixed. If you used 1.0.0 on a shared network or behind a tunnel,
change the passwords and keys in your `.env`.

### What changes for you

- **Without a password the server answers this computer only.** To reach it from
  your phone, set `SITE_PW`. In a container, set `BIND_HOST=0.0.0.0`.
- Requests from other web apps need their origin in `ALLOWED_ORIGINS`.
- Commands no longer see variables that look like secrets. Hand one through with
  `TRICORDER_EXEC_ENV_KEEP`.
- `web_fetch` returns up to 6,000 characters at a time and continues where you
  ask, instead of cutting every page at 15,000.

### Fixed

- After six model replies in one page the chat hung, because finished reply
  streams stayed open and used up the browser's connections.
- `file_edit` corrupted files when the new text contained `$'`, `` $` `` or `$&`.
- A malformed login request could stop the server.
- Characters split between two network packets turned into `�`.
- Token counts and speeds covered only the last round of a turn.
- Follow-up messages could fail with a context-length error that never went away.
- A reply that was all thinking and no text showed an empty bubble.
- Starting a new chat during a turn mixed the two.

### Added

- Deleting, killing and formatting always ask first, also with "allow all this
  session" on. Scheduled and background work skips such steps and says so.
- `ask_user_question`: up to three questions as buttons, in the middle of a turn.
- `syntax_check`, and an automatic check of every file the agent writes or edits.
- Notes under a reply that was cut off, that claims something no tool did, or
  that leaves a file which does not parse.
- Web search through your own SearXNG or the Brave API, optionally with
  Wikipedia and news feeds. DuckDuckGo searches are spaced and retried, and a
  block is reported instead of "no results".
- Reading long pages by passage, with title and date, over compressed transfer.
- `file_edit` accepts text that is only indented differently, and otherwise
  answers with the lines that are really there.
- "Send tool calls as text", for full speed while llama.cpp writes files.
- Context window detection for SGLang, and recovery when a request is too long.
- Wrong passwords lock an address out for 15 minutes after five tries.

### Changed

- Sandboxed previews ("canvas") run on an origin of their own. They can use
  storage, but cannot reach this app.
- The repeat-call guard, the length limits and the history shortening follow the
  private build, with its tests.
