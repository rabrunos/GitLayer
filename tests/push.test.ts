import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixture, inRepo, seed, snapshot, state, unchangedMain, type Fixture } from './helpers.ts';

/** An empty repository to send to. The answer is how to ask it something. */
function remote(f: Fixture, name = 'origin'): (...args: string[]) => string {
  const folder = join(dirname(f.root), `${name}.git`);
  f.git(['init', '-q', '--bare', '-b', 'main', folder]);
  f.git(['remote', 'add', name, folder]);
  return (...args) => f.git(args, { cwd: folder }).trim();
}
const branches = (there: ReturnType<typeof remote>): string[] => there('for-each-ref', '--format=%(refname:short)').split('\n').filter(Boolean);
function commit(f: Fixture, name: string, path: string, text: string): string {
  f.write(path, text);
  f.layer(['add', name, path]);
  f.layer(['commit', name, '-q', '-m', `Change ${path}`]);
  return f.git(['rev-parse', `layer/${name}`]).trim();
}
/** Another person, with a clone, sends a commit to this layer. */
function colleague(f: Fixture, name: string, path: string, text: string): string {
  const folder = join(dirname(f.root), 'colleague');
  if (!existsSync(folder)) f.git(['clone', '-q', join(dirname(f.root), 'origin.git'), folder]);
  const git = (...args: string[]): string => f.git(['-c', 'user.name=Peer', '-c', 'user.email=peer@example.invalid', ...args], { cwd: folder });
  git('fetch', '-q');
  git('switch', '-q', '-C', `layer/${name}`, `origin/layer/${name}`);
  writeFileSync(join(folder, path), text);
  git('add', '-A');
  git('commit', '-q', '-m', 'From a colleague');
  git('push', '-q', 'origin', `layer/${name}`);
  return git('rev-parse', 'HEAD').trim();
}

test('push sends the layers that it is given, and changes nothing else', () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  seed(f, 'notes', { 'n.md': 'n\n' });
  seed(f, 'team/rules', { 'r.md': 'r\n' });
  f.write('a.md', 'not committed\n');
  f.write('app/base.txt', 'my edit\n');
  const [main, config] = [snapshot(f), f.git(['config', '--local', '--list'])];
  const pending = 'ai: these changes are not committed, so they were not sent: a.md\n  To commit them: git layer add ai, and then git layer commit ai\n';
  assert.equal(f.layer(['push', 'ai', 'layer/team/rules', 'ai']), pending);
  assert.deepEqual(branches(there), ['layer/ai', 'layer/team/rules'], 'neither the project nor the other layer');
  assert.equal(there('show', 'layer/ai:a.md'), 'one');
  commit(f, 'ai', 'b.md', 'b\n');
  const last = commit(f, 'ai', 'c.md', 'c\n');
  assert.match(f.layer(['push', 'ai'], { ok: false }).stderr, / layer\/ai -> layer\/ai$/m, 'Git says it');
  assert.equal(there('rev-parse', 'layer/ai'), last);
  unchangedMain(f, main);
  assert.equal(f.git(['config', '--local', '--list']), config);
  assert.deepEqual([f.read('a.md'), f.read('app/base.txt'), state(f, 'ai').modified.map(file => file.path)], ['not committed\n', 'my edit\n', ['a.md']]);
  assert.equal(f.layer(['push', 'ai']), pending);
}));

test('push without a name only sends the layers that the remote already has', () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  seed(f, 'tests', { 't.md': 't\n' });
  seed(f, 'private', { 'p.md': 'secret\n' });
  const only = (name: string): string => `${name}: only on this computer. To send it to origin: git layer push ${name}\n`;
  assert.equal(f.layer(['push']), `Nothing new to send.\n${only('ai')}${only('private')}${only('tests')}`);
  assert.deepEqual(branches(there), []);
  f.layer(['push', 'ai', 'tests']);
  const last = commit(f, 'ai', 'a.md', 'two\n');
  f.layer(['off', 'ai']);
  // What Git knows about the remote from before does not count.
  f.git(['update-ref', '-d', 'refs/remotes/origin/layer/ai']);
  assert.equal(f.layer(['push']), only('private'));
  assert.deepEqual([there('rev-parse', 'layer/ai'), branches(there)], [last, ['layer/ai', 'layer/tests']]);
  assert.equal(f.layer(['push']), `Nothing new to send.\n${only('private')}`);
}));

for (const conflict of [false, true]) test(`when somebody sent commits first, push sends nothing and its commands join both, ${conflict ? 'with' : 'without'} a conflict`, () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n', 'b.md': 'b\n' });
  seed(f, 'tests', { 't.md': 't\n' });
  f.git(['push', '-q', 'origin', 'main']);
  f.layer(['push', 'ai', 'tests']);
  const theirs = colleague(f, 'ai', conflict ? 'a.md' : 'b.md', 'theirs\n');
  commit(f, 'ai', 'a.md', 'mine\n');
  const tests = commit(f, 'tests', 't.md', 'new\n');
  f.git(['config', 'pull.ff', 'only']);
  f.write('b.md', 'pending\n');
  assert.match(f.layer(['push', 'ai'], { ok: false }).stderr, /not committed: b\.md\. Commit them first/);
  f.write('b.md', 'b\n');
  const { status, stdout, stderr } = f.layer(['push'], { ok: false });
  assert.deepEqual([status, stdout], [1, '']);
  assert.deepEqual([there('rev-parse', 'layer/ai'), there('rev-parse', 'layer/tests')], [theirs, tests], 'the others go');
  assert.match(stderr, /^ai: not sent, because origin has commits of this layer that are not here\.$/m);
  assert.doesNotMatch(stderr, /git pull/, 'it would put the layer into the project');
  const commands = stderr.split('\n').filter(line => line.startsWith('  git ')).map(line => line.trim().split(' ').slice(1));
  assert.equal(commands.length, 5, stderr);
  for (const args of commands) {
    const pulls = args.includes('pull');
    const done = f.git(args, { ok: false });
    assert.equal(done.status, pulls && conflict ? 1 : 0, `${args.join(' ')}: ${done.stderr}`);
    if (pulls && conflict) {
      writeFileSync(join(f.root, args[1] ?? '', 'a.md'), 'mine and theirs\n');
      f.git(['-C', args[1] ?? '', 'commit', '-q', '-a', '-m', 'Joined']);
    }
  }
  assert.deepEqual([f.read('a.md'), f.read('b.md')], conflict ? ['mine and theirs\n', 'b\n'] : ['mine\n', 'theirs\n']);
  assert.equal(there('rev-parse', 'layer/ai'), f.git(['rev-parse', 'layer/ai']).trim());
  f.git(['merge-base', '--is-ancestor', theirs, 'layer/ai']);
  assert.equal(f.git(['status', '--porcelain']), '');
}));

for (const on of [true, false]) test(`when only somebody else sent commits, push says how to bring them, with the layer ${on ? 'on' : 'off'}`, () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  f.git(['push', '-q', 'origin', 'main']);
  f.layer(['push', 'ai']);
  if (!on) f.layer(['off', 'ai']);
  const theirs = colleague(f, 'ai', 'a.md', 'theirs\n');
  const said = f.layer(['push']);
  assert.match(said, /^Nothing new to send\.\nai: nothing to send, and origin has commits of this layer that are not here\. To bring them:\n/);
  const named = f.layer(['push', 'ai'], { ok: false });
  assert.deepEqual([named.status, `Nothing new to send.\n${named.stdout}`], [1, said], 'Git refuses the push, and the way is the same');
  for (const line of said.split('\n').filter(line => line.startsWith('  git '))) f.git(line.trim().split(' ').slice(1));
  assert.equal(f.git(['rev-parse', 'layer/ai']).trim(), theirs);
  if (on) assert.equal(f.read('a.md'), 'theirs\n');
  assert.equal(f.layer(['push']), 'Nothing new to send.\n');
  // Selected as a branch, it is updated there.
  colleague(f, 'ai', 'a.md', 'again\n');
  f.git(['switch', '-q', 'layer/ai']);
  const command = (text: string): string[] => [...(/^ .*(git -C .*)$/m.exec(text)?.[1] ?? '').matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2] ?? '').slice(1);
  f.git(command(f.layer(['push'])));
  assert.equal(f.read('a.md'), 'again\n');
  const last = colleague(f, 'ai', 'b.md', 'b\n');
  f.write('a.md', 'mine\n');
  f.git(['commit', '-q', '-a', '-m', 'Mine']);
  f.git(command(f.layer(['push'], { ok: false }).stderr));
  f.layer(['push']);
  assert.deepEqual([there('show', 'layer/ai:a.md'), there('show', 'layer/ai:b.md')], ['mine', 'b']);
  f.git(['merge-base', '--is-ancestor', last, 'layer/ai']);
}));

test('push ends as Git does when the remote refuses a layer', () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  writeFileSync(join(dirname(f.root), 'origin.git/hooks/update'), '#!/bin/sh\necho "no layers here"\nexit 1\n', { mode: 0o755 });
  there('config', 'core.hooksPath', join(dirname(f.root), 'origin.git/hooks'));
  const { status, stdout, stderr } = f.layer(['push', 'ai'], { ok: false });
  assert.deepEqual([status, stdout, branches(there)], [1, '', []]);
  assert.match(stderr, /no layers here/);
  assert.match(stderr, /hook declined/);
  assert.doesNotMatch(stderr, /folder apart/);
}));

test('the pre-push hook of the project decides and talks to the user, as in git push', () => inRepo(f => {
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  const hook = join(dirname(f.root), 'home/hooks/pre-push');
  writeFileSync(hook, '#!/bin/sh\necho "not today"\nexit 1\n', { mode: 0o755 });
  const { status, stdout } = f.layer(['push', 'ai'], { ok: false });
  assert.deepEqual([status, stdout, branches(there)], [1, 'not today\n', []]);
}));

test('push uses the remote that the user chose, and asks when it cannot know', () => inRepo(f => {
  seed(f, 'ai', { 'a.md': 'one\n' });
  const refused = (...args: string[]): string => f.layer(['push', ...args], { ok: false }).stderr;
  assert.match(refused('ai'), /no remote, so there is nowhere to send to/);
  const work = remote(f, 'work');
  f.layer(['push', 'ai']);
  assert.deepEqual(branches(work), ['layer/ai'], 'there is only one');
  const home = remote(f, 'home');
  assert.match(refused('ai'), /several remotes: home, work\. Choose the one of layer ai once: git push -u home layer\/ai\n$/);
  const origin = remote(f);
  f.layer(['push', 'ai']);
  assert.deepEqual(branches(origin), ['layer/ai']);
  f.git(['config', 'branch.layer/ai.remote', '.']);
  commit(f, 'ai', 'a.md', 'two\n');
  f.layer(['push']);
  assert.equal(origin('show', 'layer/ai:a.md'), 'two', 'the . is this repository');
  f.git(['push', '-q', '-u', 'home', 'layer/ai']);
  commit(f, 'ai', 'a.md', 'three\n');
  f.layer(['push']);
  assert.deepEqual([home, origin, work].map(there => there('show', 'layer/ai:a.md')), ['three', 'two', 'one']);
}));

test('push says what is wrong with what it was given, and sends nothing', () => inRepo(f => {
  const there = remote(f);
  assert.equal(f.layer(['push']), 'No layers.\n');
  seed(f, 'ai', { 'a.md': 'one\n' });
  const refused = (...args: string[]): string => f.layer(['push', ...args], { ok: false }).stderr;
  assert.match(refused('ai', 'nothing'), /nothing/);
  assert.match(refused('--force', 'ai'), /takes only the names of layers: --force/);
  assert.match(refused('-f'), /takes only the names of layers: -f/);
  assert.deepEqual(branches(there), []);
  f.git(['remote', 'set-url', 'origin', join(dirname(f.root), 'away.git')]);
  assert.match(refused(), /Git could not read origin\. Nothing was sent to it\.\n$/);
  assert.match(refused('ai'), /away\.git/);
}));

test('push works while the layer is selected as a branch, and from another worktree', () => {
  const f = fixture();
  const there = remote(f);
  seed(f, 'ai', { 'a.md': 'one\n' });
  const tree = join(dirname(f.root), 'tree');
  f.git(['worktree', 'add', '-q', '-b', 'side', tree]);
  f.layer(['push', 'ai'], { cwd: tree });
  assert.equal(there('show', 'layer/ai:a.md'), 'one');
  f.git(['switch', '-q', 'layer/ai']);
  f.write('a.md', 'two\n');
  f.git(['commit', '-q', '-a', '-m', 'As a branch']);
  f.layer(['push', 'ai']);
  assert.equal(there('show', 'layer/ai:a.md'), 'two');
  f.cleanup();
});
