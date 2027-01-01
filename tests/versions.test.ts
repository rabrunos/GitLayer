import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { branch, elsewhere, inRepo, otherRepository, pull, rules, seed, snapshot, state, stopAfter, unchangedMain, type Fixture } from './helpers.ts';

const about = (version: string): string => `[layer]\n\tversion = ${version}\n`;
const message = (f: Fixture, name: string): string => f.git(['log', '-1', '--format=%B', `layer/${name}`]).trim();
/** What is different from the last commit in the index of an active layer, and which of its files are hidden. */
function inside(f: Fixture, name: string): { staged: string; hidden: string[] } {
  const git = (...args: string[]): string => f.git([`--git-dir=${context(f, name)}`, `--work-tree=${f.root}`, ...args]);
  return { staged: git('diff', '--cached', '--name-only'), hidden: git('ls-files', '-t').split('\n').filter(line => line.startsWith('S ')).map(line => line.slice(2)) };
}
const context = (f: Fixture, name: string): string =>
  readFileSync(join(f.root, '.git/layers', name, '.git'), 'utf8').replace('gitdir: ', '').trim();
/** The `.gitlayer` of the user in the project, which no command of a layer may touch. */
const mine = (f: Fixture): string | null => existsSync(join(f.root, '.gitlayer')) ? f.read('.gitlayer') : null;

test('an imported layer says in its first commit where it came from, without the password', () => inRepo(f => {
  const other = otherRepository(f, { ai: { '.gitlayer': about('1.0.0'), 'AGENTS.md': 'Be brief.\n' } });
  // In the place of ssh, a command that answers with the other repository.
  Object.assign(f.env, { GIT_SSH_VARIANT: 'ssh', GIT_SSH_COMMAND: `sh -c 'git upload-pack "${other.replaceAll('\\', '/')}"' --` });
  assert.match(f.layer(['import', 'ssh://git:secret@example.invalid/templates', 'ai:rules']), /^rules: imported, 1 file, version 1\.0\.0\n/);
  const commit = f.git(['rev-parse', 'layer/ai'], { cwd: other }).trim();
  assert.equal(message(f, 'rules'),
    `Import Layer rules\n\nGitLayer-Source: ssh://git@example.invalid/templates\nGitLayer-Branch: layer/ai\nGitLayer-Commit: ${commit}\nGitLayer-Tree: ${f.git(['rev-parse', 'layer/rules^{tree}']).trim()}`);
  assert.equal(f.git(['log', '-1', '--format=%(trailers:key=GitLayer-Commit,valueonly)', 'layer/rules']).trim(), commit);
  assert.equal(f.git(['config', '--local', '--list']).includes('templates'), false, 'nothing in the configuration');
}));

test('a layer imported from a folder of this computer does not say which folder', () => inRepo(f => {
  const other = otherRepository(f, { ai: { 'AGENTS.md': 'Be brief.\n' } });
  f.layer(['import', other, 'ai']);
  assert.equal(message(f, 'ai'), `Import Layer ai\n\nGitLayer-Branch: layer/ai\nGitLayer-Commit: ${f.git(['rev-parse', 'layer/ai'], { cwd: other }).trim()}\nGitLayer-Tree: ${f.git(['rev-parse', 'layer/ai^{tree}']).trim()}`);
}));

for (const [what, own] of [['nothing', null], ['a file of the user', 'mine\n'], ['a file equal to the one of the layer', about('1.0.0')]] as const) {
  test(`.gitlayer stays in the branch when the project has ${what} there`, () => inRepo(f => {
    branch(f, 'feature', { 'ai.md': 'of the branch\n' });
    seed(f, 'ai', { 'ai.md': 'one\n' });
    seed(f, 'tests', { 'tests.md': 'one\n' });
    f.layer(['version', 'tests', '7.0.0']);
    if (own !== null) f.write('.gitlayer', own);
    const check = (when: string, text: string): void => {
      assert.equal(mine(f), own, when);
      assert.equal(f.read('ai.md'), text, when);
      assert.equal(f.git(['status', '--porcelain']), own === null ? '' : '?? .gitlayer\n', when);
      for (const name of ['ai', 'tests']) {
        const { files, hidden, staged, modified, outdated } = state(f, name);
        assert.deepEqual([files, hidden, staged, modified, outdated], [[`${name}.md`], [], [], [], false], when);
        assert.equal(inside(f, name).staged, '', when);
      }
      assert.equal(rules(f).some(rule => rule.includes('.gitlayer')), false, when);
    };
    // Added, changed, and then deleted by the author, together with another file.
    for (const [step, [file, text]] of ([[about('1.0.0'), 'two\n'], [about('2.0.0'), 'three\n'], [about('1.0.0'), 'four\n'], [null, 'five\n']] as const).entries()) {
      pull(f, { '.gitlayer': file, 'ai.md': text });
      f.layer(['on', 'ai']);
      check(`update ${step}`, text);
    }
    pull(f, { '.gitlayer': about('3.0.0') });
    f.layer(['on', 'ai']);
    check('only the version', 'five\n');
    f.git(['switch', 'feature']);
    f.layer(['status']);
    f.git(['switch', 'main']);
    f.layer(['on', 'ai']);
    check('after another branch', 'five\n');
    f.layer(['off', 'ai']);
    assert.equal(mine(f), own);
    f.layer(['on', 'ai']);
    check('off and on', 'five\n');
    f.layer(['off', 'ai']);
    f.layer(['off', 'tests']);
    assert.equal(mine(f), own);
    assert.equal(existsSync(join(f.root, 'ai.md')), false);
    assert.equal(f.git(['show', 'layer/ai:.gitlayer']), about('3.0.0'));
  }));
}

test('a new version arrives with a pending edit, a staged one and a hidden file', () => inRepo(f => {
  f.write('taken.md', 'mine\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'mine']);
  f.layer(['create', 'ai']);
  elsewhere(f, 'ai', { '.gitlayer': about('1.0.0'), 'a.md': 'a\n', 'edited.md': 'e\n', 'staged.md': 's\n', 'taken.md': 'layer\n' });
  f.layer(['on', 'ai']);
  f.write('.gitlayer', 'mine\n');
  f.write('edited.md', 'my edit\n');
  f.write('staged.md', 'my staged edit\n');
  f.layer(['add', 'ai', 'staged.md']);
  pull(f, { '.gitlayer': about('2.0.0'), 'a.md': 'new\n' });
  f.layer(['on', 'ai']);
  assert.deepEqual(['a.md', 'edited.md', 'staged.md', 'taken.md', '.gitlayer'].map(f.read), ['new\n', 'my edit\n', 'my staged edit\n', 'mine\n', 'mine\n']);
  assert.deepEqual(inside(f, 'ai'), { staged: 'staged.md\n', hidden: ['.gitlayer', 'taken.md'] });
  assert.equal(f.git(['stash', 'list']), '');
  // Now the update changes the same file, and the edits go through the stash.
  pull(f, { '.gitlayer': about('3.0.0'), 'edited.md': 'e\nmore\n', 'staged.md': 's\n\n\n\nend\n' });
  f.layer(['on', 'ai'], { ok: false });
  assert.equal(f.read('.gitlayer'), 'mine\n');
  assert.match(f.read('edited.md'), /my edit/);
  assert.deepEqual(state(f, 'ai').conflicts.map(item => item.path).filter(path => path === '.gitlayer'), []);
}));

for (const [when, place, run] of [['before the version', 'update-index --add', false], ['after the version', 'update-index --add', true], ['after the files', 'checkout -q --detach', true]] as const) {
  test(`a new version interrupted ${when} is finished by another on`, () => inRepo(f => {
    seed(f, 'ai', { 'a.md': 'one\n', 'edited.md': 'e\n' });
    pull(f, { '.gitlayer': about('1.0.0') });
    f.layer(['on', 'ai']);
    f.write('.gitlayer', 'mine\n');
    f.write('edited.md', 'my edit\n');
    pull(f, { '.gitlayer': about('2.0.0'), 'a.md': 'two\n' });
    stopAfter(f, place, ['on', 'ai'], run);
    assert.equal(f.read('.gitlayer'), 'mine\n');
    assert.equal(f.read('edited.md'), 'my edit\n');
    f.layer(['on', 'ai']);
    assert.deepEqual(['a.md', 'edited.md', '.gitlayer'].map(f.read), ['two\n', 'my edit\n', 'mine\n']);
    assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
    assert.equal(f.git(['stash', 'list']), '');
    assert.equal(state(f, 'ai').interrupted, false);
  }));
}

test('version gives the layer a version in a commit of its own, and what is pending stays pending', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n', 'b.md': 'b\n' });
  f.git(['remote', 'add', 'origin', 'https://example.invalid/mine']);
  assert.match(f.layer(['version', 'ai']), /^ai: no version\n.*git layer version ai 1\.0\.0\n$/);
  assert.equal(f.layer(['version', 'ai', '1.0.0']), 'ai: version 1.0.0, in a commit of its own\n  To publish it: git push origin layer/ai\n');
  f.write('a.md', 'staged\n');
  f.layer(['add', 'ai', 'a.md']);
  f.write('b.md', 'edited\n');
  const before = snapshot(f);
  assert.match(f.layer(['version', 'layer/ai', '1.1.0']), /^ai: version 1\.1\.0 \(it was 1\.0\.0\), in a commit of its own\n/);
  unchangedMain(f, before);
  assert.equal(f.git(['show', '--format=%an: %s', '--name-only', 'layer/ai']), 'GitLayer Lab: Version 1.1.0\n\n.gitlayer\n');
  assert.equal(f.git(['show', 'layer/ai:.gitlayer']), about('1.1.0'));
  assert.deepEqual([f.read('a.md'), f.read('b.md'), mine(f)], ['staged\n', 'edited\n', null]);
  assert.deepEqual(inside(f, 'ai'), { staged: 'a.md\n', hidden: ['.gitlayer'] });
  const { outdated, interrupted } = state(f, 'ai');
  assert.deepEqual([outdated, interrupted], [false, false]);
  const tip = f.git(['rev-parse', 'layer/ai']);
  assert.equal(f.layer(['version', 'ai', '1.1.0']), 'ai: already version 1.1.0\n');
  assert.equal(f.git(['rev-parse', 'layer/ai']), tip);
  assert.equal(f.layer(['version', 'ai']), 'ai: version 1.1.0\n');
  assert.match(f.layer(['version']), /^GitLayer \d/);
  assert.deepEqual(readdirSync(join(f.root, '.git')).filter(name => name.startsWith('gitlayer-')), []);
}));

test('version works with the layer off, and keeps what else is in the file', () => inRepo(f => {
  f.layer(['create', 'ai']);
  const text = '# Written by hand\r\n[layer]\r\n\tversion = 1.0.0 ; first\r\n[other]\r\n\tname = é\r\n';
  elsewhere(f, 'ai', { '.gitlayer': text, 'a.md': 'a\n' });
  f.layer(['version', 'ai', '2.0.0']);
  const now = f.git(['show', 'layer/ai:.gitlayer']);
  assert.match(now, /^# Written by hand\r\n\[layer\]\r\n\tversion = 2\.0\.0\r?\n\[other\]\r\n\tname = é\r\n$/);
  assert.deepEqual(f.files('layer/ai'), ['.gitlayer', 'a.md']);
  assert.equal(existsSync(join(f.root, 'a.md')), false, 'the layer is still off');
  assert.equal(f.git(['worktree', 'list']).trim().split('\n').length, 1);
}));

test('version refuses what it cannot do, and says what to run', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  const refuse = (...args: string[]): string => {
    const tip = f.git(['rev-parse', 'layer/ai']);
    const { status, stderr } = f.layer(['version', ...args], { ok: false });
    assert.equal(status, 1);
    assert.equal(f.git(['rev-parse', 'layer/ai']), tip);
    return stderr;
  };
  for (const wrong of ['-1', '1 0', '1.0\u001b[31m', 'a'.repeat(65)]) assert.match(refuse('ai', wrong), /A version has only letters/);
  assert.match(refuse('nothing', '1.0.0'), /does not exist/);
  assert.match(refuse('ai', '1.0.0', 'x'), /git layer version <name> 1\.0\.0/);
  f.write('a.md', 'mine\n');
  pull(f, { 'a.md': 'theirs\n' });
  assert.match(refuse('ai', '1.0.0'), /has new commits; run git layer on ai/);
  f.layer(['on', 'ai'], { ok: false });
  assert.match(refuse('ai', '1.0.0'), /in conflict: a\.md/);
  f.layer(['restore', 'ai', '--staged', '--worktree', 'a.md']);
  f.git(['switch', 'layer/ai']);
  const commands = refuse('ai', '1.0.0').split('\n').filter(line => line.startsWith('  git '));
  assert.equal(commands.length, 3);
  for (const command of commands) {
    const args = [...command.trim().matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2] ?? '').slice(1);
    f.git(args);
  }
  f.git(['switch', 'main']);
  assert.equal(f.layer(['version', 'ai']), 'ai: version 1.0.0\n');
}));

test('a .gitlayer that Git does not understand is a layer without a version', () => inRepo(f => {
  f.layer(['create', 'ai']);
  writeFileSync(join(dirname(f.root), 'other.txt'), about('6.6.6'));
  const secret = join(dirname(f.root), 'other.txt').replaceAll('\\', '/');
  for (const text of ['[layer\n', '[layer]\n\tversion\n', '[layer]\n\tversion = "1.0\\n2"\n', '[layer]\n\tversion = 1\u001b[31m\n', `${about('1.0.0')}[broken\n`, `[include]\n\tpath = ${secret}\n`]) {
    elsewhere(f, 'ai', { '.gitlayer': text });
    assert.match(f.layer(['version', 'ai']), /^ai: no version\n/, JSON.stringify(text));
  }
  elsewhere(f, 'ai', { '.gitlayer': '[layer\n' });
  const refused = f.layer(['version', 'ai', '1.0.0'], { ok: false });
  assert.match(refused.stderr, /does not understand the \.gitlayer of layer ai\. Nothing was changed\..*git switch layer\/ai/);
  assert.deepEqual(readdirSync(join(f.root, '.git')).filter(name => name.startsWith('gitlayer-')), []);
}));

test('a version interrupted after its commit is finished by on', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'a\n' });
  f.write('a.md', 'edited\n');
  stopAfter(f, 'update-ref -m', ['version', 'ai', '1.0.0']);
  assert.equal(state(f, 'ai').outdated, true);
  f.layer(['on', 'ai']);
  assert.equal(f.layer(['version', 'ai']), 'ai: version 1.0.0\n');
  assert.equal(f.read('a.md'), 'edited\n');
  assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
  assert.equal(mine(f), null);
}));

test('add and restore leave .gitlayer where it is', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  for (const version of ['1.0.0', '2.0.0']) f.layer(['version', 'ai', version]);
  f.write('a.md', 'two\n');
  f.layer(['add', 'ai', 'a.md']);
  f.layer(['commit', 'ai', '-m', 'two']);
  f.layer(['version', 'ai', '3.0.0']);
  f.write('new.md', 'new\n');
  f.layer(['restore', 'ai', '--staged', '--worktree', '--source=layer/ai~2', '.']);
  assert.deepEqual([f.read('a.md'), mine(f)], ['one\n', null], 'it is not written');
  f.write('.gitlayer', 'mine\n');
  f.layer(['restore', 'ai', '--staged', '--worktree', '.']);
  assert.deepEqual([f.read('a.md'), mine(f)], ['two\n', 'mine\n'], 'it is not in the way');
  f.layer(['restore', 'ai', '--staged', '--source=layer/ai~2', '.']);
  assert.deepEqual(inside(f, 'ai'), { staged: 'a.md\n', hidden: ['.gitlayer'] });
  f.layer(['restore', 'ai', '--staged', '.']);
  assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
  writeFileSync(join(dirname(f.root), 'paths.txt'), '.gitlayer\n');
  f.layer(['restore', 'ai', '--staged', `--pathspec-from-file=${join(dirname(f.root), 'paths.txt')}`]);
  assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
  assert.notEqual(f.layer(['restore', 'ai'], { ok: false }).status, 0, 'without a path, it is still an error');
  assert.match(f.layer(['add', 'ai', '.gitlayer'], { ok: false }).stderr, /git layer version ai 1\.0\.0/);
  f.layer(['add', 'ai', '.']);
  assert.equal(inside(f, 'ai').staged, 'new.md\n');
  f.layer(['commit', 'ai', '-a', '-m', 'new']);
  assert.equal(f.git(['show', 'layer/ai:.gitlayer']), about('3.0.0'));
  assert.equal(mine(f), 'mine\n');
  assert.equal(f.git(['status', '--porcelain']), '?? .gitlayer\n');
}));

for (const edited of [false, true]) test(`a layer that an older GitLayer turned on ${edited ? 'keeps a .gitlayer that the user changed' : 'takes its .gitlayer out of the project'}`, () => inRepo(f => {
  f.layer(['create', 'ai']);
  elsewhere(f, 'ai', { '.gitlayer': about('1.0.0'), 'a.md': 'a\n' });
  f.layer(['on', 'ai']);
  f.git([`--git-dir=${context(f, 'ai')}`, `--work-tree=${f.root}`, 'update-index', '--no-skip-worktree', '.gitlayer']);
  f.write('.gitlayer', edited ? 'mine\n' : about('1.0.0'));
  f.layer(['status', '--json', '--read-only']);
  assert.notEqual(mine(f), null, 'a query does not write');
  assert.deepEqual(state(f, 'ai').modified, []);
  assert.equal(mine(f), edited ? 'mine\n' : null);
  assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
  assert.equal(f.git(['status', '--porcelain']), edited ? '?? .gitlayer\n' : '');
  f.layer(['off', 'ai']);
  assert.equal(mine(f), edited ? 'mine\n' : null);
  rmSync(join(f.root, '.gitlayer'), { force: true });
}));

/** A layer that an older GitLayer turned on: its `.gitlayer` is a file of the project, as any other. */
function older(f: Fixture, root = f.root, admin = context(f, 'ai')): (...args: string[]) => string {
  const git = (...args: string[]): string => f.git([`--git-dir=${admin}`, `--work-tree=${root}`, ...args], { cwd: root });
  git('update-index', '--no-skip-worktree', '.gitlayer');
  writeFileSync(join(root, '.gitlayer'), about('1.0.0'));
  const exclude = join(f.root, '.git/info/exclude');
  writeFileSync(exclude, readFileSync(exclude, 'utf8').replace('/a.md\n', '/.gitlayer\n/a.md\n'));
  return git;
}

for (const now of ['the same', 'another', 'nothing', 'a conflict'] as const) test(`what was staged in .gitlayer with an older GitLayer is not lost, with ${now} on the disk`, () => inRepo(f => {
  f.layer(['create', 'ai']);
  elsewhere(f, 'ai', { '.gitlayer': about('1.0.0'), 'a.md': 'a\n' });
  f.layer(['on', 'ai']);
  const git = older(f);
  f.write('.gitlayer', 'staged\n');
  git('add', '-f', '.gitlayer');
  if (now === 'another') f.write('.gitlayer', 'later\n');
  if (now === 'nothing') rmSync(join(f.root, '.gitlayer'));
  if (now === 'a conflict') {
    const [base, own] = [git('rev-parse', 'HEAD:.gitlayer').trim(), git('rev-parse', ':.gitlayer').trim()];
    f.git([`--git-dir=${context(f, 'ai')}`, 'update-index', '--index-info'], { input: `0 ${own}\t.gitlayer\n100644 ${base} 1\t.gitlayer\n100644 ${base} 2\t.gitlayer\n100644 ${own} 3\t.gitlayer\n` });
    f.write('.gitlayer', '<<<<<<<\n1\n=======\nstaged\n>>>>>>>\n');
  }
  const there = mine(f);
  const { stderr } = f.layer(['status'], { ok: false });
  assert.match(stderr, /^ai: \.gitlayer is where a layer says its version, .* left the staging area\./);
  assert.equal(mine(f), there);
  assert.equal(stderr.includes('is a file of yours now'), there !== null);
  const shown = /git cat-file blob ([0-9a-f]+)/.exec(stderr)?.[1];
  if (now === 'the same') assert.equal(shown, undefined);
  else assert.equal(f.git(['cat-file', 'blob', shown ?? '']), 'staged\n');
  assert.deepEqual(inside(f, 'ai'), { staged: '', hidden: ['.gitlayer'] });
  assert.deepEqual([state(f, 'ai').staged, state(f, 'ai').modified], [[], []]);
  f.layer(['version', 'ai', '1.1.0']);
  f.layer(['off', 'ai']);
  assert.equal(mine(f), there);
}));

test('the .gitlayer that an older GitLayer left in another worktree stays out of git add', () => inRepo(f => {
  const linked = join(dirname(f.root), 'linked');
  f.git(['worktree', 'add', '-b', 'other', linked]);
  f.layer(['create', 'ai']);
  elsewhere(f, 'ai', { '.gitlayer': about('1.0.0'), 'a.md': 'a\n' });
  f.layer(['on', 'ai'], { cwd: linked });
  const admin = readFileSync(join(f.root, '.git/worktrees/linked/layers/ai/.git'), 'utf8').replace('gitdir: ', '').trim();
  older(f, linked, admin);
  f.layer(['create', 'tests']);
  f.layer(['on', 'tests']);
  assert.equal(f.git(['status', '--porcelain'], { cwd: linked }), '');
  f.layer(['status'], { cwd: linked });
  assert.equal(existsSync(join(linked, '.gitlayer')), false);
  assert.equal(readFileSync(join(f.root, '.git/info/exclude'), 'utf8').includes('.gitlayer'), false);
}));

test('a version does not change the names of the other files', () => inRepo(f => {
  const [first, second] = ['first\n', 'second\n'].map(input => f.git(['hash-object', '-w', '--stdin'], { input }).trim());
  // Names in Latin-1, as some computers write them. Node would only write them in UTF-8.
  const list = (names: string): string => f.git(['-c', 'alias.names=!f() { printf "$1" | git mktree -z; }; f', 'names', names]).trim();
  const tree = list(`100644 blob ${first}\\tcaf\\351.md\\000100644 blob ${second}\\tcaf\\350.md\\000`);
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['commit-tree', tree], { input: 'Names\n' }).trim()]);
  const before = f.git(['ls-tree', 'layer/ai']);
  assert.match(before, /caf\\350\.md[^]*caf\\351\.md/);
  f.layer(['version', 'ai', '1.0.0']);
  assert.equal(f.git(['ls-tree', 'layer/ai']).split('\n').filter(line => !line.endsWith('.gitlayer')).join('\n'), before);
  f.git(['fsck', '--strict']);
}));
