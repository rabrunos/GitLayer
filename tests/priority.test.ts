import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inRepo, oneCase, paths, seed, state, type Fixture } from './helpers.ts';

const hidden = (f: Fixture, name: string): Record<string, string | null> => Object.fromEntries(state(f, name).hidden.map(item => [item.path, item.by]));
const commitMain = (f: Fixture, files: Record<string, string>, message = 'Main files'): void => {
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.git(['add', '-f', ...Object.keys(files)]);
  f.git(['commit', '-m', message]);
};

test('on never overwrites an uncommitted file of the user, and off does not delete it', () => inRepo(f => {
  seed(f, 'ai', { 'notes.md': 'from layer\n', 'other.md': 'other\n' });
  f.layer(['off', 'ai']);
  f.write('notes.md', 'uncommitted work\n');
  assert.match(f.layer(['on', 'ai']), /1 files hidden/);
  assert.equal(f.read('notes.md'), 'uncommitted work\n');
  assert.equal(f.read('other.md'), 'other\n');
  assert.deepEqual(hidden(f, 'ai'), { 'notes.md': 'untracked file' });
  assert.equal(f.git(['status', '--porcelain']).trim(), '?? notes.md', 'regular Git still sees the free file');
  f.layer(['off', 'ai']);
  assert.equal(f.read('notes.md'), 'uncommitted work\n');
  assert.equal(existsSync(join(f.root, 'other.md')), false);
}));

test('same path: the selected branch wins, even with identical content, and the layer keeps its own', () => inRepo(f => {
  seed(f, 'ai', { 'AGENTS.md': 'from layer\n', 'same.md': 'same\n', 'only-layer.md': '1\n' });
  f.layer(['off', 'ai']);
  commitMain(f, { 'AGENTS.md': 'from main\n', 'same.md': 'same\n' });
  f.layer(['on', 'ai']);
  assert.equal(f.read('AGENTS.md'), 'from main\n');
  assert.deepEqual(hidden(f, 'ai'), { 'AGENTS.md': 'main', 'same.md': 'main' });
  assert.deepEqual(state(f, 'ai').modified, []);
  f.write('only-layer.md', '2\n');
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '-m', 'second']);
  assert.equal(f.git(['show', 'layer/ai:AGENTS.md']), 'from layer\n');
  assert.equal(f.git(['show', 'layer/ai:only-layer.md']), '2\n');
  f.layer(['off', 'ai']);
  assert.equal(f.read('AGENTS.md'), 'from main\n');
  assert.equal(f.read('same.md'), 'same\n', 'off does not remove a file of main that equals the one in the layer');
  assert.equal(f.git(['status', '--porcelain']), '');
}));

test('main gains a path that is already active: main wins and the layer does not absorb its content', () => inRepo(f => {
  seed(f, 'ai', { 'AGENTS.md': 'from layer\n' });
  commitMain(f, { 'AGENTS.md': 'now from main\n' });
  f.layer(['add', 'ai', '.']);
  assert.deepEqual(hidden(f, 'ai'), { 'AGENTS.md': 'main' });
  assert.deepEqual(state(f, 'ai').staged, []);
  f.layer(['off', 'ai']);
  assert.equal(f.read('AGENTS.md'), 'now from main\n');
  assert.equal(f.git(['show', 'layer/ai:AGENTS.md']), 'from layer\n');
}));

test('between layers the first one activated wins; a freed path is only taken by another on', () => inRepo(f => {
  seed(f, 'a', { 'rule.md': 'from A\n' });
  f.layer(['off', 'a']);
  seed(f, 'b', { 'rule.md': 'from B\n', 'b.md': 'b\n' });
  f.layer(['off', 'b']);
  f.layer(['on', 'a']);
  f.write('rule.md', 'edit in A\n');
  f.layer(['on', 'b']);
  assert.equal(f.read('rule.md'), 'edit in A\n');
  assert.deepEqual(hidden(f, 'b'), { 'rule.md': 'layer/a' });
  assert.deepEqual(paths(state(f, 'a').modified), ['rule.md']);
  f.layer(['restore', 'a', '.']);
  f.layer(['off', 'a']);
  assert.equal(existsSync(join(f.root, 'rule.md')), false);
  assert.deepEqual(hidden(f, 'b'), { 'rule.md': null });
  f.layer(['on', 'b']);
  assert.equal(f.read('rule.md'), 'from B\n');
  assert.deepEqual(hidden(f, 'b'), {});
}));

test('file and folder conflicts, and names that differ only in case, respect the priority too', () => inRepo(f => {
  seed(f, 'ai', { 'tools/run.md': 'layer\n', 'docs': 'docs file\n', 'loose/x.md': 'layer\n', 'ok.md': 'ok\n', 'readme.md': 'layer\n' });
  f.layer(['off', 'ai']);
  commitMain(f, { 'tools': 'tools file from main\n', 'docs/a.md': 'docs folder from main\n', 'README.md': 'main\n' });
  f.write('loose', 'user file\n');
  f.layer(['on', 'ai']);
  const expected: Record<string, string> = { 'tools/run.md': 'main', 'docs': 'main', 'loose/x.md': 'untracked file' };
  if (oneCase) expected['readme.md'] = 'main';
  assert.deepEqual(hidden(f, 'ai'), expected);
  assert.equal(f.read('ok.md'), 'ok\n');
  assert.equal(f.read('tools'), 'tools file from main\n');
  assert.equal(f.read('README.md'), 'main\n');
  f.layer(['off', 'ai']);
  assert.equal(f.read('loose'), 'user file\n');
  assert.equal(f.git(['status', '--porcelain']).trim(), '?? loose');
}));

test('without the hook, switching to a branch with the same path and back does not become a deletion in the layer', () => inRepo(f => {
  // An older Git does not run hooks from the configuration.
  const change = (branch: string): string => f.git(['-c', 'hook.gitlayer.enabled=false', 'switch', branch]);
  f.git(['switch', '-c', 'other']);
  commitMain(f, { 'AGENTS.md': 'from other\n' });
  f.git(['switch', 'main']);
  seed(f, 'ai', { 'AGENTS.md': 'from layer\n', 'x.md': 'x\n' });
  change('other');
  assert.equal(f.read('AGENTS.md'), 'from other\n');
  assert.equal(f.read('x.md'), 'x\n', 'the layer stays active when switching branches');
  change('main');
  // No git layer command ran while the other branch was selected.
  assert.deepEqual(state(f, 'ai').modified, []);
  f.layer(['add', 'ai', '.']);
  assert.deepEqual(state(f, 'ai').staged, []);
  assert.deepEqual(hidden(f, 'ai'), { 'AGENTS.md': null });
  f.layer(['on', 'ai']);
  assert.equal(f.read('AGENTS.md'), 'from layer\n');
  // A deletion made by the user, however, is still a deletion.
  unlinkSync(join(f.root, 'x.md'));
  assert.deepEqual(state(f, 'ai').modified, [{ status: 'D', path: 'x.md' }]);
}));

test('git switch layer/x deactivates the active layer, which becomes an ordinary branch', () => inRepo(f => {
  seed(f, 'x', { 'a.md': 'v1\n', 'folder/b.md': 'v1\n' });
  seed(f, 'y', { 'y.md': 'y\n' });
  f.git(['switch', 'layer/x']);
  assert.equal(f.git(['branch', '--show-current']).trim(), 'layer/x');
  assert.equal(f.git(['status', '--porcelain']), '');
  assert.equal(existsSync(join(f.root, 'app/base.txt')), false);
  assert.equal(f.read('y.md'), 'y\n', 'the other layers stay active');
  const x = state(f, 'x');
  assert.equal(x.active, false);
  assert.equal(x.selected, true);
  assert.match(f.layer(['on', 'x'], { ok: false }).stderr, /current branch/);
  assert.match(f.layer(['add', 'x', '.'], { ok: false }).stderr, /regular Git commands/);
  // Edit and commit with regular Git, including a new file.
  f.write('a.md', 'v2\n');
  f.write('new.md', 'new\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'edited as a branch']);
  assert.deepEqual(f.files('layer/x'), ['a.md', 'folder/b.md', 'new.md']);
  f.git(['switch', 'main']);
  assert.equal(existsSync(join(f.root, 'a.md')), false);
  assert.equal(state(f, 'x').active, false);
  f.layer(['on', 'x']);
  assert.equal(f.read('a.md'), 'v2\n');
  assert.equal(f.read('new.md'), 'new\n');
}));

test('going to layer/x and back without git layer in between stages no deletions', () => inRepo(f => {
  seed(f, 'x', { 'a.md': 'v1\n' });
  f.git(['switch', 'layer/x']);
  f.git(['switch', 'main']);
  assert.match(f.layer(['add', 'x', '.'], { ok: false }).stderr, /inactive/);
  assert.equal(f.git(['worktree', 'list']).trim().split('\n').length, 1);
  f.layer(['on', 'x']);
  assert.equal(f.read('a.md'), 'v1\n');
  // A commit message that looks like a branch switch does not fool the state.
  f.write('app/base.txt', 'z\n');
  f.git(['commit', '-am', 'moving from main to layer/x']);
  assert.equal(state(f, 'x').active, true);
}));

test('with a known pending change Git refuses to select the branch, and nothing is lost', () => inRepo(f => {
  seed(f, 'x', { 'a.md': 'v1\n' });
  f.write('a.md', 'staged\n');
  f.layer(['add', 'x', 'a.md']);
  f.write('a.md', 'after add\n');
  assert.notEqual(f.git(['switch', 'layer/x'], { ok: false }).status, 0);
  assert.equal(f.read('a.md'), 'after add\n');
  f.layer(['commit', 'x', '-m', 'staged']);
  assert.notEqual(f.git(['switch', 'layer/x'], { ok: false }).status, 0, 'there is still an edit on disk');
  f.layer(['restore', 'x', 'a.md']);
  f.git(['switch', 'layer/x']);
  assert.equal(f.read('a.md'), 'staged\n');
}));

test('an ordinary branch named layer/x is recognised, and branches without the prefix are not', () => inRepo(f => {
  commitMain(f, { 'config.md': 'config\n' });
  f.git(['switch', '-c', 'layer/derived']);
  commitMain(f, { 'extra.md': 'extra\n' });
  f.git(['switch', '-c', 'scripts', 'main']);
  const listed = f.layer(['list']);
  assert.match(listed, /^derived: inactive/m);
  assert.doesNotMatch(listed, /scripts/);
  f.layer(['on', 'layer/derived']);
  assert.equal(f.read('extra.md'), 'extra\n');
  assert.deepEqual(hidden(f, 'derived'), { 'app/base.txt': 'scripts', 'config.md': 'scripts' });
  f.layer(['off', 'derived']);
  assert.equal(f.read('config.md'), 'config\n');
}));
