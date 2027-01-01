import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { before, hooks, inRepo, seed, state, type Fixture } from './helpers.ts';

/** A branch from before the file moved to the layer. */
function old(f: Fixture, files: Record<string, string>): void {
  f.git(['switch', '-c', 'old']);
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.git(['add', '.']);
  f.git(['commit', '-m', 'Before the layer']);
  f.git(['switch', 'main']);
}

test('a branch switch says which files gave way, and they come back when leaving', { skip: before(hooks) }, () => inRepo(f => {
  old(f, { 'AGENTS.md': 'old\n' });
  const config = readFileSync(join(f.root, '.git/config'), 'utf8');
  seed(f, 'ai', { 'AGENTS.md': 'layer\n', 'other.md': 'o\n' });
  f.write('AGENTS.md', 'staged edit\n');
  f.layer(['add', 'ai', 'AGENTS.md']);
  const left = f.git(['switch', 'old'], { ok: false });
  assert.equal(left.status, 0);
  assert.match(left.stderr, /Layer ai: old has its own version of AGENTS\.md\./);
  assert.equal(f.read('AGENTS.md'), 'old\n');
  assert.equal(f.git(['status', '--porcelain']), '');
  const back = f.git(['switch', 'main'], { ok: false });
  assert.match(back.stderr, /Layer ai: back in the project: AGENTS\.md/);
  assert.equal(f.read('AGENTS.md'), 'staged edit\n', 'what was in git layer add comes back');
  assert.deepEqual(state(f, 'ai').hidden, []);
  // Quiet when nothing of a layer changes.
  assert.doesNotMatch(f.git(['switch', '-c', 'new'], { ok: false }).stderr, /Layer/);
  f.git(['commit', '--allow-empty', '-m', 'empty']);
  assert.doesNotMatch(f.git(['switch', 'main'], { ok: false }).stderr, /Layer/);
  f.layer(['commit', 'ai', '-m', 'edit']);
  f.layer(['off', 'ai']);
  assert.equal(readFileSync(join(f.root, '.git/config'), 'utf8'), config, 'the hook goes away with the last layer');
}));

test('selecting the layer\'s branch is reported, and removes the hook', { skip: before(hooks) }, () => inRepo(f => {
  const config = readFileSync(join(f.root, '.git/config'), 'utf8');
  seed(f, 'ai', { 'a.md': '1\n' });
  assert.match(readFileSync(join(f.root, '.git/config'), 'utf8'), /\[hook "gitlayer"\]/);
  const selected = f.git(['switch', 'layer/ai'], { ok: false });
  assert.equal(selected.status, 0);
  assert.match(selected.stderr, /Layer ai: its branch was selected/);
  assert.equal(readFileSync(join(f.root, '.git/config'), 'utf8'), config);
  assert.equal(f.git(['worktree', 'list']).trim().split('\n').length, 1);
  f.git(['switch', 'main']);
  assert.equal(existsSync(join(f.root, 'a.md')), false);
}));

test('a missing GitLayer does not disturb the switch', () => inRepo(f => {
  old(f, { 'AGENTS.md': 'old\n' });
  seed(f, 'ai', { 'AGENTS.md': 'layer\n' });
  const command = f.git(['config', '--local', 'hook.gitlayer.command']).trimEnd();
  f.git(['config', '--local', 'hook.gitlayer.command', command.replace(/(?:cli|git-layer)(?:\.\w+)?"/g, 'gone"')]);
  const left = f.git(['switch', 'old'], { ok: false });
  assert.deepEqual([left.status, left.stderr.trim()], [0, "Switched to branch 'old'"]);
  f.git(['switch', 'main']);
  // The next command still reconciles, and on points the hook at the right place again.
  f.layer(['on', 'ai']);
  assert.equal(f.read('AGENTS.md'), 'layer\n');
  assert.equal(f.git(['config', '--local', 'hook.gitlayer.command']).trimEnd(), command);
}));

test('a switch to a branch and back is noticed also when another one was in the same second', () => inRepo(f => {
  f.env.GIT_COMMITTER_DATE = '1700000000 +0000';
  old(f, { 'AGENTS.md': 'old\n' });
  seed(f, 'ai', { 'AGENTS.md': 'layer\n' });
  // As in a Git that does not call GitLayer after a switch.
  f.git(['config', '--local', 'hook.gitlayer.enabled', 'false']);
  for (const time of ['first', 'second']) {
    f.git(['switch', 'old']);
    f.git(['switch', 'main']);
    f.layer(['on', 'ai']);
    assert.deepEqual([f.read('AGENTS.md'), state(f, 'ai').modified], ['layer\n', []], time);
  }
}));

test('a file added to the branch by mistake is explained, and goes back to the layer', () => inRepo(f => {
  seed(f, 'ai', { 'AGENTS.md': 'layer\n', 'b.md': 'b\n' });
  f.git(['add', '-f', 'AGENTS.md']);
  const status = f.layer(['status']);
  assert.match(status, /Also added to main.*: AGENTS\.md/);
  assert.match(status, /git rm --cached AGENTS\.md, then git layer on ai/);
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'AGENTS.md', by: 'main', onlyStaged: true }]);
  f.git(['rm', '--cached', 'AGENTS.md']);
  f.layer(['on', 'ai']);
  assert.deepEqual(state(f, 'ai').hidden, []);
  assert.deepEqual([state(f, 'ai').staged, state(f, 'ai').modified], [[], []]);
  f.git(['add', '.']);
  assert.equal(f.git(['status', '--porcelain']), '');
  // Edited in the meantime: it is the user's file, and status says what can be done.
  f.git(['add', '-f', 'b.md']);
  f.layer(['status']);
  f.git(['rm', '--cached', 'b.md']);
  f.write('b.md', 'edited\n');
  f.layer(['on', 'ai']);
  assert.deepEqual(state(f, 'ai').hidden, [{ path: 'b.md', by: 'untracked file' }]);
  assert.match(f.layer(['status']), /git layer add ai b\.md/);
  f.layer(['add', 'ai', 'b.md']);
  assert.deepEqual(state(f, 'ai').hidden, []);
  assert.equal(f.read('b.md'), 'edited\n');
}));
