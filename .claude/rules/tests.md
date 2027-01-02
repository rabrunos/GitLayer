---
paths:
  - "tests/**"
  - "benchmarks/**"
  - "package.json"
---

# Tests and benchmarks

- Every test creates its own repository with `inRepo` or `fixture` from `tests/helpers.ts`, with its own HOME and Git configuration. Nothing outside it is opened.
- Check the result with Git and the file system, not with GitLayer's own answer: `f.git(['status', '--porcelain'])`, `f.read(...)`, `f.files('layer/ai')`.
- Name a test after the behaviour the user sees, in a full sentence.
- Test what can go wrong: a file of the user in the way, a pending change, a process that died halfway.
- A test that fails keeps its repository and prints the folder. Look at it before changing the test.
- An old test that fails after a change in behaviour is a question, not an obstacle: was that promise meant to change?
- Declare tests with `test('...'` at the start of a line. `tests/run.ts` finds them that way.
- GitHub runs the tests on Windows and Linux. Skip one only for what the system does not have, and say it in `skip`: `oneCase` is for a disk that does not tell `a` from `A`.
- Tests never check speed. Benchmarks do, in the machine's turn (`CLAUDE.local.md`).

| File | Covers |
| --- | --- |
| `basics.test.ts` | Separate histories, staging, commits, scope of `add` |
| `priority.test.ts` | Same path in more than one place, selecting the layer as a branch |
| `native.test.ts` | Hooks, `gc`, sharing, interruption, `info/exclude`, read-only status |
| `updates.test.ts` | Updating under pending edits, conflicts, missing files |
| `switching.test.ts` | The hook after a branch switch |
| `worktrees.test.ts` | One layer in several worktrees |
| `push.test.ts` | Sending layers, and what stays on the computer |
| `linux.test.ts` | Links, programs and names that Windows does not have |
| `integrations.test.ts` | The colors, which the browser script and the VS Code extension must share |
