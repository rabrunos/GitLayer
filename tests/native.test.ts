import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inRepo, paths, seed, snapshot, state, unchangedMain, type Fixture, type GitLayerStatus, type LayerStatus } from './helpers.ts';

const sibling = (f: Fixture, name: string): string => join(dirname(f.root), name);
const statusAt = (f: Fixture, cwd: string): string => f.layer(['status'], { cwd });

test('an inactive layer leaves no state: no worktree, exclude rule or configuration', () => inRepo(f => {
  const exclude = join(f.root, '.git/info/exclude');
  const config = readFileSync(join(f.root, '.git/config'), 'utf8');
  const rules = readFileSync(exclude, 'utf8');
  seed(f, 'ai/claude', { 'CafÃ© notes/naÃ¯ve [1]!.md': 'accents\n', '#x.md': 'x\n' });
  assert.equal(f.git(['status', '--porcelain']), '');
  f.layer(['off', 'ai/claude']);
  assert.equal(existsSync(join(f.root, 'CafÃ© notes')), false, 'emptied folders go away, as in git switch');
  assert.equal(f.git(['worktree', 'list']).trim().split('\n').length, 1);
  assert.equal(readFileSync(exclude, 'utf8'), rules);
  assert.equal(readFileSync(join(f.root, '.git/config'), 'utf8'), config);
  f.layer(['on', 'ai/claude']);
  assert.equal(f.read('CafÃ© notes/naÃ¯ve [1]!.md'), 'accents\n');
  assert.equal(f.git(['fsck', '--strict']).trim(), '');
}));

test('commit is Git\'s own: hooks can refuse, and native options work', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n' });
  const before = snapshot(f);
  const hook = '../home/hooks/pre-commit';
  f.write(hook, '#!/bin/sh\ngit rev-parse --abbrev-ref HEAD >&2\nexit 1\n');
  chmodSync(join(f.root, hook), 0o755);
  f.write('a.md', '2\n');
  f.layer(['add', 'ai', '.']);
  const refused = f.layer(['commit', 'ai', '-m', 'refused'], { ok: false });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /^layer\/ai$/m, 'the hook sees the layer\'s branch');
  assert.deepEqual(paths(state(f, 'ai').staged), ['a.md']);
  f.layer(['commit', 'ai', '--no-verify', '-m', 'accepted']);
  f.layer(['commit', 'ai', '--no-verify', '--amend', '-m', 'amended']);
  assert.deepEqual(f.git(['log', '--format=%s', 'layer/ai']).trim().split('\n'), ['amended', 'Initial ai files', 'Initialize Layer ai']);
  assert.notEqual(f.layer(['commit', 'ai', '--no-verify', '-m', 'empty'], { ok: false }).status, 0);
  unchangedMain(f, before);
}));

test('git gc --prune=now does not delete what is staged in the layer', () => inRepo(f => {
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', '.']);
  f.git(['gc', '-q', '--prune=now']);
  f.git(['worktree', 'prune']);
  f.layer(['commit', 'ai', '-m', 'after gc']);
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'staged\n');
}));

test('more than a hundred files go into one packfile and keep their contents', () => inRepo(f => {
  const files = Object.fromEntries(Array.from({ length: 120 }, (_, n) => [`d${n % 7}/f${n}.md`, `content ${n}\n`]));
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.layer(['add', 'ai', '.']);
  assert.match(f.git(['count-objects', '-v']), /in-pack: 120/);
  f.layer(['commit', 'ai', '-m', 'many']);
  f.layer(['off', 'ai']);
  f.layer(['on', 'ai']);
  for (const [path, text] of Object.entries(files)) assert.equal(f.read(path), text);
}));

test('sharing uses regular push and fetch, and updating does not undo a peer\'s work', () => inRepo(f => {
  appendFileSync(join(dirname(f.root), 'home/gitconfig'), '[user]\n\tname = Lab\n\temail = lab@example.invalid\n[core]\n\tautocrlf = false\n');
  const server = sibling(f, 'server.git');
  const other = sibling(f, 'peer');
  f.git(['init', '--bare', '-b', 'main', server]);
  f.git(['remote', 'add', 'origin', server]);
  seed(f, 'ai', { 'a.md': 'v1\n', 'b.md': 'v1\n' });
  f.git(['push', 'origin', 'main', 'layer/ai']);
  f.git(['clone', server, other]);
  assert.match(f.layer(['list'], { cwd: other }), /ai: available on origin/);
  f.layer(['on', 'ai'], { cwd: other });
  assert.equal(readFileSync(join(other, 'a.md'), 'utf8'), 'v1\n');
  writeFileSync(join(other, 'a.md'), 'v2 from peer\n');
  writeFileSync(join(other, 'new.md'), 'new\n');
  f.layer(['add', 'ai', '.'], { cwd: other });
  f.layer(['commit', 'ai', '-m', 'from peer'], { cwd: other });
  f.git(['push', 'origin', 'layer/ai'], { cwd: other });

  f.git(['fetch', 'origin', 'layer/ai:layer/ai']);
  f.write('b.md', 'my edit\n');
  assert.equal(state(f, 'ai').outdated, true);
  assert.match(f.layer(['add', 'ai', '.'], { ok: false }).stderr, /git layer on ai/);
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'v2 from peer\n');
  assert.equal(f.read('new.md'), 'new\n');
  assert.equal(f.read('b.md'), 'my edit\n', 'the local edit is kept');
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '-m', 'mine']);
  assert.equal(f.git(['show', 'layer/ai:a.md']), 'v2 from peer\n');
  assert.deepEqual(f.git(['diff', '--name-only', 'layer/ai^', 'layer/ai']).trim().split('\n'), ['b.md']);
  f.git(['push', 'origin', 'layer/ai']);
}));

test('an update that brings a file main already has respects the priority of main', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'v1\n' });
  const blob = f.git(['hash-object', '-w', '--stdin'], { input: 'from layer\n' }).trim();
  const tree = f.git(['mktree'], { input: `${f.git(['ls-tree', 'layer/ai'])}100644 blob ${blob}\tREADME.md\n` }).trim();
  const next = f.git(['commit-tree', tree, '-p', 'layer/ai', '-m', 'outside']).trim();
  f.write('README.md', 'from main\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'Readme']);
  f.git(['update-ref', 'refs/heads/layer/ai', next]);
  f.layer(['on', 'ai']);
  assert.equal(f.read('README.md'), 'from main\n');
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'README.md', by: 'main' }]);
  assert.equal(state(f, 'ai').outdated, false);
}));

test('an interrupted on or off can be run again until it finishes', () => inRepo(f => {
  const files = { 'a.md': '1\n', 'b.md': '2\n', 'folder/c.md': '3\n' };
  seed(f, 'ai', files);
  const admin = join(f.root, '.git/worktrees/ai');
  // What a killed process leaves: the marker with its PID and Git's lock. PID 2^31-1 does not exist.
  const interrupt = (task: 'on' | 'off'): void => {
    writeFileSync(join(admin, 'layer-busy'), '2147483647\n');
    if (task === 'on') writeFileSync(join(admin, 'layer-writing'), '');
    writeFileSync(join(admin, 'index.lock'), '');
  };
  // off killed halfway: some files are already gone.
  interrupt('off');
  unlinkSync(join(f.root, 'a.md'));
  assert.match(f.layer(['status']), /interrupted/);
  assert.match(f.layer(['add', 'ai', '.'], { ok: false }).stderr, /interrupted/);
  f.layer(['on', 'ai']);
  for (const [path, text] of Object.entries(files)) assert.equal(f.read(path), text);
  assert.deepEqual(state(f, 'ai').hidden, []);
  interrupt('off');
  unlinkSync(join(f.root, 'b.md'));
  f.layer(['off', 'ai']);
  for (const path of Object.keys(files)) assert.equal(existsSync(join(f.root, path)), false);
  // on killed halfway: context created, no index and one file already written.
  f.layer(['on', 'ai']);
  interrupt('on');
  unlinkSync(join(admin, 'index'));
  unlinkSync(join(f.root, 'b.md'));
  // Git stopped in the middle of this one.
  f.write('folder/c.md', '');
  f.layer(['on', 'ai']);
  for (const [path, text] of Object.entries(files)) assert.equal(f.read(path), text);
  assert.deepEqual(state(f, 'ai').modified, []);
  // Another live process working on the same layer is not interrupted.
  writeFileSync(join(admin, 'layer-busy'), `${process.pid}\n`);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /in progress/);
  // Content edited during the interruption is not discarded.
  interrupt('off');
  f.write('a.md', 'edited\n');
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /a\.md.*git layer on ai/);
  assert.match(readFileSync(join(admin, 'layer-busy'), 'utf8'), /^0+\n/, 'the refused command does not leave its number, which Windows may give to another program');
  assert.match(f.layer(['restore', 'ai', '.'], { ok: false }).stderr, /interrupted/);
  writeFileSync(join(admin, 'index.lock'), '');
  f.layer(['on', 'ai']);
  assert.equal(f.read('a.md'), 'edited\n');
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'a.md', by: 'untracked file' }]);
  f.layer(['add', 'ai', 'a.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['a.md']);
  assert.deepEqual(state(f, 'ai').hidden, []);
}));

test('status --read-only shows the reconciled state without writing anything', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n', 'b.md': '1\n' });
  f.git(['switch', '-c', 'other']);
  f.write('b.md', 'from branch\n');
  f.git(['add', '-f', 'b.md']);
  f.git(['commit', '-m', 'b on the branch']);
  f.write('a.md', '2\n');
  const admin = join(f.root, '.git/worktrees/ai');
  const stored = (): string[] => ['index', 'HEAD', 'layer-head'].map(name => readFileSync(join(admin, name)).toString('hex')).concat(['info/exclude', 'config'].map(name => readFileSync(join(f.root, '.git', name), 'utf8')));
  const query = (): LayerStatus => (JSON.parse(f.layer(['status', '--json', '--read-only'])) as GitLayerStatus).layers.find(layer => layer.name === 'ai')!;
  const before = stored();
  const seen = query();
  assert.deepEqual([seen.files, paths(seen.modified), seen.hidden], [['a.md'], ['a.md'], [{ path: 'b.md', by: 'other' }]]);
  assert.deepEqual(stored(), before);
  // Selected as a branch, the layer shows as inactive, but its context is only dropped by the next ordinary command.
  f.write('a.md', '1\n');
  f.git(['-c', 'hook.gitlayer.enabled=false', 'switch', 'layer/ai']);
  const selected = stored();
  assert.deepEqual([query().active, query().selected], [false, true]);
  assert.deepEqual(stored(), selected);
  f.layer(['status']);
  assert.equal(existsSync(admin), false);
}));

test('the user\'s own rules in info/exclude survive activating and deactivating', () => inRepo(f => {
  const file = join(f.root, '.git/info/exclude');
  writeFileSync(file, '*.log\n/private');
  seed(f, 'ai', { 'a.md': '1\n' });
  assert.match(readFileSync(file, 'utf8'), /^\*\.log\n\/private\n# >>> gitlayer\n\/a\.md\n!\/a\.md\/\n# <<< gitlayer\n$/);
  f.layer(['off', 'ai']);
  assert.equal(readFileSync(file, 'utf8'), '*.log\n/private\n');
  assert.equal(existsSync(`${file}.layer`), false);
  // A rule written by an old editor, which is not UTF-8.
  const latin = Buffer.from('/a\xe7\xe3o\r\n', 'latin1');
  writeFileSync(file, latin);
  f.layer(['on', 'ai']);
  f.layer(['off', 'ai']);
  assert.deepEqual(readFileSync(file), latin);
}));

test('a layer works where Git is set to write relative worktree paths', () => inRepo(f => {
  f.git(['config', '--local', 'worktree.useRelativePaths', 'true']);
  seed(f, 'ai', { 'ai/one.md': 'one\n' });
  f.layer(['off', 'ai']);
  assert.equal(existsSync(join(f.root, 'ai')), false);
  f.layer(['on', 'ai']);
  assert.equal(f.read('ai/one.md'), 'one\n');
  assert.equal(f.git(['status', '--porcelain']), '');
}));

test('add refuses a path that is missing, ignored or on main, and stages nothing; -f includes the ignored one', () => inRepo(f => {
  f.write('.gitignore', '.claude/\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'ignore']);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.write('ok.md', 'ok\n');
  f.write('.claude/rules.md', 'rules\n');
  assert.match(f.layer(['add', 'ai', 'ok.md', 'missing.md'], { ok: false }).stderr, /does not exist/);
  assert.match(f.layer(['add', 'ai', 'ok.md', '.claude/rules.md'], { ok: false }).stderr, /is ignored/);
  assert.match(f.layer(['add', 'ai', 'ok.md', 'app/base.txt'], { ok: false }).stderr, /belongs to branch main/);
  assert.match(f.layer(['add', 'ai', '../outside.md'], { ok: false }).stderr, /outside the repository/);
  assert.deepEqual(state(f, 'ai').staged, []);
  f.layer(['add', '-f', 'ai', '.claude']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['.claude/rules.md']);
}));

test('moving AI files from main to a layer leaves main clean', () => inRepo(f => {
  f.write('AGENTS.md', 'instructions\n');
  f.write('.claude/skills/x.md', 'skill\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'with AI']);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.git(['rm', '-r', '-q', '--cached', 'AGENTS.md', '.claude']);
  assert.match(f.layer(['add', 'ai', 'AGENTS.md'], { ok: false }).stderr, /commit that first/);
  f.git(['commit', '-m', 'without AI']);
  f.layer(['add', 'ai', 'AGENTS.md', '.claude']);
  f.layer(['commit', 'ai', '-m', 'AI in the layer']);
  assert.deepEqual(f.files('main'), ['app/base.txt']);
  assert.deepEqual(f.files('layer/ai'), ['.claude/skills/x.md', 'AGENTS.md']);
  assert.equal(f.git(['status', '--porcelain']), '');
  f.layer(['off', 'ai']);
  assert.equal(existsSync(join(f.root, '.claude')), false);
  f.layer(['on', 'ai']);
  assert.equal(f.read('.claude/skills/x.md'), 'skill\n');
}));

test('diff, restore and log are Git\'s own, limited to the layer', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n', 'b.md': '1\n' });
  f.write('app/base.txt', 'main changed\n');
  f.write('a.md', '2\n');
  f.write('new.md', 'new\n');
  assert.deepEqual(f.layer(['diff', 'ai', '--name-only']).trim().split('\n'), ['a.md']);
  f.layer(['add', 'ai', '.']);
  assert.deepEqual(f.layer(['diff', 'ai', '--staged', '--name-only']).trim().split('\n'), ['a.md', 'new.md']);
  f.layer(['restore', 'ai', '--staged', '.']);
  assert.deepEqual(state(f, 'ai').staged, []);
  assert.match(f.git(['status', '--porcelain']), /^\?\? new\.md$/m, 'new.md is free again');
  f.layer(['restore', 'ai', '.']);
  assert.equal(f.read('a.md'), '1\n');
  assert.equal(f.read('app/base.txt'), 'main changed\n');
  assert.equal(f.read('new.md'), 'new\n');
  assert.match(f.layer(['log', 'ai', '--oneline']), /Initial ai files/);
}));

test('moving the repository folder does not break an active layer', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': '1\n' });
  const moved = sibling(f, 'moved');
  renameSync(f.root, moved);
  assert.match(statusAt(f, moved), /ai: active; 0 staged, 0 modified/);
  f.layer(['off', 'ai'], { cwd: moved });
  assert.equal(existsSync(join(moved, 'a.md')), false);
  renameSync(moved, f.root);
}));

test('a project opened through a link, or by another name, works the same', () => inRepo(f => {
  const link = join(dirname(f.root), 'link');
  symlinkSync(f.root, link, 'junction');
  f.layer(['create', 'ai'], { cwd: link });
  f.layer(['on', 'ai'], { cwd: link });
  for (const name of ['one', 'two', 'three', 'four']) f.write(`ai/${name}.md`, `${name}\n`);
  f.layer(['add', 'ai', 'one.md'], { cwd: join(link, 'ai') });
  f.layer(['add', 'ai', join(link, 'ai', 'two.md')], { cwd: join(link, 'ai') });
  f.layer(['add', 'ai', join(f.root, 'ai', 'three.md')], { cwd: link });
  assert.deepEqual(paths(state(f, 'ai').staged), ['ai/one.md', 'ai/three.md', 'ai/two.md']);
  f.layer(['add', 'ai', '.'], { cwd: link });
  f.layer(['commit', 'ai', '-m', 'from the link'], { cwd: link });
  assert.deepEqual(f.files('layer/ai'), ['ai/four.md', 'ai/one.md', 'ai/three.md', 'ai/two.md']);
  for (const outside of ['../home/gitconfig', join(link, '..', 'home', 'gitconfig'), dirname(f.root)]) {
    const refused = f.layer(['add', 'ai', outside], { cwd: link, ok: false });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /outside the repository/);
  }
  // From a subfolder of the link, paths and "." mean that subfolder, never the whole project.
  f.write('one.md', 'root\n');
  f.layer(['add', 'ai', 'one.md'], { cwd: link });
  f.layer(['commit', 'ai', '-m', 'same name in the root'], { cwd: link });
  const edit = (): void => { f.write('one.md', 'root edited\n'); f.write('ai/one.md', 'one edited\n'); };
  edit();
  f.layer(['restore', 'ai', '.'], { cwd: join(link, 'ai') });
  assert.deepEqual([f.read('one.md'), f.read('ai/one.md')], ['root edited\n', 'one\n']);
  edit();
  f.layer(['add', 'ai', 'one.md'], { cwd: join(link, 'ai') });
  assert.deepEqual([paths(state(f, 'ai').staged), paths(state(f, 'ai').modified)], [['ai/one.md'], ['one.md']]);
  f.layer(['restore', 'ai', '--staged', '--worktree', '.'], { cwd: link });
  f.layer(['off', 'ai'], { cwd: link });
  assert.equal(existsSync(join(f.root, 'ai')), false);
  assert.equal(f.git(['status', '--porcelain'], { cwd: link }), '');
  unlinkSync(link);
}));
