import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inRepo, oneCase, paths, pull, seed, state, type Fixture } from './helpers.ts';

// What a file can be on Linux, and cannot be on Windows: a link, a program, or almost any name.

const skip = process.platform === 'win32' && 'Windows does not have this';
const link = (f: Fixture, path: string): string => readlinkSync(join(f.root, path));
/** A commit to the layer with a file whose name is `caf\xe9.md`, as old systems wrote an accent. */
function pullLatin(f: Fixture): Buffer {
  const name = Buffer.from('caf\xe9.md', 'latin1');
  const tree = join(dirname(f.root), 'latin');
  f.git(['worktree', 'add', '--detach', tree, 'layer/ai']);
  writeFileSync(Buffer.concat([Buffer.from(`${tree}/`), name]), 'theirs\n');
  f.git(['add', '-f', '.'], { cwd: tree });
  f.git(['commit', '-m', 'latin'], { cwd: tree });
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['rev-parse', 'HEAD'], { cwd: tree }).trim()]);
  f.git(['worktree', 'remove', tree]);
  return Buffer.concat([Buffer.from(`${f.root}/`), name]);
}

test('links go into the layer as links, and come back', { skip }, () => inRepo(f => {
  seed(f, 'ai', { 'AGENTS.md': 'rules\n', 'docs/a.md': 'a\n' });
  symlinkSync('AGENTS.md', join(f.root, 'CLAUDE.md'));
  symlinkSync('nowhere', join(f.root, 'broken'));
  symlinkSync('docs', join(f.root, 'folder'));
  f.layer(['add', 'ai', 'CLAUDE.md', 'broken', 'folder']);
  f.layer(['commit', 'ai', '-m', 'links']);
  assert.match(f.git(['ls-tree', 'layer/ai', 'CLAUDE.md']), /^120000 /);
  f.layer(['off', 'ai']);
  assert.deepEqual(readdirSync(f.root).sort(), ['.git', 'app']);
  f.layer(['on', 'ai']);
  assert.deepEqual([link(f, 'CLAUDE.md'), link(f, 'broken'), link(f, 'folder'), f.read('CLAUDE.md')], ['AGENTS.md', 'nowhere', 'docs', 'rules\n']);
  assert.equal(f.git(['status', '--porcelain']), '');
  rmSync(join(f.root, 'broken'));
  symlinkSync('mine', join(f.root, 'broken'));
  assert.deepEqual(state(f, 'ai').modified, [{ status: 'M', path: 'broken' }]);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /uncommitted changes: broken/);
  assert.equal(link(f, 'broken'), 'mine');
}));

test('a link to another folder goes into the layer, and the files behind it do not', { skip }, () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  const shared = join(dirname(f.root), 'shared');
  mkdirSync(shared);
  writeFileSync(join(shared, 'skill.md'), 'shared\n');
  f.write('.claude/b.md', 'b\n');
  symlinkSync(shared, join(f.root, '.claude/skills'));
  assert.notEqual(f.layer(['add', 'ai', '.claude/skills/skill.md'], { ok: false }).status, 0);
  f.layer(['add', 'ai', '.claude']);
  f.layer(['commit', 'ai', '-m', 'skills']);
  assert.deepEqual(f.files('layer/ai'), ['.claude/b.md', '.claude/skills', 'a.md']);
  f.layer(['off', 'ai']);
  assert.deepEqual([existsSync(join(f.root, '.claude')), readdirSync(shared)], [false, ['skill.md']]);
  f.layer(['on', 'ai']);
  assert.equal(f.read('.claude/skills/skill.md'), 'shared\n');
}));

test('a folder of the layer that became a link counts as deleted, and what is behind the link stays', { skip }, () => inRepo(f => {
  seed(f, 'ai', { 'docs/a.md': 'a\n', 'docs/b.md': 'b\n' });
  const outside = join(dirname(f.root), 'outside');
  const behind = (): string[] => readdirSync(outside).sort().map(name => readFileSync(join(outside, name), 'utf8'));
  renameSync(join(f.root, 'docs'), outside);
  symlinkSync(outside, join(f.root, 'docs'));
  f.write('docs/a.md', 'edited\n');
  assert.match(f.layer(['add', 'ai', 'docs/a.md'], { ok: false }).stderr, /'docs' is a link to another folder/);
  assert.match(f.layer(['off', 'ai'], { ok: false }).stderr, /uncommitted changes: docs\/a\.md, docs\/b\.md/);
  assert.deepEqual([link(f, 'docs'), behind()], [outside, ['edited\n', 'b\n']]);
  const restore = ['restore', 'ai', '--staged', '--worktree', 'docs/a.md', 'docs/b.md'];
  assert.match(f.layer(restore, { ok: false }).stderr, /Nothing was restored, because this would replace what is not the layer's: docs/);
  rmSync(join(f.root, 'docs'));
  f.layer(restore);
  assert.deepEqual([f.read('docs/a.md'), behind()], ['a\n', ['edited\n', 'b\n']]);
  f.layer(['off', 'ai']);
  assert.deepEqual(behind(), ['edited\n', 'b\n']);
}));

test('a link of the user in the place of a file of the layer stays, and so does what it points at', { skip }, () => inRepo(f => {
  seed(f, 'ai', { 'AGENTS.md': 'rules\n' });
  f.layer(['off', 'ai']);
  symlinkSync('app/base.txt', join(f.root, 'AGENTS.md'));
  f.layer(['on', 'ai']);
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'AGENTS.md', by: 'untracked file' }]);
  pull(f, { 'AGENTS.md': 'theirs\n' });
  f.layer(['on', 'ai']);
  f.layer(['off', 'ai']);
  assert.deepEqual([link(f, 'AGENTS.md'), f.read('app/base.txt')], ['app/base.txt', 'application baseline\n']);
}));

test('a program of the layer comes back as a program', { skip }, () => inRepo(f => {
  const program = join(f.root, 'run.sh');
  const runs = (): boolean => (statSync(program).mode & 0o100) !== 0;
  f.write('run.sh', '#!/bin/sh\n');
  chmodSync(program, 0o755);
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  f.layer(['add', 'ai', 'run.sh']);
  f.layer(['commit', 'ai', '-m', 'run']);
  f.layer(['off', 'ai']);
  f.layer(['on', 'ai']);
  assert.equal(runs(), true);
  chmodSync(program, 0o644);
  assert.deepEqual(paths(state(f, 'ai').modified), ['run.sh']);
  f.layer(['commit', 'ai', '-am', 'not a program']);
  f.layer(['off', 'ai']);
  f.layer(['on', 'ai']);
  assert.deepEqual([runs(), state(f, 'ai').modified], [false, []]);
}));

test('files with any name go into the layer, and hide no other file', { skip }, () => inRepo(f => {
  const names = ['new\nline.md', 'end\n', 'return\r', 'back\\slash.md', 'star*.md', 'q?.md', '[c].md', 'notes\nmd', 'Icon\r', ' lead', 'trail ', '-dash', ':colon', '!bang', '#hash', 'tab\tx', 'quo"te', 'ação.md', 'folder\n/a.md'];
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  for (const name of names) f.write(name, `${name}\n`);
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '-m', 'names']);
  assert.deepEqual(f.files('layer/ai'), [...names].sort());
  assert.equal(f.git(['status', '--porcelain']), '');
  const others = ['line.md', 'new', 'starx.md', 'qa.md', 'c.md', 'hash', 'notes.md', 'notes md', 'Icons'];
  for (const name of others) f.write(name, 'mine\n');
  assert.deepEqual(f.git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort(), [...others].sort());
  f.layer(['off', 'ai']);
  assert.deepEqual(readdirSync(f.root).sort(), ['.git', 'app', ...others].sort());
  f.layer(['on', 'ai']);
  for (const name of names) assert.equal(f.read(name), `${name}\n`);
  assert.deepEqual([state(f, 'ai').modified, state(f, 'ai').hidden], [[], []]);
}));

test('files that differ only in capitals are two files', { skip: oneCase && 'this disk does not tell them apart' }, () => inRepo(f => {
  seed(f, 'ai', { 'readme.md': 'small\n', 'README.md': 'big\n' });
  f.layer(['off', 'ai']);
  f.write('Readme.md', 'mine\n');
  f.layer(['on', 'ai']);
  assert.deepEqual([f.read('readme.md'), f.read('README.md'), f.read('Readme.md'), state(f, 'ai').hidden], ['small\n', 'big\n', 'mine\n', []]);
  assert.equal(f.git(['status', '--porcelain']), '?? Readme.md\n');
  f.layer(['off', 'ai']);
  assert.equal(f.read('Readme.md'), 'mine\n');
}));

test('a layer with a name that is not in UTF-8 is refused before anything changes', { skip: process.platform !== 'linux' }, () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const mine = pullLatin(f);
  writeFileSync(mine, 'mine\n');
  for (const time of ['active', 'inactive']) {
    assert.match(f.layer(['on', 'ai'], { ok: false }).stderr, /can only have names in UTF-8, and this one is not: caf.\.md\.[^]*Nothing was changed/, time);
    assert.equal(lstatSync(mine).size, 5, time);
    if (time === 'active') {
      assert.deepEqual([f.read('a.md'), state(f, 'ai').interrupted], ['one\n', false]);
      f.layer(['off', 'ai']);
    }
  }
  assert.deepEqual([state(f, 'ai').active, existsSync(join(f.root, 'a.md'))], [false, false]);
}));

test('add refuses a name that is not in UTF-8, and takes the other ones', { skip: process.platform !== 'linux' }, () => inRepo(f => {
  f.layer(['create', 'ai']);
  f.layer(['on', 'ai']);
  writeFileSync(Buffer.concat([Buffer.from(`${f.root}/`), Buffer.from('caf\xe9.md', 'latin1')]), 'mine\n');
  f.write('b.md', 'b\n');
  assert.match(f.layer(['add', 'ai', '.'], { ok: false }).stderr, /can only have names in UTF-8[^]*say what to add: git layer add ai <paths>/);
  assert.deepEqual(state(f, 'ai').staged, []);
  f.layer(['add', 'ai', 'b.md']);
  assert.deepEqual(paths(state(f, 'ai').staged), ['b.md']);
}));

test('who can read and write info/exclude stays the same', { skip }, () => inRepo(f => {
  const file = join(f.root, '.git/info/exclude');
  const mode = (): number => statSync(file).mode & 0o777;
  chmodSync(file, 0o660);
  seed(f, 'ai', { 'a.md': 'one\n' });
  assert.equal(mode(), 0o660);
  f.layer(['off', 'ai']);
  assert.equal(mode(), 0o660);
}));
