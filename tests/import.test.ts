import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inRepo, otherRepository, seed, snapshot, unchangedMain, type Fixture } from './helpers.ts';

const layersOf = (f: Fixture): string[] => f.git(['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/heads/layer/']).split('\n').filter(Boolean);
/** What an import uses while it works. */
function nothingLeft(f: Fixture): void {
  assert.deepEqual(readdirSync(join(f.root, '.git')).filter(name => name.includes('import')), []);
  assert.deepEqual(f.git(['for-each-ref', '--format=%(refname)']).split('\n').filter(ref => ref && !/^refs\/(heads|remotes)\//.test(ref)), []);
  assert.equal(f.git(['rev-parse', '--is-shallow-repository']).trim(), 'false');
}

for (const format of ['sha1', 'sha256']) test(`import brings the files of a layer from a ${format} repository, without the history`, () => inRepo(f => {
  const files = { 'AGENTS.md': 'Be brief.\r\n', '.claude/skills/a b/é.md': 'skill\n', 'image.bin': 'a\0b\n' };
  const other = otherRepository(f, { ai: files }, format);
  const before = snapshot(f);
  assert.match(f.layer(['import', other, 'ai']), /^ai: imported, 3 files\n.*git layer on ai\n$/);
  unchangedMain(f, before);
  assert.deepEqual(f.files('layer/ai'), Object.keys(files).sort());
  for (const [path, text] of Object.entries(files)) assert.equal(f.git(['show', `layer/ai:${path}`]), text);
  assert.equal(f.git(['log', '--format=%an: %s', 'layer/ai']), 'GitLayer Lab: Import Layer ai\n');
  nothingLeft(f);
  assert.equal(existsSync(join(f.root, 'AGENTS.md')), false, 'the person turns the layer on');
  f.layer(['on', 'ai']);
  assert.equal(f.read('AGENTS.md'), files['AGENTS.md']);
  assert.equal(f.git(['status', '--porcelain']), '');
  f.git(['fsck', '--strict']);
}));

test('import without a name shows the layers that the repository has, and brings nothing', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' }, 'team/tests': { 't.md': 't\n' } });
  assert.match(f.layer(['import', other]), /\n {2}ai\n {2}team\/tests\n.*git layer import .* ai\n.*--all\n$/);
  assert.deepEqual(layersOf(f), []);
  nothingLeft(f);
}));

test('import brings several layers together, or all of them', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' }, 'team/tests': { 't.md': 't\n' }, scripts: { 's.ps1': 's\n' }, empty: {} });
  assert.match(f.layer(['import', other, 'scripts', 'layer/team/tests']), /^scripts: imported, 1 file\nteam\/tests: imported, 1 file\n/);
  assert.deepEqual(layersOf(f), ['scripts', 'team/tests']);
  const mine = f.git(['rev-parse', 'layer/scripts']);
  const said = f.layer(['import', '--all', other]);
  assert.match(said, /^scripts: not imported\. Layer scripts already exists\./m);
  assert.match(said, /^empty: imported, 0 files$/m);
  assert.deepEqual(layersOf(f), ['ai', 'empty', 'scripts', 'team/tests']);
  assert.equal(f.git(['rev-parse', 'layer/scripts']), mine);
  assert.deepEqual(f.files('layer/empty'), []);
  assert.deepEqual(f.files('layer/ai'), ['a.md']);
  nothingLeft(f);
}));

test('import never touches a layer that is already here, and can give the new one another name', () => inRepo(f => {
  seed(f, 'ai', { 'mine.md': 'mine\n' });
  const before = f.git(['rev-parse', 'layer/ai']);
  const other = otherRepository(f, { ai: { 'a.md': 'theirs\n' }, tests: { 't.md': 't\n' } });
  const refused = f.layer(['import', other, 'tests', 'ai'], { ok: false });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Layer ai already exists\.\n.*git layer import .* ai:<name>/);
  assert.deepEqual(layersOf(f), ['ai'], 'none of them comes when one cannot');
  f.layer(['import', other, 'ai:theirs']);
  assert.equal(f.git(['rev-parse', 'layer/ai']), before);
  assert.deepEqual(f.files('layer/theirs'), ['a.md']);
  assert.match(f.layer(['import', other, 'tests:a..b'], { ok: false }).stderr, /a\.\.b cannot be the name of a layer/);
  assert.match(f.layer(['import', other, 'tests:x', 'ai:x'], { ok: false }).stderr, /layer\/x/);
  assert.deepEqual(layersOf(f), ['ai', 'theirs']);
  nothingLeft(f);
}));

test('import accepts the name of a remote and a path from the current folder', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' }, tests: { 't.md': 't\n' } });
  f.git(['remote', 'add', 'templates', other]);
  f.layer(['import', 'templates', 'ai']);
  f.layer(['import', '../../elsewhere', 'tests'], { cwd: join(f.root, 'app') });
  assert.deepEqual(layersOf(f), ['ai', 'tests']);
}));

test('import says what is wrong with the address or with the name', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' } });
  const plain = otherRepository(f, {}, 'sha1', 'plain');
  const error = (...args: string[]): string => {
    const { status, stderr } = f.layer(['import', ...args], { ok: false });
    assert.equal(status, 1);
    return stderr;
  };
  assert.match(error(), /From where\?/);
  assert.match(error(join(other, 'nowhere'), 'ai'), /could not read .*nowhere/);
  assert.match(error(plain, 'ai'), /has no layers/);
  assert.match(error(other, 'skills'), /has no layer skills\. It has: ai/);
  assert.match(error(other, 'ai', '--all'), /not both/);
  assert.match(error(other, 'ai', '--force'), /Unknown option: --force/);
  assert.deepEqual(layersOf(f), []);
  nothingLeft(f);
}));

test('import between formats refuses a layer with a submodule, and brings it when the format is the same', () => inRepo(f => {
  for (const format of ['sha1', 'sha256']) {
    const other = otherRepository(f, { ai: { 'a.md': 'a\n' }, tools: { 'b.md': 'b\n' } }, format, format);
    f.git(['switch', 'layer/tools'], { cwd: other });
    f.git(['update-index', '--add', '--cacheinfo', `160000,${f.git(['rev-parse', 'HEAD'], { cwd: other }).trim()},libs/module`], { cwd: other });
    f.git(['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid', 'commit', '-m', 'Module'], { cwd: other });
  }
  const refused = f.layer(['import', join(dirname(f.root), 'sha256'), '--all'], { ok: false });
  assert.match(refused.stderr, /Layer tools has a submodule, libs\/module/);
  assert.deepEqual(layersOf(f), []);
  f.layer(['import', join(dirname(f.root), 'sha1'), '--all']);
  assert.match(f.git(['ls-tree', '-r', 'layer/tools']), /^160000 commit [0-9a-f]{40}\tlibs\/module$/m);
  nothingLeft(f);
}));

test('import keeps the files whose names differ only in capitals', () => inRepo(f => {
  f.git(['config', 'core.ignorecase', 'true']); // as Git does on Windows
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' } });
  const add = (path: string, text: string): void => {
    const blob = f.git(['hash-object', '-w', '--stdin'], { cwd: other, input: text }).trim();
    f.git(['-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { cwd: other });
  };
  f.git(['switch', 'layer/ai'], { cwd: other });
  const files = { 'Docs/a.md': '1\n', 'README.md': 'UPPER\n', 'docs/b.md': '2\n', 'readme.md': 'lower\n' };
  for (const [path, text] of Object.entries(files)) add(path, text);
  f.git(['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid', 'commit', '-m', 'Capitals'], { cwd: other });
  assert.match(f.layer(['import', other, 'ai']), /^ai: imported, 5 files\n/);
  assert.deepEqual(f.files('layer/ai'), [...Object.keys(files), 'a.md'].sort());
  for (const [path, text] of Object.entries(files)) assert.equal(f.git(['show', `layer/ai:${path}`]), text);
  nothingLeft(f);
}));

test('a layer never takes the place of one whose name differs only in capitals', () => inRepo(f => {
  seed(f, 'ai', { 'mine.md': 'mine\n' });
  f.git(['pack-refs', '--all']); // without the file of the branch, Git does not notice
  const before = f.git(['rev-parse', 'layer/ai']);
  const other = otherRepository(f, { AI: { 'a.md': 'theirs\n' }, tests: { 't.md': 't\n' } });
  const refused = /Layer ai already exists, and AI has different capitals/;
  assert.match(f.layer(['create', 'AI'], { ok: false }).stderr, refused);
  assert.match(f.layer(['import', other, 'AI'], { ok: false }).stderr, refused);
  assert.match(f.layer(['import', other, '--all']), /^AI: not imported\. Layer ai already exists/m);
  f.git(['fetch', other, 'layer/AI:refs/remotes/origin/layer/AI']);
  assert.match(f.layer(['on', 'AI'], { ok: false }).stderr, refused);
  assert.equal(f.git(['rev-parse', 'layer/ai']), before);
  assert.deepEqual(layersOf(f), ['ai', 'tests']);
  assert.match(f.layer(['import', other, 'tests:x', 'AI:X'], { ok: false }).stderr, /mix layer\/x with layer\/X/);
  // The folders of the names too: a commit in one of the branches would go to the other.
  f.layer(['import', other, 'tests:team/a']);
  f.git(['pack-refs', '--all']);
  for (const args of [['create', 'Team/b'], ['import', other, 'tests:Team/b']]) assert.match(f.layer(args, { ok: false }).stderr, /Layer team\/a already exists, and Team\/b has/);
  const both = otherRepository(f, { 'team/c': { 'c.md': 'c\n' } }, 'sha1', 'both');
  f.git(['pack-refs', '--all'], { cwd: both });
  f.git(['-c', 'core.logAllRefUpdates=false', 'update-ref', 'refs/heads/layer/Skills', 'layer/team/c'], { cwd: both });
  f.git(['pack-refs', '--all'], { cwd: both });
  f.git(['-c', 'core.logAllRefUpdates=false', 'update-ref', 'refs/heads/layer/skills/d', 'layer/team/c'], { cwd: both });
  assert.match(f.layer(['import', both, '--all']), /^skills\/d: not imported\. On Windows, Git would mix it with Skills/m);
  assert.deepEqual(layersOf(f).sort(), ['Skills', 'ai', 'team/a', 'team/c', 'tests']);
}));

test('import works with another encoding for messages, and leaves nothing when Git refuses a name', () => inRepo(f => {
  f.git(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' }, bad: {} });
  f.layer(['import', other, 'ai']);
  const blob = f.git(['hash-object', '-w', '--stdin'], { cwd: other, input: 'x\n' }).trim();
  const inner = f.git(['mktree'], { cwd: other, input: `100644 blob ${blob}\tconfig\n` }).trim();
  const tree = f.git(['mktree'], { cwd: other, input: `040000 tree ${inner}\t.git\n` }).trim();
  const commit = f.git(['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid', 'commit-tree', tree, '-m', 'Bad'], { cwd: other }).trim();
  f.git(['update-ref', 'refs/heads/layer/bad', commit], { cwd: other });
  const config = f.read('.git/config');
  const { status, stderr } = f.layer(['import', other, 'bad'], { ok: false });
  if (status === 0) {
    // Git 2.36 takes that name, and refuses it only when it would go to the disk.
    assert.match(f.layer(['on', 'bad'], { ok: false }).stderr, /invalid path/);
  } else {
    assert.match(stderr, /^git-layer: fatal: invalid path '.*\.git\/config'\n.* Nothing was changed\.\n$/);
    assert.deepEqual(layersOf(f), ['ai']);
  }
  assert.equal(f.read('.git/config'), config);
  nothingLeft(f);
}));

test('import clears what an interrupted one left, and not what belongs to one that is working', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'a.md': 'a\n' } });
  const folders = ['2147483647-1', `${process.pid}-0`, 'backup'].map(name => join(f.root, `.git/gitlayer-import-${name}`));
  for (const folder of folders) f.git(['init', '--bare', join(folder, 'there')]);
  f.layer(['import', other]);
  assert.deepEqual(folders.map(folder => existsSync(folder)), [false, true, true]);
}));
