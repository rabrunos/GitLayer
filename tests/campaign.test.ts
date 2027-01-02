import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { before, branch, elsewhere, fixture, gitExe, hooks, inRepo, meanwhile, oneCase, paths, pull, rules, seed, state, stopAfter, stopAt, type Fixture } from './helpers.ts';

// Situations found by using GitLayer as people do, in many real scenarios.

const windows = process.platform === 'win32';
/** A script of the project that Git runs before each commit. */
function hook(f: Fixture, text: string): void {
  writeFileSync(join(dirname(f.root), 'home/hooks/pre-commit'), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
}
/** For `skip`: the system does not stop this user from writing anywhere. */
const unstoppable = process.getuid?.() === 0 && 'root can write in any folder';
/** Runs something while another program has the file open. */
async function opened(f: Fixture, path: string, run: () => void): Promise<void> {
  const ready = join(dirname(f.root), 'held');
  const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  const child = windows
    ? spawn('powershell.exe', ['-NoProfile', '-Command', `$file = [IO.File]::Open(${quote(join(f.root, path))}, 'Open', 'Read', 'Read'); Set-Content ${quote(ready)} x; Start-Sleep 60`], { stdio: 'ignore', windowsHide: true })
    : spawn('sh', ['-c', 'exec 9< "$1"; : > "$2"; exec sleep 60', 'sh', join(f.root, path), ready], { stdio: 'ignore' });
  const closed = new Promise(resolve => child.on('close', resolve));
  try {
    for (let i = 0; !existsSync(ready); i++) {
      assert.ok(i < 300, 'the other program opened the file');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    run();
  } finally {
    child.kill();
    await closed;
    rmSync(ready, { force: true });
  }
}
/** Runs something while nobody can replace this file. On Windows, a program that has it open is enough. In the other systems, it
 *  is the folder that decides. */
async function held(f: Fixture, path: string, run: () => void): Promise<void> {
  if (windows) return opened(f, path, run);
  const folder = dirname(join(f.root, path));
  chmodSync(folder, 0o555);
  try { run(); } finally { chmodSync(folder, 0o755); }
}

test('a branch that moves under pending edits does not turn them into the undoing of the new commits', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'notes.md': '1\n2\n3\n' });
  f.write('notes.md', '1\n2\n3\nmine\n');
  f.layer(['status']);
  pull(f, { 'a.md': 'theirs\n', 'new.md': 'theirs\n' });
  const before = state(f, 'ai');
  assert.deepEqual([before.outdated, before.staged, paths(before.modified)], [true, [], ['notes.md']]);
  assert.match(f.layer(['commit', 'ai', '-am', 'mine'], { ok: false }).stderr, /has new commits; run git layer on ai/);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('new.md'), f.read('notes.md')], ['theirs\n', 'theirs\n', '1\n2\n3\nmine\n']);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.deepEqual(f.git(['show', '--name-only', '--format=', 'layer/ai']).trim(), 'notes.md');
  assert.equal(state(f, 'ai').outdated, false);
}));

for (const staged of [false, true]) {
  test(`an edit ${staged ? 'in the index ' : ''}keeps the branch of the layer from being selected, even after the branch moves`, () => inRepo(f => {
    seed(f, 'ai', { 'notes.md': 'one\n', 'other.md': 'one\n' });
    f.write('notes.md', 'mine\n');
    f.layer(staged ? ['add', 'ai', '.'] : ['status']);
    const refused = (when: string): void => {
      assert.match(f.git(['switch', 'layer/ai'], { ok: false }).stderr, /already (used by worktree|checked out)/, when);
      assert.equal(f.read('notes.md'), 'mine\n', when);
    };
    refused('before');
    pull(f, { 'other.md': 'theirs\n' });
    refused('after the branch moved');
    f.layer(['status']);
    refused('after a status');
    f.layer(['on', 'ai']);
    f.layer(['status']);
    refused('after the update');
    f.layer(['commit', 'ai', '-am', 'mine']);
    f.git(['switch', 'layer/ai']);
    assert.deepEqual([f.read('notes.md'), f.read('other.md')], ['mine\n', 'theirs\n']);
  }));
}

test('a commit waits for the merge that is open in another folder', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const tree = join(dirname(f.root), 'merge');
  f.git(['worktree', 'add', tree, 'layer/ai']);
  f.write('b.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  const refused = f.layer(['commit', 'ai', '-m', 'mine'], { ok: false });
  assert.match(refused.stderr, /layer\/ai is also selected in .*merge, and the next commit there would undo this one\. .* commit, run git -C ".*merge" switch --detach/);
  writeFileSync(join(tree, 'a.md'), 'merged\n');
  f.git(['commit', '-am', 'merged'], { cwd: tree });
  f.git(['-C', tree, 'switch', '--detach']);
  f.layer(['on', 'ai']);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['show', 'layer/ai:b.md'])], ['merged\n', 'mine\n']);
}));

/** The project has files that are not the layer's while its script runs. */
function hookAndLayer(f: Fixture, script: string): void {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('app/base.txt', 'edited\n');
  f.write('app/new.txt', 'new\n');
  f.write('a.md', 'two\n');
  f.layer(['add', 'ai', 'a.md']);
  hook(f, script);
  f.layer(['commit', 'ai', '-m', 'two']);
  assert.deepEqual([f.files('layer/ai'), f.git(['show', 'layer/ai:a.md'])], [['a.md'], 'two\n']);
  assert.deepEqual([f.read('app/base.txt'), f.read('app/new.txt'), f.git(['stash', 'list'])], ['edited\n', 'new\n', '']);
}
test('a commit hook that adds everything does not put the project in the layer', () => inRepo(f => hookAndLayer(f, 'git add -A')));

test('a commit hook that would take the project off the disk stops the commit', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('app/base.txt', 'edited\n');
  f.write('app/new.txt', 'new\n');
  f.write('a.md', 'two\n');
  for (const option of ['clean -fdXq', 'clean -fdq', 'clean -fdxq', 'stash push --keep-index --include-untracked']) {
    hook(f, `git ${option}`);
    const refused = f.layer(['commit', 'ai', '-am', 'two'], { ok: false });
    assert.match(refused.stderr, /a hook cannot run git clean or git stash -u/, option);
    assert.notEqual(refused.status, 0, option);
    assert.deepEqual([f.read('app/base.txt'), f.read('app/new.txt'), f.read('a.md')], ['edited\n', 'new\n', 'two\n'], option);
  }
  f.layer(['commit', 'ai', '-am', 'two', '--no-verify']);
  assert.deepEqual(f.files('layer/ai'), ['a.md']);
}));

for (const name of ['tools', 'conf.d', '.env', 'src/conf.d']) {
  test(`what the user puts in a folder with the name of a file of the layer, ${name}, is seen by Git`, () => inRepo(f => {
    const file = `${name}/run.sh`;
    branch(f, 'other', { [file]: 'other\n' });
    seed(f, 'ai', { [name]: 'layer\n' });
    assert.equal(f.git(['status', '--porcelain']), '');
    unlinkSync(join(f.root, name));
    f.write(file, 'mine\n');
    assert.equal(f.git(['status', '--porcelain', '--untracked-files=all']), `?? ${file}\n`);
    assert.match(f.git(['switch', 'other'], { ok: false }).stderr, /would be overwritten/);
    assert.equal(f.read(file), 'mine\n');
  }));
}

test('files behind a link to another folder do not enter the layer', { skip: !windows }, () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  const shared = join(dirname(f.root), 'shared');
  mkdirSync(shared);
  writeFileSync(join(shared, 'skill.md'), 'shared\n');
  f.write('.claude/b.md', 'b\n');
  symlinkSync(shared, join(f.root, '.claude/skills'), 'junction');
  assert.match(f.layer(['add', 'ai', '.claude'], { ok: false }).stderr, /'\.claude\/skills' is a link to another folder/);
  f.layer(['add', 'ai', '.claude/b.md']);
  f.layer(['commit', 'ai', '-m', 'b']);
  f.layer(['off', 'ai']);
  assert.deepEqual(readdirSync(shared), ['skill.md']);
}));

test('a folder of the layer that becomes a link keeps its files', { skip: !windows }, () => inRepo(f => {
  seed(f, 'ai', { 'docs/a.md': 'a\n', 'docs/b.md': 'b\n' });
  const outside = join(dirname(f.root), 'outside');
  renameSync(join(f.root, 'docs'), outside);
  symlinkSync(outside, join(f.root, 'docs'), 'junction');
  f.write('docs/a.md', 'edited\n');
  assert.match(f.layer(['add', 'ai', 'docs/a.md'], { ok: false }).stderr, /'docs' is a link to another folder/);
  f.write('docs/a.md', 'a\n');
  f.layer(['off', 'ai']);
  assert.deepEqual(readdirSync(outside).sort(), ['a.md', 'b.md']);
}));

test('cleaning the history of HEAD does not turn the layer off', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.layer(['off', 'ai']);
  f.git(['switch', 'layer/ai']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', '.']);
  f.write('x.txt', 'x\n');
  f.git(['add', 'x.txt']);
  f.git(['commit', '-m', 'x']);
  f.git(['commit', '--amend', '-m', 'fixed']);
  f.layer(['status']);
  f.git(['reflog', 'expire', '--expire-unreachable=now', '--all']);
  const { active, staged } = state(f, 'ai');
  assert.deepEqual([active, paths(staged)], [true, ['a.md']]);
}));

test('an update that cannot replace a file says which one and changes nothing', { skip: unstoppable }, async () => {
  const f = fixture();
  seed(f, 'ai', { 'd/a.md': 'one\n', 'b.md': 'one\n', 'gone.md': 'one\n' });
  const tree = join(dirname(f.root), 'colleague');
  f.git(['worktree', 'add', tree, 'layer/ai']);
  writeFileSync(join(tree, 'd/a.md'), 'theirs\n');
  unlinkSync(join(tree, 'gone.md'));
  f.git(['commit', '-am', 'colleague'], { cwd: tree });
  f.git(['worktree', 'remove', tree]);
  await held(f, 'd/a.md', () => {
    for (const edit of ['one\n', 'mine\n']) {
      f.write('b.md', edit);
      const update = f.layer(['on', 'ai'], { ok: false });
      assert.match(update.stderr, /could not be replaced: d\/a\.md\. Close the program[^]*Layer ai was not updated/, edit);
      assert.equal(update.status, 1, edit);
      assert.deepEqual([f.read('d/a.md'), f.read('b.md'), f.read('gone.md'), f.git(['stash', 'list'])], ['one\n', edit, 'one\n', ''], edit);
      const { outdated, interrupted, hidden } = state(f, 'ai');
      assert.deepEqual([outdated, interrupted, hidden], [true, false, []], edit);
      assert.equal(f.git(['status', '--porcelain']), '', edit);
    }
    assert.match(f.layer(['commit', 'ai', '-am', 'mine'], { ok: false }).stderr, /has new commits; run git layer on ai/);
  });
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('d/a.md'), f.read('b.md'), existsSync(join(f.root, 'gone.md'))], ['theirs\n', 'mine\n', false]);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.equal(f.git(['show', 'layer/ai:d/a.md']), 'theirs\n');
  assert.deepEqual([state(f, 'ai').modified, state(f, 'ai').hidden], [[], []]);
  await held(f, 'd/a.md', () => assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /was not fully deactivated; run git layer off ai again/));
  f.layer(['off', 'ai']);
  assert.deepEqual([existsSync(join(f.root, 'd')), existsSync(join(f.root, 'b.md')), f.git(['status', '--porcelain'])], [false, false, '']);
  f.cleanup();
});

/** The filter of `*.sec` files. When it breaks, Git stops in the middle of writing them. */
function filter(f: Fixture, works: boolean): void {
  f.git(['config', 'filter.up.clean', 'tr a-z A-Z']);
  f.git(['config', 'filter.up.required', 'true']);
  f.git(['config', 'filter.up.smudge', works ? 'tr A-Z a-z' : 'false']);
  writeFileSync(join(f.root, '.git/info/attributes'), '*.sec filter=up\n');
}
const inContext = (f: Fixture): string => `--git-dir=${join(f.root, '.git/worktrees/ai')}`;

test('an update that goes back does not hide an edit made in the same second', () => inRepo(f => {
  filter(f, true);
  const time = new Date('2026-01-01T12:00:00Z');
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.write('k.sec', 'one\n');
  f.write('e.md', 'one\n');
  utimesSync(join(f.root, 'e.md'), time, time);
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '-m', 'Initial']);
  pull(f, { 'k.sec': 'two\n' });
  f.write('e.md', 'two\n');
  utimesSync(join(f.root, 'e.md'), time, time);
  utimesSync(join(f.root, '.git/worktrees/ai/index'), time, time);
  filter(f, false);
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /was not updated/);
  filter(f, true);
  assert.deepEqual(paths(state(f, 'ai').modified), ['e.md']);
  f.layer(['on', 'ai']);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /e\.md/);
  assert.equal(f.read('e.md'), 'two\n');
}));

for (const place of ['update-ref --no-deref HEAD', 'read-tree', 'checkout-index -f']) {
  test(`a failed update that dies while it goes back, at ${place}, is finished by the next one`, () => inRepo(f => {
    filter(f, true);
    seed(f, 'ai', { 'a.md': 'one\n', 'gone.md': 'one\n', 'k.sec': 'one\n', 'mine.md': 'one\n' });
    pull(f, { 'a.md': 'theirs\n', 'b.md': 'theirs\n', 'gone.md': null, 'k.sec': 'two\n' });
    f.write('mine.md', 'mine\n');
    f.layer(['status']);
    filter(f, false);
    stopAt(f, place, ['on', 'ai']);
    filter(f, true);
    f.layer(['on', 'ai']);
    assert.match(f.git(['switch', 'layer/ai'], { ok: false }).stderr, /already (used by worktree|checked out)/);
    assert.deepEqual(['a.md', 'b.md', 'k.sec', 'mine.md'].map(path => f.read(path)), ['theirs\n', 'theirs\n', 'two\n', 'mine\n']);
    const { staged, modified, hidden, interrupted, outdated } = state(f, 'ai');
    assert.deepEqual([staged, paths(modified), hidden, interrupted, outdated], [[], ['mine.md'], [], false, false]);
    assert.deepEqual([existsSync(join(f.root, 'gone.md')), f.git(['stash', 'list']), f.git(['status', '--porcelain'])], [false, '', '']);
  }));
}

for (const [before, after] of [['a', 'a/y.md'], ['a/y.md', 'a'], ['notes.md', 'Notes.md']] as const) {
  test(`an update from ${before} to ${after} that fails puts ${before} back`, () => inRepo(f => {
    filter(f, true);
    seed(f, 'ai', { [before]: 'one\n', 'k.sec': 'one\n' });
    pull(f, { [before]: null, [after]: 'theirs\n', 'k.sec': 'two\n' });
    filter(f, false);
    assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /was not updated/);
    const top = (path: string): string => path.split('/')[0] ?? '';
    assert.deepEqual([f.read(before), readdirSync(f.root).includes(top(before))], ['one\n', true]);
    const { staged, modified, hidden } = state(f, 'ai');
    // Git takes a file off the disk before its filter fails, and the old version needs the same filter.
    assert.deepEqual([staged, modified, hidden, f.git(['status', '--porcelain'])], [[], [], [{ path: 'k.sec', by: null }], '']);
    assert.match(f.layer(['status']), /hidden k\.sec \(free: git layer on ai brings it back\)/);
    filter(f, true);
    f.layer(['on', 'ai']);
    assert.deepEqual([f.read(after), f.read('k.sec'), readdirSync(f.root).includes(top(after))], ['theirs\n', 'two\n', true]);
    assert.deepEqual([state(f, 'ai').modified, f.git(['status', '--porcelain'])], [[], '']);
  }));
}

test('an update goes back when somebody ends Git in the middle of a file', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  pull(f, { 'a.md': 'theirs\n', 'b.md': 'theirs\n', 'new/c.md': 'theirs\n' });
  const script = join(dirname(f.root), 'home', windows ? 'end.cmd' : 'end.sh');
  const [a, b, c, lock] = ['a.md', 'b.md', 'new/c.md', '.git/worktrees/ai/index.lock'].map(path => join(f.root, path));
  mkdirSync(join(f.root, 'new'));
  writeFileSync(script, windows
    ? `@echo off\r\necho %* | findstr /C:"checkout -q" >nul || goto run\r\ntype nul > "${lock}"\r\ndel "${a}"\r\n<nul set /p="thei" > "${b}"\r\ntype nul > "${c}"\r\nexit /b 1\r\n:run\r\n"${gitExe}" %*\r\n`
    : `#!/bin/sh\ncase "$*" in *"checkout -q"*) : > "${lock}"; rm "${a}"; printf thei > "${b}"; : > "${c}"; exit 1;; esac\nexec "${gitExe}" "$@"\n`, { mode: 0o755 });
  f.env.GIT_LAYER_GIT = script;
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /Layer ai was not updated/);
  f.env.GIT_LAYER_GIT = gitExe;
  assert.deepEqual([f.read('a.md'), f.read('b.md'), existsSync(join(f.root, 'new')), state(f, 'ai').modified], ['one\n', 'one\n', false, []]);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md'), f.read('new/c.md'), state(f, 'ai').modified], ['theirs\n', 'theirs\n', 'theirs\n', []]);
}));

/** What an `on` leaves when the computer goes off. */
function halfOn(f: Fixture): void {
  const admin = join(f.root, '.git/worktrees/ai');
  writeFileSync(join(admin, 'layer-busy'), '2147483647\n');
  writeFileSync(join(admin, 'layer-writing'), '');
}
/** What an `off` leaves. It writes no file of the layer. */
function halfOff(f: Fixture): void {
  writeFileSync(join(f.root, '.git/worktrees/ai/layer-busy'), '2147483647\n');
}
/** What an update leaves: with the lock, Git had already started. */
function died(f: Fixture, old: string, lock: boolean): void {
  const admin = join(f.root, '.git/worktrees/ai');
  copyFileSync(join(admin, 'index'), join(admin, 'layer-index'));
  writeFileSync(join(admin, 'layer-busy'), `2147483647\n${old} ${f.git(['rev-parse', 'layer/ai']).trim()} update`);
  if (lock) for (const mark of ['layer-writing', 'index.lock']) writeFileSync(join(admin, mark), '');
}
const old = new Date('2026-01-01T12:00:00Z');

for (const lock of [false, true]) {
  test(`a file of the user that is the beginning of the new version is kept after an update that died ${lock ? 'in Git' : 'before Git'}`, () => inRepo(f => {
    seed(f, 'ai', { 'a.md': '1\n2\n3\n' });
    const before = f.git(['rev-parse', 'layer/ai']).trim();
    pull(f, { 'a.md': '1\n2\n3\n4\n', 'own.env': 'KEY=1\nOTHER=2\n' });
    f.write('a.md', '1\n2\n');
    f.write('own.env', 'KEY=1\n');
    for (const path of ['a.md', 'own.env']) utimesSync(join(f.root, path), old, old);
    died(f, before, lock);
    // The user took off the last line, and the new version has another one after it.
    f.layer(['on', 'ai'], { ok: false });
    assert.equal(f.git(['show', 'refs/gitlayer/ai/edits:a.md']), '1\n2\n');
    assert.deepEqual([f.read('own.env'), state(f, 'ai').hidden], ['KEY=1\n', [{ path: 'own.env', by: 'untracked file' }]]);
  }));
}

test('a file of the user that is the beginning of the version of the layer is kept after an on that died', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n', 'own.env': 'KEY=1\nOTHER=2\n' });
  f.layer(['off', 'ai']);
  f.write('own.env', 'KEY=1\n');
  utimesSync(join(f.root, 'own.env'), old, old);
  f.layer(['on', 'ai']);
  halfOn(f);
  f.layer(['on', 'ai']);
  assert.equal(f.read('own.env'), 'KEY=1\n');
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'own.env', by: 'untracked file' }]);
}));

test('a post-checkout hook that fails is not taken for an update that did not start', { skip: unstoppable }, async () => {
  const f = fixture();
  seed(f, 'ai', { 'a.md': 'one\n', 'd/h.md': 'one\n' });
  pull(f, { 'a.md': 'theirs\n', 'd/h.md': 'theirs\n' });
  writeFileSync(join(dirname(f.root), 'home/hooks/post-checkout'), '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
  await held(f, 'd/h.md', () => assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /could not be replaced: d\/h\.md/));
  assert.deepEqual([f.read('a.md'), f.read('d/h.md'), state(f, 'ai').modified, state(f, 'ai').outdated], ['one\n', 'one\n', [], true]);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('d/h.md'), state(f, 'ai').modified, state(f, 'ai').outdated], ['theirs\n', 'theirs\n', [], false]);
  f.cleanup();
});

test('an update that fails keeps the file that has the name of a new one in other capitals', { skip: !oneCase }, () => inRepo(f => {
  filter(f, true);
  seed(f, 'ai', { 'k.sec': 'one\n', 'readme.md': 'one\n' });
  const blob = (text: string): string => f.git(['hash-object', '-w', '--stdin'], { input: text }).trim();
  const tree = f.git(['mktree'], { input: `100644 blob ${blob('new\n')}\tREADME.md\n100644 blob ${blob('TWO\n')}\tk.sec\n100644 blob ${blob('one\n')}\treadme.md\n` }).trim();
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['commit-tree', tree, '-p', 'layer/ai', '-m', 'from Linux']).trim()]);
  filter(f, false);
  f.layer(['on', 'ai'], { ok: false });
  assert.deepEqual([f.read('readme.md'), readdirSync(f.root).includes('readme.md'), state(f, 'ai').modified], ['one\n', true, []]);
}));

test('selecting the branch of the layer after an update that died leaves nothing behind', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const before = f.git(['rev-parse', 'layer/ai']).trim();
  pull(f, { 'a.md': 'theirs\n' });
  died(f, before, false);
  f.git(['switch', 'layer/ai']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
  assert.deepEqual([state(f, 'ai').active, f.read('a.md'), f.read('b.md'), f.git(['status', '--porcelain'])], [true, 'theirs\n', 'one\n', '']);
}));

for (const log of ['', ' and Git keeps no log', ' in a repository with reftable']) test(`a commit knows its own work when the branch moves while a hook runs after it${log}`, { skip: log.includes('reftable') && before(46) }, () => inRepo(f => {
  if (log.includes('no log')) f.git(['config', 'core.logAllRefUpdates', 'false']);
  if (log.includes('reftable')) f.git(['refs', 'migrate', '--ref-format=reftable']);
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const blob = f.git(['hash-object', '-w', '--stdin'], { input: 'theirs\n' }).trim();
  const script = join(dirname(f.root), 'home/hooks/post-commit');
  writeFileSync(script, `#!/bin/sh
rm "$0"
export GIT_INDEX_FILE="$(pwd)/../other-index"
git read-tree HEAD
git update-index --add --cacheinfo 100644,${blob},b.md
git update-ref refs/heads/layer/ai $(git commit-tree $(git write-tree) -p HEAD -m theirs)
`, { mode: 0o755 });
  f.write('a.md', 'mine\n');
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.equal(f.git(['log', '-1', '--format=%s', 'layer/ai']).trim(), 'theirs');
  const { outdated, staged, modified } = state(f, 'ai');
  assert.deepEqual([outdated, staged, modified], [true, [], []]);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md'), state(f, 'ai').outdated], ['mine\n', 'theirs\n', false]);
}));

test('a commit that fails while the branch moves does not take the new commits for its own', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const before = f.git(['rev-parse', 'layer/ai']).trim();
  pull(f, { 'b.md': 'theirs\n' });
  const theirs = f.git(['rev-parse', 'layer/ai']).trim();
  f.git(['update-ref', 'refs/heads/layer/ai', before]);
  f.write('a.md', 'mine\n');
  hook(f, `git update-ref refs/heads/layer/ai ${theirs}\nexit 1`);
  f.layer(['commit', 'ai', '-am', 'mine'], { ok: false });
  hook(f, 'exit 0');
  assert.equal(state(f, 'ai').outdated, true);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md')], ['mine\n', 'theirs\n']);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.equal(f.git(['show', '--name-only', '--format=', 'layer/ai']).trim(), 'a.md');
}));

/** As `git layer commit` leaves it when it dies with the editor open. */
function waiting(f: Fixture): void {
  writeFileSync(join(f.root, '.git/worktrees/ai/layer-base'), f.git(['rev-parse', 'layer/ai']).trim());
  f.git([inContext(f), 'symbolic-ref', 'HEAD', 'refs/heads/layer/ai']);
}

test('a commit still waiting for its message goes to the branch, even when git layer died', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  waiting(f);
  f.layer(['status']);
  f.git([inContext(f), 'commit', '-m', 'mine']);
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'mine\n');
  f.layer(['on', 'ai']);
  const { staged, modified, outdated } = state(f, 'ai');
  assert.deepEqual([staged, modified, outdated, f.read('a.md')], [[], [], false, 'mine\n']);
  // Only the message changes: without pending changes, the layer lets go of the branch.
  waiting(f);
  f.layer(['status']);
  f.git([inContext(f), 'commit', '--amend', '-m', 'better']);
  f.layer(['status']);
  assert.equal(f.git(['log', '-1', '--format=%s', 'layer/ai']).trim(), 'better');
  assert.equal(state(f, 'ai').outdated, false);
  f.git(['switch', 'layer/ai']);
}));

test('a commit still waiting for its message when git layer died and the branch moved stays as a pending change', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  f.write('a.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  waiting(f);
  pull(f, { 'b.md': 'theirs\n' });
  f.layer(['status']);
  f.git([inContext(f), 'commit', '-m', 'mine']);
  const { staged, outdated } = state(f, 'ai');
  assert.deepEqual([paths(staged), outdated], [['a.md'], true]);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /uncommitted changes: a\.md/);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md')], ['mine\n', 'theirs\n']);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['show', 'layer/ai:b.md'])], ['mine\n', 'theirs\n']);
}));

test('an update that dies after it puts the edits aside keeps the staged version', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n2\n3\n4\n5\n' });
  f.write('a.md', 'staged\n2\n3\n4\n5\n');
  f.layer(['add', 'ai', 'a.md']);
  f.write('a.md', 'disk\n2\n3\n4\n5\n');
  pull(f, { 'a.md': '1\n2\n3\n4\nfive\n' });
  stopAt(f, 'stash list', ['on', 'ai']);
  assert.match(f.layer(['on', 'ai']), /git show "refs\/gitlayer\/ai\/edits\^2:<path>"/);
  assert.equal(f.read('a.md'), 'disk\n2\n3\n4\nfive\n');
  assert.deepEqual([f.git(['show', 'refs/gitlayer/ai/edits^2:a.md']), f.git(['stash', 'list'])], ['staged\n2\n3\n4\n5\n', '']);
}));

test('an update that stopped halfway leaves alone the files of the branch selected after it', () => inRepo(f => {
  branch(f, 'other', { 'a.md': 'other\n' });
  seed(f, 'ai', { 'a.md': 'one\n', 'notes.md': '1\n2\n3\n' });
  elsewhere(f, 'ai', { 'a.md': 'theirs\n', 'notes.md': 'one\n2\n3\n' });
  f.write('notes.md', '1\n2\n3\nmine\n');
  stopAt(f, 'checkout', ['on', 'ai']);
  f.git(['switch', 'other']);
  f.write('a.md', 'other, edited\n');
  f.layer(['on', 'ai'], { ok: false });
  assert.equal(f.read('a.md'), 'other, edited\n');
  assert.equal(f.git(['status', '--porcelain']), ' M a.md\n');
  f.git(['restore', 'a.md']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('notes.md'), f.git(['stash', 'list'])], ['theirs\n', 'one\n2\n3\nmine\n', '']);
}));

test('turning off after an interruption does not delete the same file of another branch', () => inRepo(f => {
  branch(f, 'other', { 'a.md': 'same\n' });
  seed(f, 'ai', { 'a.md': 'same\n', 'b.md': 'b\n' });
  stopAt(f, 'sparse-checkout reapply', ['off', 'ai']);
  f.git(['switch', 'other']);
  f.layer(['off', 'ai']);
  assert.deepEqual([f.git(['status', '--porcelain']), f.read('a.md'), existsSync(join(f.root, 'b.md'))], ['', 'same\n', false]);
}));

test('a layer whose branch was deleted is not turned off until the branch is back', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  f.git(['branch', '-D', 'layer/ai']);
  const refused = f.layer(['off', 'ai'], { ok: false });
  const command = /git branch (layer\/ai [0-9a-f]+)/.exec(refused.stderr);
  assert.ok(command, refused.stderr);
  assert.equal(f.read('a.md'), 'a\n');
  f.git(['branch', ...(command[1] ?? '').split(' ')]);
  f.layer(['off', 'ai']);
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'a\n');
}));

test('an update keeps the staged version that was different from the file', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'b\n' });
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', 'a.md']);
  f.write('a.md', 'on disk\n');
  pull(f, { 'a.md': 'one\n', 'b.md': 'theirs\n', 'c.md': 'theirs\n' });
  f.write('b.md', 'theirs\n');
  const update = f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md')], ['on disk\n', 'theirs\n']);
  assert.match(update, /different from the file: git show "refs\/gitlayer\/ai\/edits\^2:<path>"/);
  assert.equal(f.git(['show', 'refs/gitlayer/ai/edits^2:a.md']), 'staged\n');
}));

test('a name that this system refuses stops the update before anything changes', { skip: !windows }, () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const blob = f.git(['rev-parse', 'layer/ai:a.md']).trim();
  const tree = f.git(['mktree'], { input: `100644 blob ${blob}\ta.md\n100644 blob ${blob}\tnotes: today.md\n` }).trim();
  const commit = f.git(['commit-tree', tree, '-p', 'layer/ai', '-m', 'from Linux']).trim();
  f.git(['update-ref', 'refs/heads/layer/ai', commit]);
  f.write('a.md', 'mine\n');
  const refused = f.layer(['on', 'ai'], { ok: false });
  assert.match(refused.stderr, /notes: today\.md[^]*cannot be used on this computer\. Nothing was changed/);
  assert.deepEqual([f.read('a.md'), f.git(['stash', 'list'])], ['mine\n', '']);
  assert.equal(state(f, 'ai').interrupted, false);
}));

test('a name that is too long for this system stops the layer before anything changes', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const first = f.git(['rev-parse', 'layer/ai']).trim();
  const blob = f.git(['rev-parse', 'layer/ai:a.md']).trim();
  const tree = f.git(['mktree'], { input: `100644 blob ${blob}\ta.md\n100644 blob ${blob}\t${'n'.repeat(300)}.md\n` }).trim();
  const long = f.git(['commit-tree', tree, '-p', 'layer/ai', '-m', 'long']).trim();
  f.git(['update-ref', 'refs/heads/layer/ai', long]);
  f.write('a.md', 'mine\n');
  const refused = f.layer(['on', 'ai'], { ok: false }).stderr;
  assert.match(refused, /too long for this computer: n{300}\.md\.\nLayer ai has new commits that cannot be used on this computer\. Nothing was changed/);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').interrupted, state(f, 'ai').outdated], ['mine\n', false, true]);
  // What the message says lets the user save the edit.
  f.git(/git (update-ref .*)/.exec(refused)?.[1]?.split(' ') ?? []);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'mine\n');
  f.git(['update-ref', 'refs/heads/layer/ai', long]);
  f.layer(['off', 'ai']);
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /too long for this computer/);
  assert.deepEqual([state(f, 'ai').active, existsSync(join(f.root, 'a.md')), rules(f), existsSync(join(f.root, '.git/worktrees/ai'))], [false, false, [], false]);
  f.git(['update-ref', 'refs/heads/layer/ai', first]);
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'one\n');
}));

test('a command given for another repository does not act on this one', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  const other = join(dirname(f.root), 'second');
  spawnSync(gitExe, ['init', other], { env: f.env });
  const refused = f.git([`--git-dir=${join(other, '.git')}`, `--work-tree=${other}`, 'layer', 'off', 'ai'], { ok: false });
  assert.match(refused.stderr, /points at another repository/);
  assert.equal(f.read('a.md'), 'a\n');
  f.git([`--git-dir=${join(f.root, '.git')}`, `--work-tree=${f.root}`, 'layer', 'off', 'ai']);
  assert.deepEqual(rules(f), []);
}));

for (const [edited, merged] of [['a.md', 'mine\n2\n3\n4\nfive\n'], ['z.md', '1\n2\n3\n4\nfive\n']] as const) {
  test(`an update that a filter stops halfway does not become an edit of the user, who changed ${edited}`, () => inRepo(f => {
    filter(f, true);
    seed(f, 'ai', { 'a.md': '1\n2\n3\n4\n5\n', 'k.sec': 'one\n', 'z.md': '1\n' });
    pull(f, { 'a.md': '1\n2\n3\n4\nfive\n', 'k.sec': 'two\n', 'new.md': 'new\n' });
    f.write(edited, f.read(edited).replace('1', 'mine'));
    filter(f, false);
    const failed = f.layer(['on', 'ai'], { ok: false });
    assert.match(failed.stderr, /smudge filter up failed[^]*was not updated[^]*run git layer on ai again/);
    assert.deepEqual([f.read(edited).startsWith('mine'), f.git(['stash', 'list']), state(f, 'ai').interrupted], [true, '', false]);
    filter(f, true);
    f.layer(['on', 'ai']);
    assert.deepEqual(['a.md', 'k.sec', 'new.md'].map(path => f.read(path)), [merged, 'two\n', 'new\n']);
    assert.equal(f.read('z.md'), edited === 'z.md' ? 'mine\n' : '1\n');
    assert.equal(f.git(['stash', 'list']), '');
    assert.deepEqual(paths(state(f, 'ai').modified), [edited]);
  }));
}

test('a file inside a submodule is not taken for one of the project', () => inRepo(f => {
  const inside = join(f.root, 'sub');
  f.git(['init', '-q', 'sub']);
  writeFileSync(join(inside, 'a.txt'), 'a\n');
  f.git(['add', '.'], { cwd: inside });
  f.git(['-c', 'user.name=GitLayer Lab', '-c', 'user.email=lab@example.invalid', 'commit', '-m', 'sub'], { cwd: inside });
  f.git(['add', 'sub']);
  f.git(['commit', '-m', 'submodule']);
  seed(f, 'ai', { 'a.md': 'a\n' });
  writeFileSync(join(inside, 'new.md'), 'new\n');
  for (const path of ['sub', 'sub/new.md']) {
    assert.match(f.layer(['add', 'ai', path], { ok: false }).stderr, /is in another repository, sub\. Use git layer inside that folder/);
  }
}));

test('adding a folder says when nothing there can enter the layer', () => inRepo(f => {
  f.write('.gitignore', 'build/\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'ignore']);
  seed(f, 'ai', { 'notes/a.md': 'a\n' });
  f.write('build/out.txt', 'out\n');
  assert.match(f.layer(['add', 'ai', 'build']), /Nothing to add in build\n.*git layer add -f ai <file>\n/);
  assert.doesNotMatch(f.layer(['add', 'ai', 'notes']), /Nothing/);
  assert.match(f.layer(['add', '-f', 'ai', 'build']), /0 updated, 1 new/);
}));

test('an update that cannot take the edits off the disk changes nothing and leaves nothing in the stash', { skip: unstoppable }, async () => {
  const f = fixture();
  seed(f, 'ai', { 'd/a.md': '1\n2\n3\n4\n5\n', 'b.md': 'b\n' });
  pull(f, { 'd/a.md': '1\n2\n3\n4\nfive\n', 'b.md': 'theirs\n' });
  f.write('d/a.md', 'mine\n2\n3\n4\n5\n');
  await held(f, 'd/a.md', () => {
    for (const time of ['first', 'second']) {
      assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /was not updated, and your edits are still in the files/, time);
      assert.equal(f.git(['stash', 'list']), '', time);
    }
    assert.deepEqual([f.read('d/a.md'), f.read('b.md')], ['mine\n2\n3\n4\n5\n', 'b\n']);
    assert.equal(state(f, 'ai').interrupted, false);
  });
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('d/a.md'), f.read('b.md'), f.git(['stash', 'list'])], ['mine\n2\n3\n4\nfive\n', 'theirs\n', '']);
  f.cleanup();
});

test('an update that takes only some of the edits off the disk says where they are', { skip: unstoppable }, async () => {
  const f = fixture();
  const text = '1\n2\n3\n4\n5\n';
  seed(f, 'ai', { 'a.md': text, 'd/h.md': text });
  pull(f, { 'a.md': text.replace('5', 'five'), 'd/h.md': text.replace('5', 'five') });
  f.write('a.md', text.replace('1', 'mine'));
  f.write('d/h.md', text.replace('1', 'mine'));
  await held(f, 'd/h.md', () => {
    for (const time of ['first', 'second']) {
      assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /was not updated, and edits of yours are in git stash\. Close the program/, time);
      assert.equal(f.git(['show', 'stash@{0}:a.md']), text.replace('1', 'mine'), time);
    }
  });
  f.layer(['on', 'ai'], { ok: false });
  f.layer(['commit', 'ai', '-am', 'the file that was open']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('d/h.md')], ['mine\n2\n3\n4\nfive\n', 'mine\n2\n3\n4\nfive\n']);
  f.cleanup();
});

test('a layer that cannot follow branch switches says so', () => inRepo(f => {
  f.layer(['create', 'ai']);
  const lock = join(f.root, '.git/config.lock');
  writeFileSync(lock, '');
  const on = f.layer(['on', 'ai'], { ok: false });
  assert.match(on.stderr, /config[^]*Layer ai will not follow branch switches until this is solved/);
  assert.equal(on.status, 0);
  rmSync(lock);
  assert.equal(f.layer(['on', 'ai'], { ok: false }).stderr, '');
  assert.match(f.git(['config', 'hook.gitlayer.command']), /after-switch/);
}));

test('the suggested commands work in the folder where the user is', () => inRepo(f => {
  f.write('web/CLAUDE.md', 'web\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'web']);
  seed(f, 'ai', { 'CLAUDE.md': 'one\n' });
  pull(f, { 'CLAUDE.md': 'theirs\n' });
  f.write('CLAUDE.md', 'mine\n');
  f.write('web/CLAUDE.md', 'edited\n');
  const web = join(f.root, 'web');
  const conflict = f.layer(['on', 'ai'], { ok: false, cwd: web });
  const command = /To give up your edits instead: git layer (.*)/.exec(conflict.stderr)?.[1] ?? '';
  assert.equal(command, 'restore ai --staged --worktree ../CLAUDE.md');
  f.layer(command.split(' '), { cwd: web });
  assert.deepEqual([f.read('CLAUDE.md'), f.read('web/CLAUDE.md')], ['theirs\n', 'edited\n']);
}));

for (const name of ['vendor', 'three.js']) {
  test(`a submodule of the layer, ${name}, stays out of the project`, () => inRepo(f => {
    seed(f, 'ai', { 'a.md': 'a\n' });
    f.layer(['off', 'ai']);
    f.git(['switch', 'layer/ai']);
    f.git(['init', '-q', name]);
    f.write(`${name}/lib.txt`, 'lib\n');
    f.git(['add', '.'], { cwd: join(f.root, name) });
    f.git(['-c', 'user.name=GitLayer Lab', '-c', 'user.email=lab@example.invalid', 'commit', '-m', 'lib'], { cwd: join(f.root, name) });
    f.git(['add', name]);
    f.git(['commit', '-m', name]);
    renameSync(join(f.root, name), join(dirname(f.root), name));
    f.git(['switch', 'main']);
    f.layer(['on', 'ai']);
    rmSync(join(f.root, name), { recursive: true, force: true });
    renameSync(join(dirname(f.root), name), join(f.root, name));
    f.layer(['status']);
    assert.equal(f.git(['status', '--porcelain']), '');
    // Another worktree does not have the submodule, and writes the same rules.
    const other = join(dirname(f.root), 'second');
    f.git(['worktree', 'add', '--detach', other]);
    f.layer(['status'], { cwd: other });
    assert.equal(f.git(['status', '--porcelain']), '');
  }));
}

/** What the message of a replaced file says that it had. */
function replaced(f: Fixture, path: string, answer: { stderr: string }): string {
  const copy = new RegExp(`ai: ${path.replaceAll('.', '\\.')} had only the beginning of its content[^]*?git cat-file blob ([0-9a-f]+)`).exec(answer.stderr)?.[1];
  assert.ok(copy, answer.stderr);
  return f.git(['cat-file', 'blob', copy]);
}

for (const next of ['on', 'off']) {
  test(`after an on that died, ${next} says where the content of a file that the user cut is`, () => inRepo(f => {
    seed(f, 'ai', { 'a.md': '1\n2\n3\n', 'b.md': 'one\n' });
    halfOn(f);
    f.write('a.md', '1\n2\n');
    f.write('b.md', 'one\n');
    const answer = f.layer([next, 'ai'], { ok: false });
    assert.deepEqual([answer.status, replaced(f, 'a.md', answer)], [0, '1\n2\n']);
    f.layer(['on', 'ai']);
    assert.deepEqual([f.read('a.md'), state(f, 'ai').modified, state(f, 'ai').hidden], ['1\n2\n3\n', [], []]);
  }));
}

test('after an update that died, on says where the content of the files that the user cut is', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n2\n3\n', 'b.md': 'one\n' });
  const before = f.git(['rev-parse', 'layer/ai']).trim();
  pull(f, { 'a.md': '1\n2\n3\n4\n', 'b.md': 'theirs\n', 'own.env': 'KEY=1\nOTHER=2\n' });
  died(f, before, true);
  f.write('a.md', '1\n2\n');
  f.write('own.env', 'KEY=1\n');
  f.write('b.md', 'theirs\n');
  const answer = f.layer(['on', 'ai'], { ok: false });
  assert.deepEqual([answer.status, replaced(f, 'a.md', answer), replaced(f, 'own.env', answer)], [0, '1\n2\n', 'KEY=1\n']);
  assert.deepEqual([f.read('a.md'), f.read('own.env'), state(f, 'ai').modified], ['1\n2\n3\n4\n', 'KEY=1\nOTHER=2\n', []]);
}));

test('a file that the user cut after an off that did not finish is kept', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n2\n3\n', 'b.md': 'one\n' });
  halfOff(f);
  f.write('a.md', '1\n2\n');
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /some files differ from the commit: a\.md/);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').hidden], ['1\n2\n', [{ path: 'a.md', by: 'untracked file' }]]);
}));

test('a move made by hand in the context, after a commit that died, does not take the branch back', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  pull(f, { 'a.md': 'theirs\n' });
  f.layer(['on', 'ai']);
  const tip = f.git(['rev-parse', 'layer/ai']).trim();
  waiting(f);
  f.layer(['status']);
  f.git([inContext(f), 'reset', '-q', '--soft', 'HEAD~1']);
  f.layer(['status']);
  assert.equal(f.git(['rev-parse', 'layer/ai']).trim(), tip);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.git(['rev-parse', 'layer/ai']).trim(), f.read('a.md')], [tip, 'theirs\n']);
}));

test('a commit that git layer did not see does not move the branch that another folder has selected', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  waiting(f);
  f.layer(['status']);
  const second = join(dirname(f.root), 'second');
  f.git(['worktree', 'add', '-q', second, 'layer/ai']);
  const tip = f.git(['rev-parse', 'layer/ai']).trim();
  f.write('a.md', 'mine\n');
  f.git([inContext(f), 'commit', '-am', 'mine']);
  const { staged, outdated } = state(f, 'ai');
  assert.deepEqual([paths(staged), outdated, f.git(['rev-parse', 'layer/ai']).trim()], [['a.md'], false, tip]);
  assert.equal(f.git(['status', '--porcelain'], { cwd: second }), '');
}));

test('an update that fails says that the edits of an older one are in the stash', () => inRepo(f => {
  filter(f, true);
  seed(f, 'ai', { 'a.md': '1\n2\n3\n4\n5\n', 'k.sec': 'one\n' });
  pull(f, { 'a.md': '1\n2\n3\n4\nfive\n', 'k.sec': 'two\n' });
  f.write('a.md', 'mine\n2\n3\n4\n5\n');
  f.git([inContext(f), `--work-tree=${f.root}`, 'stash', 'push', '-m', 'your edits to layer/ai, waiting for the update']);
  filter(f, false);
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /was not updated[^]*Edits of yours to ai, from an update that did not finish, are in git stash/);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /To see them: git stash show -p "stash@\{0\}"[^]*git stash drop "stash@\{0\}"/);
  assert.match(f.layer(['status']), /^ai: active; .*edits of yours are in git stash: run on to put them back/m);
  assert.equal(state(f, 'ai').inStash, true);
  filter(f, true);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').inStash, f.git(['stash', 'list'])], ['mine\n2\n3\n4\nfive\n', false, '']);
}));

test('an update goes back when a filter fails with the text of a lock', () => inRepo(f => {
  filter(f, true);
  seed(f, 'ai', { 'a.md': 'one\n', 'k.sec': 'one\n', 'z.md': 'one\n' });
  pull(f, { 'a.md': 'theirs\n', 'k.sec': 'two\n', 'z.md': 'theirs\n' });
  f.git(['config', 'filter.up.smudge', 'echo "cannot create keys/index.lock" >&2; false']);
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /keys\/index\.lock[^]*was not updated/);
  assert.deepEqual([f.read('a.md'), f.read('z.md'), existsSync(join(f.root, '.git/worktrees/ai/index.lock'))], ['one\n', 'one\n', false]);
}));

test('an update leaves the lock of another Git command alone', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  pull(f, { 'a.md': 'theirs\n' });
  const lock = join(f.root, '.git/worktrees/ai/index.lock');
  writeFileSync(lock, 'theirs');
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /index\.lock/);
  assert.deepEqual([existsSync(lock), f.read('a.md')], [true, 'one\n']);
  rmSync(lock);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').modified], ['theirs\n', []]);
}));

test('an edit keeps the branch from being selected during an interruption too, and only while it is there', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const before = f.git(['rev-parse', 'layer/ai']).trim();
  pull(f, { 'a.md': 'theirs\n' });
  died(f, before, false);
  f.write('b.md', 'mine\n');
  f.layer(['status']);
  assert.match(f.git(['switch', 'layer/ai'], { ok: false }).stderr, /already (used by worktree|checked out)/);
  assert.equal(f.read('b.md'), 'mine\n');
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md')], ['theirs\n', 'mine\n']);
  f.layer(['restore', 'ai', 'b.md']);
  // An off that stopped, with a file that is already gone.
  halfOff(f);
  unlinkSync(join(f.root, 'a.md'));
  f.layer(['status']);
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'theirs\n');
  f.git(['switch', 'layer/ai']);
}));

test('a commit is known by its branch when the environment names the action of Git', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  f.env.GIT_REFLOG_ACTION = 'something else';
  f.layer(['commit', 'ai', '-am', 'mine']);
  const { staged, modified, outdated } = state(f, 'ai');
  assert.deepEqual([staged, modified, outdated], [[], [], false]);
}));

test('a file cut by the user before an on that died is kept, even when an off had stopped before', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n2\n3\n', 'b.md': 'one\n' });
  halfOff(f);
  unlinkSync(join(f.root, 'b.md'));
  f.write('a.md', '1\n2\n');
  stopAt(f, 'checkout-index -a', ['on', 'ai']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').hidden], ['1\n2\n', [{ path: 'a.md', by: 'untracked file' }]]);
}));

test('a file written only in part is known for what it is after the next command dies too', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'm.md': 'one\n' });
  const before = f.git(['rev-parse', 'layer/ai']).trim();
  pull(f, { 'a.md': 'theirs\n', 'm.md': 'theirs\n' });
  died(f, before, true);
  f.write('m.md', 'thei');
  stopAt(f, 'read-tree', ['on', 'ai']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('m.md'), state(f, 'ai').modified, f.git(['stash', 'list'])], ['theirs\n', 'theirs\n', [], '']);
}));

test('an edit keeps the branch from being selected after the first on died', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  halfOn(f);
  unlinkSync(join(f.root, '.git/worktrees/ai/layer-head'));
  f.write('a.md', 'mine\n');
  f.layer(['status']);
  assert.match(f.git(['switch', 'layer/ai'], { ok: false }).stderr, /already (used by worktree|checked out)/);
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'mine\n');
}));

/** A filter that takes lines out when a file enters Git, as nbstripout does with the output of a notebook. */
function strip(f: Fixture): void {
  f.git(['config', 'filter.strip.clean', 'sed /^OUT/d']);
  f.git(['config', 'filter.strip.smudge', 'cat']);
  writeFileSync(join(f.root, '.git/info/attributes'), '*.nb filter=strip\n');
}
/** What the message about a filter says that the file had. */
function whole(f: Fixture, path: string, answer: { stderr: string }): string {
  const copy = new RegExp(`keeps part of ${path.replaceAll('.', '\\.')} out of Git[^]*?git cat-file blob ([0-9a-f]+)`).exec(answer.stderr)?.[1];
  assert.ok(copy, answer.stderr);
  return f.git(['cat-file', 'blob', copy]);
}

test('a file of the user is not taken for the layer\'s when a filter hides the difference', () => inRepo(f => {
  strip(f);
  seed(f, 'ai', { 'note.nb': 'cell\n', 'same.nb': 'cell\n' });
  f.layer(['off', 'ai']);
  f.write('note.nb', 'cell\nOUT mine\n');
  f.write('same.nb', 'cell\n');
  f.layer(['on', 'ai']);
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'note.nb', by: 'untracked file' }]);
  f.layer(['off', 'ai']);
  assert.deepEqual([f.read('note.nb'), existsSync(join(f.root, 'same.nb'))], ['cell\nOUT mine\n', false]);
}));

test('an update says where the part of a file that a filter keeps out of Git is', () => inRepo(f => {
  strip(f);
  seed(f, 'ai', { 'a.md': 'one\n', 'note.nb': 'cell\n', 'other.nb': 'cell\n' });
  // The edits go to the stash.
  pull(f, { 'a.md': 'theirs\n' });
  f.write('a.md', 'mine\n');
  f.write('note.nb', 'cell 2\nOUT mine\n');
  f.write('other.nb', 'cell\nOUT mine\n');
  const edited = f.layer(['on', 'ai'], { ok: false });
  // Git compares the size first, so to it the second one is edited too.
  assert.equal(whole(f, 'note.nb', edited), 'cell 2\nOUT mine\n');
  if (f.read('other.nb') !== 'cell\nOUT mine\n') assert.equal(whole(f, 'other.nb', edited), 'cell\nOUT mine\n');
  assert.doesNotMatch(edited.stderr, /keeps part of a\.md/);
  f.layer(['restore', 'ai', '--staged', '--worktree', 'a.md', 'note.nb']);
  // Something of the user is in the way, and every file is written again.
  f.write('other.nb', 'cell\nOUT mine\n');
  f.layer(['add', 'ai', 'other.nb']);
  pull(f, { 'new.md': 'theirs\n' });
  f.write('new.md', 'mine\n');
  assert.equal(whole(f, 'other.nb', f.layer(['on', 'ai'], { ok: false })), 'cell\nOUT mine\n');
  assert.deepEqual([f.read('new.md'), state(f, 'ai').hidden], ['mine\n', [{ path: 'new.md', by: 'untracked file' }]]);
}));

test('the number of a process that ended, now of another program, does not hold the layer', { skip: process.platform === 'darwin' }, () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  // The number is of this process, which did not start at that moment.
  writeFileSync(join(f.root, '.git/worktrees/ai/layer-busy'), `${process.pid} 1\n`);
  assert.equal(state(f, 'ai').interrupted, true);
  f.layer(['on', 'ai']);
  assert.equal(state(f, 'ai').interrupted, false);
}));

test('a second commit waits for the one that has the editor open', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  const marker = join(f.root, '.git/worktrees/ai/layer-commit');
  writeFileSync(marker, `${process.pid}\n`);
  assert.match(f.layer(['commit', 'ai', '-am', 'second'], { ok: false }).stderr, /Layer ai is already being committed/);
  assert.equal(existsSync(marker), true);
  rmSync(marker);
  f.layer(['commit', 'ai', '-am', 'first']);
  assert.equal(state(f, 'ai').modified.length, 0);
}));

test('a commit that Git makes without writing the index is finished by on', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const index = join(f.root, '.git/worktrees/ai/index');
  const script = join(dirname(f.root), 'home', windows ? 'commit.cmd' : 'commit.sh');
  writeFileSync(script, windows
    ? `@echo off\r\necho %* | findstr /C:"commit -am" >nul || goto run\r\ncopy /y "${index.replaceAll('/', '\\')}" "${script}.index" >nul\r\n"${gitExe}" %*\r\ncopy /y "${script}.index" "${index.replaceAll('/', '\\')}" >nul\r\nexit /b 128\r\n:run\r\n"${gitExe}" %*\r\n`
    : `#!/bin/sh\ncase "$*" in *"commit -am"*) cp "${index}" "$0.index"; "${gitExe}" "$@"; cp "$0.index" "${index}"; exit 128;; esac\nexec "${gitExe}" "$@"\n`, { mode: 0o755 });
  f.write('a.md', 'mine\n');
  f.env.GIT_LAYER_GIT = script;
  assert.equal(f.layer(['commit', 'ai', '-am', 'mine'], { ok: false }).status, 128);
  f.env.GIT_LAYER_GIT = gitExe;
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'mine\n');
  assert.equal(state(f, 'ai').outdated, true);
  f.layer(['on', 'ai']);
  const { staged, modified, outdated } = state(f, 'ai');
  assert.deepEqual([staged, modified, outdated, f.read('a.md')], [[], [], false, 'mine\n']);
}));

/** A script of the project that Git runs after a branch switch, and that takes away what no branch has. */
const cleaner = (f: Fixture): void => writeFileSync(join(dirname(f.root), 'home/hooks/post-checkout'), '#!/bin/sh\ngit clean -fdq\n', { mode: 0o755 });

test('a hook of the project that cleans after a switch does not run when a layer is updated or restored', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const mine = (): string[] => [f.read('app/base.txt'), f.read('a.md'), f.read('b.md')];
  f.write('app/base.txt', 'edited\n');
  pull(f, { 'a.md': 'two\n' });
  cleaner(f);
  f.layer(['on', 'ai']);
  assert.deepEqual(mine(), ['edited\n', 'two\n', 'one\n']);
  f.write('b.md', 'mine\n');
  f.layer(['restore', 'ai', 'b.md']);
  assert.deepEqual(mine(), ['edited\n', 'two\n', 'one\n']);
  f.write('b.md', 'mine\n');
  f.layer(['restore', 'ai', '--staged', '--worktree', '--source=HEAD~1', 'a.md']);
  assert.deepEqual(mine(), ['edited\n', 'one\n', 'mine\n']);
}));

for (const [what, text] of [['changes', 'theirs\n'], ['deletes', null]] as const) {
  test(`an update that ${what} a file which is now of the selected branch leaves the one on disk alone`, () => inRepo(f => {
    seed(f, 'ai', { 'CLAUDE.md': 'rules\n', 'b.md': 'one\n' });
    f.git(['add', '-f', 'CLAUDE.md']);
    f.git(['commit', '-m', 'the rules are of the project now']);
    f.layer(['status']);
    pull(f, { 'CLAUDE.md': text, 'b.md': 'two\n' });
    f.layer(['on', 'ai']);
    assert.deepEqual([f.read('CLAUDE.md'), f.read('b.md'), f.git(['status', '--porcelain'])], ['rules\n', 'two\n', '']);
    f.layer(['off', 'ai']);
    assert.deepEqual([f.read('CLAUDE.md'), f.git(['status', '--porcelain'])], ['rules\n', '']);
  }));
}

test('an update does not write where the selected branch has a file that the user deleted', () => inRepo(f => {
  f.write('docs/x.md', 'project\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'docs']);
  seed(f, 'ai', { 'a.md': 'one\n' });
  unlinkSync(join(f.root, 'docs/x.md'));
  f.write('a.md', 'one\nmine\n');
  pull(f, { 'docs/x.md': 'layer\n' });
  f.layer(['on', 'ai']);
  assert.deepEqual([f.git(['status', '--porcelain']), f.read('a.md')], [' D docs/x.md\n', 'one\nmine\n']);
  assert.deepEqual(paths(state(f, 'ai').hidden), ['docs/x.md']);
}));

test('an update does not write behind a link that the user put in the place of a folder', () => inRepo(f => {
  seed(f, 'ai', { 'docs/a.md': 'one\n', 'b.md': 'one\n' });
  const shared = join(dirname(f.root), 'shared');
  renameSync(join(f.root, 'docs'), shared);
  symlinkSync(shared, join(f.root, 'docs'), 'junction');
  pull(f, { 'docs/a.md': 'two\n', 'docs/new.md': 'two\n', 'b.md': 'two\n' });
  f.layer(['on', 'ai']);
  assert.deepEqual([readdirSync(shared), f.read('docs/a.md'), f.read('b.md')], [['a.md'], 'one\n', 'two\n']);
}));

test('the editor of a commit does not have the layer as its repository', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'two\n');
  const home = join(dirname(f.root), 'home').replaceAll('\\', '/');
  writeFileSync(join(home, 'editor.sh'), `git rev-parse --absolute-git-dir > "${home}/seen"\nenv | grep '^GIT_CONFIG_PARAMETERS' >> "${home}/seen"\necho "from the editor" > "$1"\n`);
  f.env.GIT_EDITOR = `sh "${home}/editor.sh"`;
  f.layer(['commit', 'ai', '-a']);
  assert.equal(f.git(['log', '-1', '--format=%s', 'layer/ai']), 'from the editor\n');
  assert.equal(f.read('../home/seen'), `${f.git(['rev-parse', '--absolute-git-dir'])}`);
}));

test('a file that became a folder does not take into the layer what the project ignores', () => inRepo(f => {
  f.write('.gitignore', '.env\nbuild/\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'rules']);
  seed(f, 'ai', { conf: 'one\n', 'old/a': 'a\n' });
  unlinkSync(join(f.root, 'conf'));
  f.write('conf/.env', 'PASSWORD=1\n');
  f.layer(['add', 'ai', 'conf']);
  assert.deepEqual(state(f, 'ai').staged, [{ status: 'D', path: 'conf' }]);
  f.write('conf/build/big.bin', 'x\n');
  f.write('conf/a', 'a\n');
  // And a folder that became a file enters at once.
  rmSync(join(f.root, 'old'), { recursive: true });
  f.write('old', 'file\n');
  f.layer(['add', 'ai', 'conf', 'old']);
  f.layer(['commit', 'ai', '-m', 'the opposite']);
  assert.deepEqual(f.files('layer/ai'), ['conf/a', 'old']);
  f.layer(['off', 'ai']);
  assert.deepEqual([f.read('conf/.env'), existsSync(join(f.root, 'conf/a')), existsSync(join(f.root, 'old'))], ['PASSWORD=1\n', false, false]);
}));

test('off waits for a commit that has the editor open', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const marker = join(f.root, '.git/worktrees/ai/layer-commit');
  writeFileSync(marker, `${process.pid}\n`);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /Layer ai is being committed/);
  assert.equal(f.read('a.md'), 'one\n');
  rmSync(marker);
  f.layer(['off', 'ai']);
}));

test('a layer with a submodule can be turned off, and the folder of the submodule stays', () => inRepo(f => {
  const library = join(dirname(f.root), 'library');
  mkdirSync(library);
  for (const args of [['init', '-b', 'main'], ['-c', 'user.name=L', '-c', 'user.email=l@example.invalid', 'commit', '--allow-empty', '-m', 'library']]) f.git(args, { cwd: library });
  writeFileSync(join(dirname(f.root), 'home/gitconfig'), '[protocol "file"]\n\tallow = always\n');
  f.layer(['create', 'ai']);
  f.git(['switch', 'layer/ai']);
  f.git(['submodule', 'add', library.replaceAll('\\', '/'), 'vendor']);
  f.write('a.md', 'one\n');
  f.git(['add', 'a.md']);
  f.git(['commit', '-m', 'submodule']);
  f.git(['switch', 'main']);
  for (let i = 0; i < 2; i++) {
    f.layer(['on', 'ai']);
    assert.deepEqual(state(f, 'ai').hidden, []);
    assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /submodule stays on disk.*vendor/);
    assert.deepEqual([state(f, 'ai').active, existsSync(join(f.root, 'a.md')), existsSync(join(f.root, 'vendor/.git'))], [false, false, true]);
  }
}));

test('an update puts the edits back when the configuration asks git stash for the index too', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n2\n3\n4\n5\n' });
  f.git(['config', 'stash.index', 'true']);
  f.write('a.md', 'mine\n2\n3\n4\n5\n');
  f.layer(['add', 'ai', 'a.md']);
  pull(f, { 'a.md': 'theirs\n2\n3\n4\n5\n' });
  f.layer(['on', 'ai'], { ok: false });
  const { inStash, conflicts } = state(f, 'ai');
  assert.deepEqual([inStash, conflicts.map(item => item.path)], [false, ['a.md']]);
  assert.match(f.read('a.md'), /<<<<<<<[^]*theirs[^]*mine/);
}));

test('status does not take what a merge brings for something that the user added', () => inRepo(f => {
  branch(f, 'feature', { 'conf/x': 'project\n', 'app/base.txt': 'feature\n' });
  f.write('app/base.txt', 'main\n');
  f.git(['commit', '-am', 'main']);
  seed(f, 'ai', { 'conf/x': 'layer\n' });
  assert.notEqual(f.git(['merge', 'feature'], { ok: false }).status, 0);
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'conf/x', by: 'main' }]);
  assert.doesNotMatch(f.layer(['status']), /git rm --cached/);
}));

test('edits follow a file when the update changes only the capitals of its name', { skip: !oneCase }, () => inRepo(f => {
  const lines = Array.from({ length: 20 }, (_, i) => `${i}\n`);
  seed(f, 'ai', { 'a.md': lines.join('') });
  f.write('a.md', ['mine\n', ...lines.slice(1)].join(''));
  const tree = join(dirname(f.root), 'colleague');
  f.git(['worktree', 'add', '--detach', tree, 'layer/ai']);
  f.git(['mv', 'a.md', 'A.md'], { cwd: tree });
  f.git(['commit', '-m', 'capitals'], { cwd: tree });
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['rev-parse', 'HEAD'], { cwd: tree }).trim()]);
  f.git(['worktree', 'remove', tree]);
  f.layer(['on', 'ai']);
  assert.equal(readdirSync(f.root).includes('A.md'), true);
  assert.equal(f.read('A.md').startsWith('mine\n1\n'), true);
  assert.deepEqual([state(f, 'ai').modified, f.git(['stash', 'list'])], [[{ status: 'M', path: 'A.md' }], '']);
}));

test('off does not suggest a command that deletes a new file', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('plan.md', 'draft\n');
  f.layer(['add', 'ai', 'plan.md']);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /restore ai --staged <paths>\.\n?$/);
  f.write('a.md', 'mine\n');
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /--staged --worktree <paths>\. For these, only --staged: plan\.md\./);
  f.layer(['restore', 'ai', '--staged', 'plan.md']);
  assert.equal(f.read('plan.md'), 'draft\n');
}));

/** A layer with a file that Git always shows as changed: its line endings in the commit are not the ones that the attributes
 *  of the project ask for. And an update for another file, whose place the project took. */
function seemsChanged(f: Fixture): void {
  f.write('.gitattributes', '*.sh text eol=lf\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'attributes']);
  f.layer(['create', 'ai']);
  f.git(['switch', 'layer/ai']);
  for (const [path, text] of [['w.sh', 'one\r\ntwo\r\n'], ['a.md', 'a\n'], ['shared.md', 's\n']] as const) f.write(path, text);
  f.git(['add', '.']);
  f.git(['commit', '-m', 'from the branch']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
  f.git(['add', '-f', 'shared.md']);
  f.git(['commit', '-m', 'shared is of the project now']);
  f.layer(['status']);
  pull(f, { 'shared.md': 'theirs\n' });
}
for (const edit of [true, false]) {
  test(`a file that only seems changed does not hold an update back${edit ? ', nor the edits in the stash' : ''}`, () => inRepo(f => {
    seemsChanged(f);
    if (edit) f.write('a.md', 'a\nmine\n');
    for (let i = 0; i < 2; i++) f.layer(['on', 'ai']);
    // git stash can change the line endings to what the attributes say.
    assert.deepEqual([f.read('a.md'), f.read('w.sh').replaceAll('\r', ''), f.read('shared.md')], [edit ? 'a\nmine\n' : 'a\n', 'one\ntwo\n', 's\n']);
    const { outdated, interrupted, inStash, hidden } = state(f, 'ai');
    assert.deepEqual([outdated, interrupted, inStash, paths(hidden), f.git(['stash', 'list'])], [false, false, false, ['shared.md'], '']);
  }));
}

/** A layer with a submodule in `vendor`, on. */
function withSubmodule(f: Fixture): void {
  f.layer(['create', 'ai']);
  f.git(['switch', 'layer/ai']);
  f.git(['init', '-q', 'vendor']);
  f.write('vendor/lib.txt', 'lib\n');
  f.git(['add', '.'], { cwd: join(f.root, 'vendor') });
  f.git(['-c', 'user.name=GitLayer Lab', '-c', 'user.email=lab@example.invalid', 'commit', '-m', 'lib'], { cwd: join(f.root, 'vendor') });
  f.write('a.md', 'one\n');
  f.write('shared.md', 's\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'submodule']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
}

test('work inside a submodule does not hold an update or off back, and stays there', () => inRepo(f => {
  withSubmodule(f);
  f.git(['add', '-f', 'shared.md']);
  f.git(['commit', '-m', 'shared is of the project now']);
  f.write('vendor/lib.txt', 'lib\nmine\n');
  f.write('a.md', 'one\nmine\n');
  pull(f, { 'shared.md': 'theirs\n' });
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('vendor/lib.txt'), f.git(['stash', 'list'])], ['one\nmine\n', 'lib\nmine\n', '']);
  assert.deepEqual([state(f, 'ai').outdated, state(f, 'ai').modified], [false, [{ status: 'M', path: 'a.md' }]]);
  f.layer(['restore', 'ai', 'a.md']);
  f.layer(['off', 'ai']);
  assert.deepEqual([state(f, 'ai').active, f.read('vendor/lib.txt')], [false, 'lib\nmine\n']);
}));

test('a submodule at another commit goes through an update and off, and stays at that commit', () => inRepo(f => {
  const library = join(dirname(f.root), 'library');
  mkdirSync(library);
  const inLibrary = (args: string[]): string => f.git(['-c', 'user.name=L', '-c', 'user.email=l@example.invalid', ...args], { cwd: library }).trim();
  inLibrary(['init', '-b', 'main']);
  for (const text of ['one', 'two']) inLibrary(['commit', '--allow-empty', '-m', text]);
  writeFileSync(join(dirname(f.root), 'home/gitconfig'), '[protocol "file"]\n\tallow = always\n');
  f.layer(['create', 'ai']);
  f.git(['switch', 'layer/ai']);
  f.git(['submodule', 'add', library.replaceAll('\\', '/'), 'vendor']);
  for (const path of ['a.md', 'shared.md']) f.write(path, 'one\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'submodule']);
  f.git(['switch', 'main']);
  f.layer(['on', 'ai']);
  f.git(['add', '-f', 'shared.md']);
  f.git(['commit', '-m', 'shared is of the project now']);
  const older = inLibrary(['rev-parse', 'HEAD~1']);
  f.git(['checkout', '-q', older], { cwd: join(f.root, 'vendor') });
  const at = (): string => f.git(['rev-parse', 'HEAD'], { cwd: join(f.root, 'vendor') }).trim();
  for (const [i, staged] of [false, true].entries()) {
    f.write('a.md', `one\nmine ${i}\n`);
    if (staged) f.layer(['add', 'ai', 'vendor']);
    pull(f, { 'shared.md': `theirs ${i}\n` });
    f.layer(['on', 'ai']);
    assert.deepEqual([f.read('a.md'), at(), f.git(['stash', 'list']), f.git(['status', '--porcelain'])], [`one\nmine ${i}\n`, older, '', '']);
    assert.deepEqual([paths(state(f, 'ai').hidden), paths(state(f, 'ai').modified)], [['shared.md'], ['a.md', 'vendor']]);
    f.layer(['restore', 'ai', 'a.md']);
  }
  f.layer(['off', 'ai']);
  assert.deepEqual([state(f, 'ai').active, at()], [false, older]);
  f.layer(['on', 'ai']);
  assert.deepEqual([paths(state(f, 'ai').modified), at()], [['vendor'], older]);
}));

test('off with a submodule does not end while a file saved at that instant is there', () => inRepo(f => {
  withSubmodule(f);
  const script = join(dirname(f.root), 'home', windows ? 'save.cmd' : 'save.sh');
  writeFileSync(script, windows
    ? `@echo off\r\necho %* | findstr /C:"sparse-checkout reapply" >nul || goto run\r\necho saved>> "${join(f.root, 'a.md')}"\r\n:run\r\n"${gitExe}" %*\r\n`
    : `#!/bin/sh\ncase "$*" in *"sparse-checkout reapply"*) echo saved >> "${join(f.root, 'a.md')}";; esac\nexec "${gitExe}" "$@"\n`, { mode: 0o755 });
  f.env.GIT_LAYER_GIT = script;
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /was not fully deactivated/);
  f.env.GIT_LAYER_GIT = gitExe;
  assert.match(f.read('a.md'), /^one\nsaved/);
  assert.equal(f.git(['status', '--porcelain', 'a.md']), '');
}));

test('an update that a filter would leave without files does not start', () => inRepo(f => {
  const broken = join(dirname(f.root), 'home/broken').replaceAll('\\', '/');
  f.git(['config', 'filter.big.clean', 'cat']);
  f.git(['config', 'filter.big.smudge', `test ! -e "${broken}" && cat`]);
  f.git(['config', 'filter.big.required', 'true']);
  f.write('.gitattributes', '*.bin filter=big\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'filter']);
  seed(f, 'ai', { 'm.bin': 'one\n', 'a.md': 'one\n', 'shared.md': 's\n' });
  f.git(['add', '-f', 'shared.md']);
  f.git(['commit', '-m', 'shared is of the project now']);
  f.write('a.md', 'one\nmine\n');
  pull(f, { 'm.bin': 'two\n', 'shared.md': 'theirs\n' });
  writeFileSync(broken, '');
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /a filter of the project failed for m\.bin/);
  assert.deepEqual([f.read('m.bin'), f.read('a.md'), f.git(['stash', 'list'])], ['one\n', 'one\nmine\n', '']);
  rmSync(broken);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('m.bin'), f.read('a.md'), f.git(['stash', 'list'])], ['two\n', 'one\nmine\n', '']);
}));

test('a commit says where the work is that a hook replaced with an old entry of the stash', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('app/base.txt', 'an older idea\n');
  f.git(['stash', 'push']);
  f.write('app/base.txt', 'the work of today\n');
  // Nothing of the layer is there to stash, and the hook takes the entry of the project.
  hook(f, 'git stash push --keep-index; git stash pop; exit 0');
  const copy = /app\/base\.txt changed during the commit[^]*?git cat-file blob ([0-9a-f]+)/.exec(f.layer(['commit', 'ai', '--amend', '-m', 'better'], { ok: false }).stderr)?.[1];
  // An old Git puts the old entry in a file with another name.
  if (f.read('app/base.txt') === 'the work of today\n') return;
  assert.ok(copy);
  assert.equal(f.git(['cat-file', 'blob', copy]), 'the work of today\n');
}));

test('edits wait when a file has other capitals and another content after an update', { skip: !oneCase }, () => inRepo(f => {
  const lines = (from: number): string => Array.from({ length: 20 }, (_, i) => `${from + i}\n`).join('');
  seed(f, 'ai', { 'a.md': lines(1) });
  f.write('a.md', `mine\n${lines(1)}`);
  const tree = join(dirname(f.root), 'colleague');
  f.git(['worktree', 'add', '--detach', tree, 'layer/ai']);
  f.git(['mv', 'a.md', 'A.md'], { cwd: tree });
  writeFileSync(join(tree, 'A.md'), lines(100));
  f.git(['commit', '-am', 'capitals'], { cwd: tree });
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['rev-parse', 'HEAD'], { cwd: tree }).trim()]);
  f.git(['worktree', 'remove', tree]);
  f.layer(['on', 'ai'], { ok: false });
  assert.deepEqual([f.read('A.md'), state(f, 'ai').inStash, state(f, 'ai').conflicts], [lines(100), true, []]);
  assert.equal(f.git(['show', 'stash@{0}:a.md']), `mine\n${lines(1)}`);
}));

const pages = '1\n2\n3\n4\n5\n';
test('a staged change goes back to the disk before an update, when its file was hidden and its place is free', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': pages });
  f.write('a.md', `${pages}mine\n`);
  f.layer(['add', 'ai', 'a.md']);
  f.git(['merge', '--ff-only', 'theirs']);
  f.layer(['status']);
  // No hook of Git says that this one frees the place.
  f.git(['reset', '--hard', 'HEAD~1']);
  pull(f, { 'a.md': `theirs\n${pages}` });
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), `theirs\n${pages}mine\n`);
}));

test('giving up a staged change that is not on disk says how to see it', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  f.layer(['add', 'ai', 'a.md']);
  f.git(['switch', 'theirs']);
  pull(f, { 'a.md': 'two\n' });
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /staged change of yours is in a hidden file: a\.md[^]*git layer diff ai --staged[^]*git layer restore ai --staged a\.md/);
  const content = /a\.md: what was staged is not on disk[^]*git cat-file blob ([0-9a-f]+)/.exec(f.layer(['restore', 'ai', '--staged', 'a.md'], { ok: false }).stderr)?.[1];
  assert.ok(content);
  assert.equal(f.git(['cat-file', 'blob', content]), 'mine\n');
  assert.equal(f.read('a.md'), 'project\n');
}));

for (const when of ['', ', when Git did not run the hook']) test(`add says how to see the staged change that it replaces in a file that was hidden${when}`, () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  f.layer(['add', 'ai', 'a.md']);
  f.git([...(when ? ['-c', 'hook.gitlayer.enabled=false'] : []), 'switch', 'theirs']);
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-qm', 'not of the project']);
  const { status, stderr } = f.layer(['add', 'ai', 'a.md'], { ok: false });
  const content = /a\.md: what was staged is not on disk[^]*git cat-file blob ([0-9a-f]+)/.exec(stderr)?.[1];
  assert.ok(content, stderr);
  assert.deepEqual([status, f.git(['cat-file', 'blob', content]), f.read('a.md')], [0, 'mine\n', 'project\n']);
}));

test('a new file in the place of a staged deletion is visible to Git, which does not replace it', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  rmSync(join(f.root, 'a.md'));
  f.layer(['add', 'ai', '.']);
  f.write('a.md', 'new\n');
  assert.equal(f.git(['status', '--porcelain']), '?? a.md\n');
  assert.notEqual(f.git(['switch', 'theirs'], { ok: false }).status, 0);
  f.layer(['commit', 'ai', '-m', 'without a.md']);
  assert.deepEqual([f.read('a.md'), f.files('layer/ai'), f.git(['status', '--porcelain'])], ['new\n', ['b.md'], '?? a.md\n']);
}));

test('a file that Git does not show because of a layer of another worktree is named', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const other = join(dirname(f.root), 'other');
  f.git(['worktree', 'add', '-q', '-b', 'other', other]);
  f.layer(['on', 'ai'], { cwd: other });
  writeFileSync(join(other, 'new.md'), 'of other\n');
  f.layer(['add', 'ai', 'new.md'], { cwd: other });
  const named = /does not show these files of yours[^]*another worktree: new\.md\n.*git layer add -f \S+ <file>/;
  assert.doesNotMatch(f.layer(['status']), named);
  f.write('new.md', 'of main\n');
  for (const command of [['add', 'ai', '.'], ['status'], ['off', 'ai'], ['status']]) assert.match(f.layer(command), named, command.join(' '));
  f.layer(['on', 'ai']);
  f.layer(['add', '-f', 'ai', 'new.md']);
  assert.doesNotMatch(f.layer(['status']), named);
  assert.deepEqual([paths(state(f, 'ai').staged), f.read('new.md')], [['new.md'], 'of main\n']);
}));

test('a file that the project ignores, and a folder, are not among the ones that a layer of another worktree hides', () => inRepo(f => {
  f.write('.gitignore', '.env\nbuild/\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'rules']);
  const other = join(dirname(f.root), 'other');
  f.git(['worktree', 'add', '-q', '-b', 'other', other]);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai'], { cwd: other });
  for (const name of ['.env', 'build', 'tool']) writeFileSync(join(other, name), 'of other\n');
  f.layer(['add', '-f', 'ai', '.env', 'build', 'tool'], { cwd: other });
  f.write('.env', 'secret\n');
  f.write('build/app.txt', 'built\n');
  f.write('tool/app.txt', 'of main\n');
  assert.doesNotMatch(f.layer(['status']), /does not show/);
}));

test('add names the new files that git add also takes, because of a rule of the project', () => inRepo(f => {
  f.write('.gitignore', '*.md\n!a.md\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'rules']);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'one\n');
  f.write('b.txt', 'one\n');
  assert.match(f.layer(['add', 'ai', 'a.md', 'b.txt']), /git add \. also takes these to the project.*: a\.md$/m);
  f.write('c.txt', 'one\n');
  assert.doesNotMatch(f.layer(['add', 'ai', 'c.txt']), /also takes/);
  f.layer(['commit', 'ai', '-m', 'one']);
  const warned = /git add \. also takes these to the project.*: a\.md$/m;
  assert.match(f.layer(['status']), warned);
  f.layer(['off', 'ai']);
  assert.match(f.layer(['on', 'ai']), warned);
  f.write('.gitignore', '*.md\n!other.md\n!sub/a.txt\n');
  assert.doesNotMatch(f.layer(['status']), /also takes/);
}));

test('add does not say that it staged a file when a commit that is open would take it out', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'two\n');
  f.write('new.md', 'new\n');
  const answer = join(dirname(f.root), 'answer');
  // Another terminal, while the commit waits.
  hook(f, `env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_CONFIG_PARAMETERS git -C "${f.root}" layer add ai new.md >"${answer}" 2>&1 && echo staged >>"${answer}"\nexit 0`);
  f.layer(['commit', 'ai', '-am', 'two']);
  hook(f, 'exit 0');
  assert.match(readFileSync(answer, 'utf8'), /Another Git command is working in layer ai[^]*Nothing was changed/);
  assert.deepEqual([state(f, 'ai').staged, f.git(['status', '--porcelain'])], [[], '?? new.md\n']);
  f.layer(['add', 'ai', 'new.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['new.md']);
  assert.ok(!existsSync(join(f.root, '.git/worktrees/ai/index.lock')));
}));

test('undoing a staged deletion does not give to the layer the new file that is in its place', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n' });
  rmSync(join(f.root, 'a.md'));
  f.layer(['add', 'ai', 'a.md']);
  f.write('a.md', 'new\n');
  f.layer(['restore', 'ai', '--staged', 'a.md']);
  assert.equal(f.git(['status', '--porcelain']), '?? a.md\n');
  assert.notEqual(f.git(['switch', 'theirs'], { ok: false }).status, 0);
  assert.deepEqual([f.read('a.md'), state(f, 'ai').hidden, state(f, 'ai').staged], ['new\n', [{ path: 'a.md', by: 'untracked file' }], []]);
}));

const lfs = spawnSync(gitExe, ['lfs', 'version']).status === 0;
test('Git LFS in a layer leaves nothing in the project and installs its hooks where Git looks for them', { skip: !lfs }, () => inRepo(f => {
  for (const [key, value] of Object.entries({ clean: 'git-lfs clean -- %f', smudge: 'git-lfs smudge -- %f', process: 'git-lfs filter-process', required: 'true' })) f.git(['config', `filter.lfs.${key}`, value]);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.write('.gitattributes', '*.bin filter=lfs -text\n');
  f.write('m.bin', 'content\n');
  f.layer(['add', 'ai', '.gitattributes', 'm.bin']);
  assert.ok(existsSync(join(dirname(f.root), 'home/hooks/pre-push')));
  f.layer(['commit', 'ai', '-m', 'one']);
  assert.match(f.git(['show', 'layer/ai:m.bin']), /^version https:\/\/git-lfs/);
  f.write('m.bin', 'edited\n');
  f.layer(['status']);
  f.layer(['restore', 'ai', 'm.bin']);
  f.layer(['off', 'ai']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('m.bin'), readdirSync(f.root).sort(), f.git(['status', '--porcelain'])], ['content\n', ['.git', '.gitattributes', 'app', 'm.bin'], '']);
}));

/** The project had a file that is in the layer now, with a staged change, and an older branch edits it. */
function moved(f: Fixture): void {
  f.write('a.md', 'rule\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'in the project']);
  branch(f, 'older', { 'a.md': 'rule\nof the project\n' });
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-m', 'to a layer']);
  seed(f, 'ai', { 'a.md': 'rule\n' });
  f.write('a.md', 'rule\nstaged\n');
  f.layer(['add', 'ai', 'a.md']);
}
const given: [string, (f: Fixture) => void][] = [
  ['a merge solved by deleting it', f => { f.git(['merge', 'older'], { ok: false }); f.git(['rm', '-q', 'a.md']); f.git(['commit', '-m', 'merged']); }],
  ['a merge that was given up', f => { f.git(['merge', 'older'], { ok: false }); f.git(['merge', '--abort']); }],
  ['a cherry-pick that was given up', f => { f.git(['cherry-pick', 'older'], { ok: false }); f.git(['cherry-pick', '--abort']); }],
  ['a merge undone by reset', f => { f.git(['merge', 'older'], { ok: false }); f.git(['reset', '-q', '--hard']); }],
];
for (const [what, run] of given) test(`add does not delete the file that Git took away with ${what}`, () => inRepo(f => {
  moved(f);
  run(f);
  assert.ok(!existsSync(join(f.root, 'a.md')));
  f.write('notes.md', 'note\n');
  f.layer(['add', 'ai', '.']);
  assert.deepEqual(state(f, 'ai').staged, [{ status: 'M', path: 'a.md' }, { status: 'A', path: 'notes.md' }]);
  f.layer(['commit', 'ai', '-am', 'note']);
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.git(['show', 'layer/ai:a.md'])], ['rule\nstaged\n', 'rule\nstaged\n']);
}));

test('what a merge left of the project on disk does not replace what is staged in the layer', () => inRepo(f => {
  moved(f);
  f.git(['merge', 'older'], { ok: false });
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-m', 'merged']);
  assert.equal(f.read('a.md'), 'rule\nof the project\n');
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'a.md', by: 'untracked file' }]);
  f.layer(['commit', 'ai', '-am', 'mine']);
  assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['status', '--porcelain'])], ['rule\nstaged\n', '?? a.md\n']);
}));

const wrote: [string, (f: Fixture) => void][] = [
  ['a cherry-pick', f => { f.git(['cherry-pick', 'older'], { ok: false }); f.git(['rm', '-q', '--cached', 'a.md']); f.git(['commit', '--allow-empty', '-m', 'picked']); }],
  ['a squash merge', f => { f.git(['merge', '--squash', 'older'], { ok: false }); f.git(['rm', '-q', '--cached', 'a.md']); }],
];
for (const [what, run] of wrote) test(`add and commit say where the staged change is that they replace with what ${what} left on disk`, () => inRepo(f => {
  moved(f);
  for (const args of [['add', 'ai', '.'], ['commit', 'ai', '-am', 'all']]) {
    run(f);
    assert.equal(f.read('a.md'), 'rule\nof the project\n');
    const { status, stderr } = f.layer(args, { ok: false });
    const content = /a\.md: what was staged is not on disk[^]*git cat-file blob ([0-9a-f]+)/.exec(stderr)?.[1];
    assert.ok(status === 0 && content, stderr);
    assert.equal(f.git(['cat-file', 'blob', content]), 'rule\nstaged\n');
    f.write('a.md', 'rule\nstaged\n');
    f.layer(['add', 'ai', 'a.md']);
  }
  // What the user writes over an older staged change is not reported.
  f.write('a.md', 'newer\n');
  assert.doesNotMatch(f.layer(['add', 'ai', '.'], { ok: false }).stderr, /what was staged/);
}));

test('an edit equal to what an old branch has is not taken for something that its merge left', () => inRepo(f => {
  f.write('a.md', 'rule\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'in the project']);
  branch(f, 'older', { 'b.txt': 'b\n' });
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-m', 'to a layer']);
  seed(f, 'ai', { 'a.md': 'rule\nnewer\n' });
  f.write('a.md', 'rule\n');
  f.git(['merge', '-m', 'merged', 'older']);
  f.layer(['commit', 'ai', '-am', 'back to the first one']);
  assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['status', '--porcelain']), rules(f)], ['rule\n', '', ['/a.md']]);
}));

test('a file deleted by the user after a merge, a reset or a stash leaves the layer, and its rule stays until then', () => inRepo(f => {
  branch(f, 'theirs', { 'b.txt': 'b\n' });
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n', 'c.md': 'one\n' });
  const moves: [string, () => void][] = [
    ['a.md', () => f.git(['merge', '--no-ff', '-m', 'merged', 'theirs'])],
    ['b.md', () => f.git(['reset', '-q', '--hard', 'HEAD~1'])],
    ['c.md', () => { f.write('app/base.txt', 'edited\n'); f.git(['stash']); f.git(['stash', 'pop']); }],
  ];
  for (const [file, run] of moves) {
    run();
    rmSync(join(f.root, file));
    f.layer(['status']);
    assert.ok(rules(f).includes(`/${file}`), file);
    assert.match(f.layer(['add', 'ai', '.']), new RegExp(`Deleted from the layer[^]*: ${file.replace('.', '\\.')}$`, 'm'));
    f.layer(['commit', 'ai', '-m', `without ${file}`]);
  }
  assert.deepEqual(f.files('layer/ai'), []);
}));

test('a file with a staged change that may have been taken by Git is deleted only by its name', () => inRepo(f => {
  moved(f);
  f.git(['merge', 'older'], { ok: false });
  f.git(['merge', '--abort']);
  const stays = f.layer(['add', 'ai', '.']);
  assert.match(stays, /^ai: 0 updated, 0 new files staged\n  Still in the layer, but not on disk: a\.md\n.*git layer on ai\..*git layer add ai a\.md$/m);
  const { status, stdout, stderr } = f.layer(['add', 'ai', 'a.md'], { ok: false });
  const content = /a\.md: what was staged is not on disk[^]*git cat-file blob ([0-9a-f]+)/.exec(stderr)?.[1];
  assert.ok(status === 0 && content, stderr);
  assert.match(stdout, /Deleted from the layer[^]*: a\.md/);
  assert.equal(f.git(['cat-file', 'blob', content]), 'rule\nstaged\n');
  assert.deepEqual(state(f, 'ai').staged, [{ status: 'D', path: 'a.md' }]);
}));

test('add and commit say what they delete, and where its staged change is', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  for (const [file, args] of [['a.md', ['add', 'ai', '.']], ['b.md', ['commit', 'ai', '-am', 'deleted']]] as const) {
    f.write(file, 'staged\n');
    f.layer(['add', 'ai', file]);
    rmSync(join(f.root, file));
    const { status, stdout, stderr } = f.layer([...args], { ok: false });
    const content = new RegExp(`${file.replace('.', '\\.')}: what was staged is not on disk[^]*git cat-file blob ([0-9a-f]+)`).exec(stderr)?.[1];
    assert.ok(status === 0 && content, stderr);
    assert.equal(f.git(['cat-file', 'blob', content]), 'staged\n');
    if (file === 'a.md') {
      assert.match(stdout, /^ai: 0 updated, 0 new files staged\n  Deleted from the layer[^]*: a\.md\n.*git layer restore ai --staged --worktree a\.md$/m);
      f.layer(['restore', 'ai', '--staged', '--worktree', 'a.md']);
      assert.equal(f.read('a.md'), 'one\n');
    } else {
      assert.match(stderr, /^Deleted from the layer[^]*: b\.md$/m);
    }
  }
}));

/** Runs the command that a commit gives to bring back what it deleted. */
function bringBack(f: Fixture, args: string[], files: string): void {
  const { status, stderr } = f.layer(['commit', 'ai', ...args], { ok: false });
  const [, deleted, command] = /^Deleted from the layer, because they are not on disk: (.*)\n  To bring them back: git layer (.*)$/m.exec(stderr) ?? [];
  assert.deepEqual([status, deleted], [0, files], stderr);
  f.layer(command!.split(' '));
}

test('commit -a says what it deletes after a merge that was given up, and how to bring it back', () => inRepo(f => {
  f.write('a.md', 'rule\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'in the project']);
  branch(f, 'older', { 'a.md': 'rule\nof the project\n' });
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-m', 'to a layer']);
  seed(f, 'ai', { 'a.md': 'rule\n', 'b.md': 'one\n' });
  f.git(['merge', 'older'], { ok: false });
  f.git(['merge', '--abort']);
  f.write('b.md', 'two\n');
  bringBack(f, ['-am', 'mine'], 'a.md');
  assert.deepEqual([f.read('a.md'), state(f, 'ai').staged], ['rule\n', [{ status: 'A', path: 'a.md' }]]);
}));

test('a commit names only the files that it deletes because they are not on disk', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n', 'b.md': 'b\n', 'c.md': 'c\n', 'd.md': 'd\n' });
  for (const file of ['a.md', 'b.md', 'c.md']) rmSync(join(f.root, file));
  f.layer(['add', 'ai', 'a.md']);
  f.write('new.md', 'new\n');
  f.layer(['add', 'ai', 'new.md']);
  rmSync(join(f.root, 'new.md'));
  assert.doesNotMatch(f.layer(['commit', 'ai', '-m', 'staged'], { ok: false }).stderr, /Deleted from the layer/);
  assert.doesNotMatch(f.layer(['commit', 'ai', '--dry-run', '-a'], { ok: false }).stderr, /Deleted from the layer/);
  bringBack(f, ['-m', 'by its name', 'b.md'], 'b.md');
  assert.deepEqual([f.read('b.md'), f.files('layer/ai')], ['b\n', ['c.md', 'd.md', 'new.md']]);
  // The commit that is replaced is not the one before the new one.
  bringBack(f, ['-a', '--amend', '-m', 'all'], 'c.md, new.md');
  assert.deepEqual([f.read('c.md'), f.read('new.md'), f.files('layer/ai')], ['c\n', 'new\n', ['b.md', 'd.md']]);
}));

test('add says that a file of the user replaces the one of the layer, and that another one is new', () => inRepo(f => {
  moved(f);
  f.layer(['commit', 'ai', '-m', 'mine']);
  f.git(['merge', 'older'], { ok: false });
  f.git(['rm', '-q', '--cached', 'a.md']);
  f.git(['commit', '-m', 'merged']);
  f.write('new.md', 'new\n');
  assert.match(f.layer(['add', 'ai', '.']), /^ai: 1 updated, 1 new files staged\n  New in the layer: new\.md\n  Replaced in the layer[^]*: a\.md$/m);
  assert.deepEqual(state(f, 'ai').staged, [{ status: 'M', path: 'a.md' }, { status: 'A', path: 'new.md' }]);
}));

test('what was staged in a worktree stays when it is created again with the same name, and when it had a conflict', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  const other = join(dirname(f.root), 'other');
  const write = (path: string, text: string): void => writeFileSync(join(other, path), text);
  f.git(['worktree', 'add', '-q', '--detach', other]);
  f.layer(['on', 'ai'], { cwd: other });
  write('a.md', 'staged\n');
  f.layer(['add', 'ai', 'a.md'], { cwd: other });
  f.git(['worktree', 'remove', other]);
  f.git(['worktree', 'add', '-q', '--detach', other]);
  const kept = /was deleted with changes staged in layer ai\..*git show "(.+?)"/;
  const first = kept.exec(f.layer(['on', 'ai'], { cwd: other, ok: false }).stderr)?.[1];
  assert.ok(first);
  assert.equal(f.git(['show', `${first}:a.md`]), 'staged\n');
  assert.equal(readFileSync(join(other, 'a.md'), 'utf8'), 'one\n');
  write('a.md', 'mine\n');
  f.write('a.md', 'theirs\n');
  f.layer(['commit', 'ai', '-am', 'theirs']);
  f.layer(['on', 'ai'], { cwd: other, ok: false });
  write('b.md', 'staged too\n');
  write('new.md', 'new\n');
  f.layer(['add', 'ai', 'b.md', 'new.md'], { cwd: other });
  f.git(['worktree', 'remove', '--force', other]);
  const { stderr } = f.layer(['status'], { ok: false });
  const [second, edits] = [kept.exec(stderr)?.[1], /in conflict: a\.md\..*git stash show -p "(.+?)"/.exec(stderr)?.[1]];
  assert.ok(second && edits, stderr);
  assert.deepEqual(['a.md', 'b.md', 'new.md'].map(path => f.git(['show', `${second}:${path}`])), ['theirs\n', 'staged too\n', 'new\n']);
  assert.equal(f.git(['show', `${edits}:a.md`]), 'mine\n');
  assert.doesNotMatch(f.layer(['status'], { ok: false }).stderr, /was deleted/);
}));

test('visiting the commit of a layer with --detach does not turn it off', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'staged\n');
  f.write('new.md', 'new\n');
  f.layer(['add', 'ai', '.']);
  assert.notEqual(f.git(['switch', 'layer/ai'], { ok: false }).status, 0);
  for (const command of [['switch', '--detach'], ['checkout', '--detach']]) {
    f.git([...command, 'layer/ai']);
    assert.equal(f.read('a.md'), 'one\n');
    f.git(['switch', 'main']);
    if (before(hooks)) f.layer(['on', 'ai']);
    assert.deepEqual([f.read('a.md'), f.read('new.md'), paths(state(f, 'ai').staged)], ['staged\n', 'new\n', ['a.md', 'new.md']], command.join(' '));
  }
}));

test('what is staged in a layer stays in a commit when its branch is selected anyway', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', 'a.md']);
  const said = f.git(['switch', '--ignore-other-worktrees', 'layer/ai'], { ok: false }).stderr + f.layer(['status'], { ok: false }).stderr;
  const kept = /layer\/ai was selected with changes staged in layer ai\. .*git show "(.+?)"/.exec(said)?.[1];
  assert.ok(kept, said);
  assert.equal(f.git(['show', `${kept}:a.md`]), 'staged\n');
  assert.equal(state(f, 'ai').active, false);
}));

test('add and off at the same moment do not delete the new file', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('new.md', 'new\n');
  const off = meanwhile(f, 'status --porcelain', 'layer add ai new.md', ['off', 'ai'], true);
  assert.deepEqual([off.status, /Another command is changing layer ai\. Nothing was changed/.test(off.stderr)], [1, true], off.stderr);
  const { active, interrupted, staged } = state(f, 'ai');
  assert.deepEqual([active, interrupted, staged, f.read('new.md')], [true, false, [{ status: 'A', path: 'new.md' }], 'new\n']);
  f.layer(['restore', 'ai', '--staged', 'new.md']);
  const add = meanwhile(f, 'add -A -f', 'layer off ai', ['add', 'ai', 'new.md']);
  assert.deepEqual([add.status, /Another command is changing layer ai\. Nothing was changed/.test(add.stderr)], [1, true], add.stderr);
  assert.deepEqual([state(f, 'ai').active, f.read('new.md'), f.git(['status', '--porcelain'])], [false, 'new\n', '?? new.md\n']);
  f.layer(['on', 'ai']);
  assert.match(f.layer(['add', 'ai', '.']), /1 new files staged\n  New in the layer: new\.md$/m);
}));

test('a new file does not take a hidden file out of the layer to have its place', () => inRepo(f => {
  branch(f, 'theirs', { 'notes/plan.md': 'project\n', conf: 'project\n' });
  seed(f, 'ai', { notes: 'one\n', 'conf/a.md': 'one\n', 'b.md': 'one\n' });
  f.write('notes', 'staged\n');
  f.layer(['add', 'ai', 'notes']);
  // An old Git refuses to take ignored files out of a folder that gives way to a file.
  if (f.git(['switch', 'theirs'], { ok: false }).status) return assert.deepEqual([f.read('notes'), f.read('conf/a.md')], ['staged\n', 'one\n']);
  f.write('notes/new.md', 'new\n');
  f.write('b.md', 'two\n');
  assert.match(f.layer(['add', 'ai', '.']), /1 updated, 0 new files staged\n  Not added, because a hidden file of the layer has the same place.*: notes\/new\.md/);
  assert.match(f.layer(['add', 'ai', 'notes/new.md'], { ok: false }).stderr, /is in the place of a hidden file of the layer/);
  f.git(['rm', '-q', 'conf']);
  f.git(['commit', '-m', 'free']);
  f.write('conf', 'mine\n');
  f.layer(['add', 'ai', '.']);
  const status = f.layer(['status']);
  assert.match(status, /Files of yours are in the place of the layer's: conf\/a\.md/);
  assert.doesNotMatch(status, /To put yours in the layer/);
  f.layer(['commit', 'ai', '-m', 'mine']);
  assert.deepEqual([f.files('layer/ai'), f.git(['show', 'layer/ai:notes'])], [['b.md', 'conf/a.md', 'notes'], 'staged\n']);
}));

test('what was staged in a worktree that was deleted stays in a commit', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const other = join(dirname(f.root), 'other');
  for (const staged of [true, false]) {
    f.git(['worktree', 'add', '-q', '--detach', other]);
    f.layer(['on', 'ai'], { cwd: other });
    if (staged) {
      writeFileSync(join(other, 'a.md'), 'staged\n');
      f.layer(['add', 'ai', 'a.md'], { cwd: other });
    }
    f.git(['worktree', 'remove', other]);
    const kept = /was deleted with changes staged in layer ai\..*git show "(.+?)"/.exec(f.layer(['status'], { ok: false }).stderr)?.[1];
    assert.equal(kept, staged ? 'refs/gitlayer/ai/worktrees/other/staged' : undefined);
    assert.equal(f.git(['show', 'refs/gitlayer/ai/worktrees/other/staged:a.md']), 'staged\n');
    assert.equal(f.git(['worktree', 'list']).trim().split('\n').length, 2);
  }
}));

test('a file in conflict that a branch replaced can be brought back', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  pull(f, { 'a.md': 'theirs\n' });
  f.layer(['on', 'ai'], { ok: false });
  const { stderr } = f.git(['switch', 'theirs'], { ok: false });
  if (!before(hooks)) assert.match(stderr, /Layer ai: theirs has its own version of a\.md, which was in conflict/);
  f.git(['switch', 'main']);
  const status = f.layer(['status']);
  assert.match(status, /no longer on disk[^]*: a\.md\n.*git layer restore ai --merge a\.md\n.*git stash show -p "refs\/gitlayer\/ai\/edits"/);
  assert.doesNotMatch(status, /To finish/);
  f.layer(['restore', 'ai', '--merge', 'a.md']);
  assert.match(f.read('a.md'), /<<<<<<< .*\ntheirs\n=======\nmine\n>>>>>>> /);
  assert.match(f.layer(['status']), /To finish/);
}));

for (const deleted of [false, true]) test(`a file in conflict that is not on disk is solved only by its name${deleted ? ', when the update deleted it' : ''}`, () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  f.write('a.md', 'mine\n');
  pull(f, { 'a.md': deleted ? null : 'theirs\n' });
  f.layer(['on', 'ai'], { ok: false });
  f.git(['switch', 'theirs']);
  f.git(['switch', 'main']);
  f.write('b.md', 'two\n');
  assert.match(f.layer(['commit', 'ai', '-am', 'all'], { ok: false }).stderr, /'a\.md' is in conflict in the layer and is not on disk/);
  assert.match(f.layer(['add', 'ai', '.']), /1 updated, 0 new files staged\n  Still in conflict, and not on disk: a\.md\. .*git layer status$/m);
  assert.deepEqual(state(f, 'ai').conflicts, [{ path: 'a.md', deleted }]);
  const status = f.layer(['status']);
  assert.match(status, /git stash show -p "refs\/gitlayer\/ai\/edits"/);
  assert.doesNotMatch(status, /To finish|no longer in the project/);
  const command = (deleted ? /git layer (restore ai --theirs a\.md)$/m : /git layer (restore ai --merge a\.md)$/m).exec(status)?.[1];
  assert.ok(command, status);
  f.layer(command.split(' '));
  assert.match(f.read('a.md'), deleted ? /^mine\n$/ : /theirs\n=======\nmine\n/);
  rmSync(join(f.root, 'a.md'));
  const solved = f.layer(['add', 'ai', 'a.md']);
  assert.match(solved, /A copy of your edits from before the conflict: git stash show -p "refs\/gitlayer\/ai\/edits"/);
  assert.equal(/Deleted from the layer/.test(solved), !deleted);
  assert.deepEqual(state(f, 'ai').conflicts, []);
}));

test('create, on and off take one layer', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  for (const command of ['create', 'on', 'off']) assert.match(f.layer([command, 'ai', 'tests'], { ok: false }).stderr, /takes the name of one layer/);
  assert.equal(state(f, 'ai').active, true);
}));

test('the command suggested for an ignored file takes only that file', () => inRepo(f => {
  f.write('.gitignore', '.env\n*.local.md\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'ignore']);
  seed(f, 'ai', { 'docs/a.md': 'a\n' });
  f.write('.env', 'SECRET=1\n');
  f.write('docs/b.local.md', 'notes\n');
  const command = /git layer (add -f ai .+)/.exec(f.layer(['add', 'ai', 'b.local.md'], { cwd: join(f.root, 'docs'), ok: false }).stderr)?.[1];
  assert.equal(command, 'add -f ai b.local.md');
  assert.match(f.layer(['add', '-f', 'ai'], { ok: false }).stderr, /Name what to include/);
  f.layer(command.split(' '), { cwd: join(f.root, 'docs') });
  assert.deepEqual(paths(state(f, 'ai').staged), ['docs/b.local.md']);
}));

test('git stash pop after a conflict does not bring the edits from before it back', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\nb\nc\n' });
  f.write('a.md', 'a\nmine\nc\n');
  pull(f, { 'a.md': 'a\ntheirs\nc\n' });
  f.layer(['on', 'ai'], { ok: false });
  f.write('a.md', 'a\nboth\nc\n');
  f.layer(['commit', 'ai', '-am', 'solved']);
  f.write('a.md', 'a\nboth\nc\nthe work of today\n');
  // With nothing of the project to stash, the second command would take whatever is there.
  f.git(['stash']);
  f.git(['stash', 'pop'], { ok: false });
  assert.equal(f.read('a.md'), 'a\nboth\nc\nthe work of today\n');
  assert.equal(f.git(['show', 'refs/gitlayer/ai/edits:a.md']), 'a\nmine\nc\n');
}));

test('the layer turned on first has the path again after another branch had it, also when it was updated there', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  for (const name of ['ai', 'a']) {
    seed(f, name, { 'a.md': `${name}\n` });
    f.layer(['off', name]);
  }
  f.layer(['on', 'ai']);
  f.layer(['on', 'a']);
  f.git(['switch', 'theirs']);
  f.git(['switch', 'main']);
  if (before(hooks)) f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'ai\n');
  f.git(['switch', 'theirs']);
  pull(f, { 'a.md': 'ai, updated\n' });
  f.layer(['on', 'ai']);
  f.git(['switch', 'main']);
  if (before(hooks)) f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'ai, updated\n');
}));

test('an update that dies right after Git writes the files leaves none of them to the project', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  pull(f, { 'a.md': 'two\n', 'secret/new.md': 'theirs\n' });
  stopAfter(f, 'checkout -q --detach', ['on', 'ai']);
  assert.equal(f.read('secret/new.md'), 'theirs\n');
  assert.equal(f.git(['status', '--porcelain']), '');
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), rules(f)], ['two\n', ['/a.md', '/secret/new.md']]);
  // The same for a new file of the user that comes back from the stash.
  f.write('a.md', 'two\nmine\n');
  f.write('mine.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  pull(f, { 'a.md': 'three\ntwo\n' });
  stopAfter(f, 'stash apply', ['on', 'ai']);
  assert.equal(f.read('mine.md'), 'mine\n');
  assert.equal(f.git(['status', '--porcelain']), '');
}));

test('an update that does not start leaves no rule for the files that did not come', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  pull(f, { 'a.md': 'two\n', 'new.md': 'theirs\n' });
  stopAt(f, 'stash push', ['on', 'ai']);
  assert.deepEqual(rules(f), ['/a.md']);
}));

for (const [args, place, when] of [
  [['add', 'ai', '.'], 'ls-files --others', 'just before'],
  [['add', 'ai', '.'], 'add -A -f', 'while Git reads the files'],
  [['commit', 'ai', '-am', 'mine'], 'var GIT_EDITOR', 'just before'],
] as const) {
  test(`${args[0]} stops when the project goes to another branch ${when}`, () => inRepo(f => {
    branch(f, 'theirs', { 'a.md': 'project\n' });
    seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
    f.write('b.md', 'two\n');
    const { status, stderr } = meanwhile(f, place, '-c hook.gitlayer.enabled=false switch theirs', [...args]);
    assert.equal(f.read('a.md'), 'project\n');
    assert.deepEqual([status, /has just changed to another branch/.test(stderr)], [1, true], stderr);
    assert.equal(f.git(['show', 'layer/ai:a.md']), 'one\n');
    assert.deepEqual([paths(state(f, 'ai').staged), paths(state(f, 'ai').modified)], [[], ['b.md']]);
    f.layer(['commit', 'ai', '-am', 'mine']);
    assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['show', 'layer/ai:b.md'])], ['one\n', 'two\n']);
  }));
}

for (const other of ['switch', 'merge --ff-only']) {
  test(`a commit that took the files of the project during a ${other} says how to put back the ones of the layer`, () => inRepo(f => {
    branch(f, 'theirs', { 'a.md': 'project\n', 'new.md': 'project\n' });
    seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
    f.write('new.md', 'mine, in no commit\n');
    f.layer(['add', 'ai', 'new.md']);
    f.write('b.md', 'two\n');
    const { stderr } = meanwhile(f, 'commit -am', `-c hook.gitlayer.enabled=false ${other} theirs`, ['commit', 'ai', '-am', 'mine']);
    const command = /files of the project: a\.md, new\.md\.\n.*git layer (restore ai .+)\n/.exec(stderr)?.[1];
    assert.ok(command, stderr);
    f.layer(command.split(' '));
    f.layer(['commit', 'ai', '-m', 'correct']);
    const now = ['a.md', 'b.md', 'new.md'].map(file => f.git(['show', `layer/ai:${file}`]));
    assert.deepEqual([now, f.read('a.md')], [['one\n', 'two\n', 'mine, in no commit\n'], 'project\n']);
  }));
}

for (const [command, place] of [['add', 'ls-files --others'], ['add', 'add -A -f'], ['commit', 'var GIT_EDITOR']] as const) {
  test(`${command} stops when a merge brings a file of the layer, seen at ${place}`, () => inRepo(f => {
    branch(f, 'theirs', { 'a.md': 'project\n' });
    seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
    f.write('b.md', 'two\n');
    const { status, stderr } = meanwhile(f, place, 'merge --ff-only theirs', [command, 'ai', ...(command === 'add' ? ['.'] : ['-am', 'mine'])]);
    assert.deepEqual([status, /has just received files that are also the layer's: a\.md\. /.test(stderr)], [1, true], stderr);
    f.layer(['commit', 'ai', '-am', 'mine']);
    assert.deepEqual([f.git(['show', 'layer/ai:a.md']), f.git(['show', 'layer/ai:b.md'])], ['one\n', 'two\n']);
  }));
}

test('add notices a switch in a repository that stores the branches in reftable', { skip: before(46) }, () => inRepo(f => {
  f.git(['refs', 'migrate', '--ref-format=reftable']);
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'two\n');
  const { status } = meanwhile(f, 'add -A -f', '-c hook.gitlayer.enabled=false switch theirs', ['add', 'ai', 'a.md']);
  assert.deepEqual([status, paths(state(f, 'ai').staged)], [1, []]);
}));

test('add does not undo what the hook did after a switch at the same moment', () => inRepo(f => {
  branch(f, 'theirs', { 'a.md': 'project\n' });
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'one\n' });
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', 'a.md']);
  f.git(['switch', 'theirs']);
  f.write('b.md', 'two\n');
  const { status, stderr } = meanwhile(f, 'add -A -f', 'switch main', ['add', 'ai', 'b.md']);
  assert.deepEqual([status, /has just changed to another branch/.test(stderr)], [1, true], stderr);
  f.layer([before(hooks) ? 'on' : 'status', 'ai']);
  assert.deepEqual([f.read('a.md'), f.git(['status', '--porcelain']), rules(f)], ['staged\n', '', ['/a.md', '/b.md']]);
  f.layer(['add', 'ai', 'b.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['a.md', 'b.md']);
}));

test('a file that the project left to the user stays when an update deletes the same one from the layer', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'same\n', 'b.md': 'one\n' });
  f.git(['add', '-f', 'a.md']);
  f.git(['commit', '-m', 'of the project']);
  f.layer(['status']);
  f.git(['rm', '--cached', 'a.md']);
  f.git(['commit', '-m', 'not of the project']);
  pull(f, { 'a.md': null, 'b.md': 'two\n' });
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('b.md'), f.git(['status', '--porcelain'])], ['same\n', 'two\n', '?? a.md\n']);
}));

test('the files of an update that died in Git keep their rules while other commands run', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  pull(f, { 'a.md': 'two\n', 'secret/new.md': 'theirs\n' });
  stopAfter(f, 'checkout -q --detach', ['on', 'ai'], false);
  // Git had written this one, and not yet the index.
  f.write('secret/new.md', 'theirs\n');
  f.layer(['status']);
  f.layer(['create', 'other']);
  f.layer(['on', 'other']);
  assert.equal(f.git(['status', '--porcelain']), '');
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('a.md'), f.read('secret/new.md'), rules(f)], ['two\n', 'theirs\n', ['/a.md', '/secret/new.md']]);
}));

test('the edits from before a conflict are kept for each worktree', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const other = join(dirname(f.root), 'other');
  f.git(['worktree', 'add', '-q', '-b', 'other', other]);
  f.layer(['on', 'ai'], { cwd: other });
  f.write('a.md', 'edit of main\n');
  writeFileSync(join(other, 'a.md'), 'edit of other\n');
  pull(f, { 'a.md': 'theirs\n' });
  const shown = [f.root, other].map(cwd => /(stash show -p) "(refs\/.+?)"/.exec(f.layer(['on', 'ai'], { cwd, ok: false }).stderr));
  const edits = [f.root, other].map((cwd, i) => f.git([...(shown[i]?.[1] ?? '').split(' '), shown[i]?.[2] ?? ''], { cwd }));
  assert.match(edits[0] ?? '', /\+edit of main/);
  assert.match(edits[1] ?? '', /\+edit of other/);
}));

test('add and commit wait for a Git command that is writing in the project, except inside its hooks', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'two\n');
  const lock = join(f.root, '.git/index.lock');
  writeFileSync(lock, '');
  assert.match(f.layer(['commit', 'ai', '-am', 'two'], { ok: false }).stderr, /Another Git command is working in the project[^]*Nothing was committed/);
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'one\n');
  f.env.GIT_INDEX_FILE = lock;
  f.layer(['commit', 'ai', '-am', 'two']);
  delete f.env.GIT_INDEX_FILE;
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'two\n');
}));

test('a path typed with other capitals gets the name that is on disk', { skip: !windows }, () => inRepo(f => {
  seed(f, 'ai', { 'docs/a.md': 'a\n' });
  f.write('docs/CLAUDE.md', 'one\n');
  const typed = (path: string): string => f.layer(['add', 'ai', path], { ok: false }).stderr;
  assert.match(typed('docs/claude.md'), /'docs\/claude\.md' is docs\/CLAUDE\.md on disk/);
  f.layer(['add', 'ai', 'docs/CLAUDE.md']);
  f.layer(['commit', 'ai', '-m', 'two']);
  f.write('docs/CLAUDE.md', 'two\n');
  assert.match(typed('docs/claude.md'), /is docs\/CLAUDE\.md on disk/);
  assert.match(typed('Docs'), /'Docs' is docs on disk/);
  renameSync(join(f.root, 'docs'), join(f.root, 'Docs'));
  assert.match(typed('Docs/CLAUDE.md'), /'Docs\/CLAUDE\.md' is docs\/CLAUDE\.md in the layer/);
  // The layer has this name, and the user changed the capitals on disk.
  renameSync(join(f.root, 'docs/CLAUDE.md'), join(f.root, 'docs/Claude.md'));
  f.layer(['add', 'ai', 'docs/CLAUDE.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['docs/CLAUDE.md']);
}));

test('a context that somebody deleted by hand has a way out', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.write('a.md', 'mine\n');
  rmSync(join(f.root, '.git/worktrees/ai'), { recursive: true });
  assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /Git does not know a layer that is on[^]*\.git\/layers too/);
  rmSync(join(f.root, '.git/layers/ai'), { recursive: true });
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'mine\n');
  f.layer(['add', 'ai', 'a.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['a.md']);
}));

test('a command says that the Git of an interrupted one is still working', { skip: process.platform === 'darwin' }, async () => {
  const f = fixture();
  seed(f, 'ai', { 'a.md': 'one\n' });
  const admin = '.git/worktrees/ai';
  f.write(`${admin}/layer-busy`, '2147483647\n');
  f.write(`${admin}/index.lock`, '');
  await opened(f, `${admin}/index.lock`, () => {
    assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /Git is still writing the files of layer ai/);
  });
  f.layer(['on', 'ai']);
  assert.equal(state(f, 'ai').interrupted, false);
  f.cleanup();
});

test('create refuses a name that on cannot use', () => inRepo(f => {
  for (const name of ['@', 'a/@']) assert.match(f.layer(['create', name], { ok: false }).stderr, /cannot be named/);
  assert.equal(f.git(['branch', '--list', 'layer/*']), '');
  f.layer(['create', 'a@']);
  f.layer(['on', 'a@']);
}));

test('off names the lock file that a Git that died left behind', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const lock = '.git/worktrees/ai/index.lock';
  f.write(lock, '');
  const answer = f.layer(['off', 'ai'], { ok: false }).stderr;
  assert.ok(answer.includes(lock) && answer.includes('you can delete it'), answer);
  assert.equal(f.read('a.md'), 'one\n');
  unlinkSync(join(f.root, lock));
  f.layer(['off', 'ai']);
}));

test('a conflict that Git cannot mark says that the version of the user is not on disk', () => inRepo(f => {
  const [theirs, source] = [/to use yours: git layer (.+)$/m, /To get your version later, .*: git layer (.+)$/m];
  /** The command as the user would type it, without the quotes. */
  const run = (found: RegExp, text: string): string => f.layer((found.exec(text)?.[1] ?? '').replaceAll('"', '').split(' '));
  seed(f, 'ai', { 'logo.png': '\0one\n', 'old.png': '\0one\n', 'a.md': 'one\n' });
  f.write('logo.png', '\0mine\n');
  unlinkSync(join(f.root, 'old.png'));
  pull(f, { 'logo.png': '\0theirs\n', 'old.png': '\0theirs\n' });
  const updated = f.layer(['on', 'ai'], { ok: false }).stderr;
  assert.equal(f.read('logo.png'), '\0theirs\n');
  assert.match(updated, /Git could not mark both versions in logo\.png: on disk there is only the update's\n/);
  // Who deleted the file has no version of it to bring back.
  assert.doesNotMatch(updated, /--theirs .*old\.png/);
  const status = f.layer(['status']);
  assert.match(status, theirs);
  run(theirs, status);
  assert.equal(f.read('logo.png'), '\0mine\n');
  assert.doesNotMatch(f.layer(['status']), theirs);
  // The steps followed without reading: the other command still has it.
  f.layer(['restore', 'ai', '--ours', 'logo.png']);
  f.layer(['add', 'ai', 'logo.png', 'old.png']);
  run(source, updated);
  assert.equal(f.read('logo.png'), '\0mine\n');
}));

test('a conflict in text and in an image explains each one', () => inRepo(f => {
  seed(f, 'ai', { 'logo.png': '\0one\n', 'a.md': 'one\n' });
  f.write('logo.png', '\0mine\n');
  f.write('a.md', 'mine\n');
  pull(f, { 'logo.png': '\0theirs\n', 'a.md': 'theirs\n' });
  const { stderr } = f.layer(['on', 'ai'], { ok: false });
  assert.match(stderr, /1\. open each file in conflict.*\n +Git could not mark both versions in logo\.png: on disk/);
  assert.match(f.read('a.md'), /<<<<<<<[^]*theirs[^]*mine/);
}));
