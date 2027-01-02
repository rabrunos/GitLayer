import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { before, elsewhere, fixture, inRepo, otherRepository, seed, snapshot, state, stopAfter, unchangedMain, type Fixture } from './helpers.ts';

const about = (version: string): string => `[layer]\n\tversion = ${version}\n`;
const WHO = ['-c', 'user.name=Author', '-c', 'user.email=author@example.invalid'];

interface Project { url: string; folder: string; publish(files: Record<string, string | null>, layer?: string, message?: string): string }
/** Another project, at an address that Git reaches with a command in the place of ssh. */
function project(f: Fixture, layers: Record<string, Record<string, string>>, format = 'sha1', name = 'templates'): Project {
  const container = dirname(f.root);
  const ssh = join(container, 'ssh.sh').replaceAll('\\', '/');
  // The last argument is: git-upload-pack '/<name>'
  writeFileSync(ssh, `for last; do :; done\n: > "${container.replaceAll('\\', '/')}/asked"\npath=\${last#*"'/"}\nexec git upload-pack "${container.replaceAll('\\', '/')}/\${path%"'"*}"\n`);
  Object.assign(f.env, { GIT_SSH_VARIANT: 'ssh', GIT_SSH_COMMAND: `sh "${ssh}"` });
  const folder = otherRepository(f, layers, format, name);
  const git = (...args: string[]): string => f.git([...WHO, ...args], { cwd: folder });
  return {
    url: `ssh://git@example.invalid/${name}`, folder,
    publish(files, layer = 'ai', message = 'Something new') {
      git('switch', '-q', `layer/${layer}`);
      for (const [path, text] of Object.entries(files)) {
        if (text === null) rmSync(join(folder, path));
        else {
          mkdirSync(dirname(join(folder, path)), { recursive: true });
          writeFileSync(join(folder, path), text);
        }
      }
      git('add', '-A');
      git('commit', '--allow-empty', '--allow-empty-message', '-q', '-m', message);
      const commit = git('rev-parse', 'HEAD').trim();
      git('switch', '-q', 'main');
      return commit;
    },
  };
}

interface Checked {
  name: string; version: string | null; imported: string; error: string | null;
  source: { address: string | null; branch: string; commit: string } | null;
  update: { commit: string; version: string | null; commits: { commit: string; date: string; title: string }[]; whole: boolean } | null;
}
const check = (f: Fixture, name = 'ai'): Checked => {
  const found = (JSON.parse(f.layer(['check', '--json'])) as { layers: Checked[] }).layers.find(layer => layer.name === name);
  assert.ok(found, `${name} is in the answer`);
  return found;
};
const tip = (f: Fixture, name = 'ai'): string => f.git(['rev-parse', `layer/${name}`]).trim();
const show = (f: Fixture, path: string, name = 'ai'): string => f.git(['show', `layer/${name}:${path}`]);
/** Everything that a command that only asks must leave as it was. */
const everything = (f: Fixture): string[] => [
  f.git(['for-each-ref']), f.git(['status', '--porcelain', '--ignored']), readdirSync(join(f.root, '.git')).sort().join('\n'), f.git(['config', '--local', '--list']),
];
/** Runs the commands that a message shows, in order. Before the one that starts with `commit`, the person solves the conflict. */
function follow(f: Fixture, said: string, solve: (folder: string) => void): void {
  const commands = said.split('\n').filter(line => line.startsWith('  git ')).map(line => [...line.trim().matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2] ?? '').slice(1));
  assert.ok(commands.length >= 4, said);
  for (const args of commands) {
    if (args.includes('commit')) solve(join(f.root, args[1] ?? ''));
    // A merge with a conflict ends with 1, and the message said so.
    const { status, stderr } = f.git(args.at(-1) === '-a' ? [...args, '-m', 'Joined by hand'] : args, { ok: false });
    assert.ok(status === 0 || (args.includes('merge') && status === 1), `${args.join(' ')}: ${stderr}`);
  }
}

test('check says which imported layers have something new, and one that does not answer does not stop the others', () => inRepo(f => {
  const first = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'a\n' }, tests: { '.gitlayer': about('1.1.0'), 't.md': 't\n' }, scripts: { '.gitlayer': about('2.0.0') }, gone: { 'g.md': 'g\n' } });
  const second = project(f, { docs: { 'd.md': 'd\n' } }, 'sha256', 'second');
  seed(f, 'mine', { 'mine.md': 'mine\n' });
  assert.match(f.layer(['check']), /^No imported layers\./);
  f.layer(['import', first.url, 'ai', 'tests', 'scripts', 'gone']);
  f.layer(['import', second.url, 'docs']);
  f.layer(['import', first.folder, 'ai:local']);
  const imported = f.git(['log', '-1', '--format=%cI', 'layer/ai']).trim();
  const known = check(f).source;
  const commit = first.publish({ '.gitlayer': about('1.2.0'), 'a.md': 'new\n' });
  first.publish({ 't.md': 'new\n' }, 'tests');
  f.git(['branch', '-D', 'layer/gone'], { cwd: first.folder });
  f.git(['worktree', 'prune'], { cwd: second.folder });
  rmSync(join(second.folder, '.git', 'HEAD'));
  const left = everything(f);
  const lines = f.layer(['check']).split('\n');
  const day = imported.slice(0, 10);
  const [date = ''] = f.git(['log', '-1', '--format=%cI', commit], { cwd: first.folder }).trim().split('\n');
  const of = (name: string): string[] => { const at = lines.findIndex(line => line.startsWith(`${name}: `)); return lines.slice(at, at + 3); };
  assert.deepEqual(of('ai'), [`ai: 1 new commit, on ${date.slice(0, 10)}, version 1.0.0 -> 1.2.0`, `  imported on ${day} from ${first.url} (layer/ai)`, '  - Something new']);
  assert.match(of('tests')[0] ?? '', /^tests: 1 new commit, on [\d-]{10}$/, 'the version is the same');
  assert.equal(of('scripts')[0], 'scripts: up to date, version 2.0.0');
  assert.match(of('docs')[0] ?? '', /^docs: could not be checked\. ./);
  assert.match(of('gone')[0] ?? '', /^gone: could not be checked\. The branch layer\/gone is not there any more\.$/);
  assert.deepEqual(of('local'), ['local: imported from a folder of this computer, version 1.0.0', `  imported on ${day} (layer/ai)`, '  To see if it has something new: git layer update local --from <folder>']);
  assert.equal(lines.some(line => line.startsWith('mine')), false, 'this one was not imported');
  assert.equal(lines.at(-2), 'To see the changes and update: git layer update <name>');
  assert.deepEqual(check(f), { name: 'ai', version: '1.0.0', imported, source: known, update: { commit, version: '1.2.0', commits: [{ commit, date, title: 'Something new' }], whole: true }, error: null });
  assert.equal(known?.address, first.url);
  assert.notEqual(check(f, 'docs').error, null);
  assert.deepEqual([check(f, 'local').source?.address, check(f, 'local').update], [null, null]);
  assert.deepEqual(everything(f), left, 'check changes nothing');
  rmSync(join(dirname(f.root), 'asked'));
  f.layer(['status']);
  f.layer(['status', '--json', '--read-only']);
  f.layer(['list']);
  assert.equal(existsSync(join(dirname(f.root), 'asked')), false, 'status does not use the network');
}));

for (const format of ['sha1', 'sha256']) for (const on of [true, false]) test(`update shows what changes and brings exactly that from a ${format} repository, with the layer ${on ? 'on' : 'off'}`, () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n', 'old.md': 'old\n', 'b.md': 'b\n' } }, format);
  f.layer(['import', other.url, 'ai']);
  assert.equal(f.layer(['update', 'ai']), 'ai: nothing new\n');
  if (on) {
    f.layer(['on', 'ai']);
    f.write('b.md', 'my edit\n');
    f.write('.gitlayer', 'mine\n');
  }
  const [was, main] = [tip(f), snapshot(f)];
  const seen = other.publish({ '.gitlayer': about('1.1.0'), 'a.md': 'two\n', 'old.md': null, 'dir/new.md': 'new\n' });
  const left = everything(f);
  // Without a person to answer, it only shows.
  const asked = f.layer(['update', 'ai'], { ok: false });
  assert.equal(asked.status, 1);
  const day = f.git(['log', '-1', '--format=%cI', seen], { cwd: other.folder }).slice(0, 10);
  assert.equal(asked.stdout, `ai: 1 new commit, on ${day}, version 1.0.0 -> 1.1.0 (commit ${seen.slice(0, 7)})\n  - Something new\n  changed  a.md\n  added    dir/new.md\n  removed  old.md\n`);
  assert.equal(asked.stderr, `Nothing was changed. To bring exactly this: git layer update ai --to ${seen}\n`);
  const diff = f.layer(['update', 'ai', '--diff']);
  assert.match(diff, /-one\n\+two\n/);
  assert.match(diff, /deleted file[\s\S]*old\.md/);
  const json = JSON.parse(f.layer(['update', 'ai', '--diff', '--json'])) as Record<string, unknown>;
  assert.deepEqual(json, {
    name: 'ai', version: '1.0.0',
    update: {
      commit: seen, version: '1.1.0', yours: [], joins: true, conflicts: [], diff,
      files: [{ status: 'M', path: 'a.md' }, { status: 'A', path: 'dir/new.md' }, { status: 'D', path: 'old.md' }],
    },
  });
  assert.deepEqual([tip(f), everything(f)], [was, left], 'looking changes nothing');
  // The author publishes something else before the answer.
  const later = other.publish({ 'a.md': 'three\n' });
  assert.match(f.layer(['update', 'ai', '--to', seen]), /\nai: updated to 1\.1\.0\n$/);
  assert.equal(show(f, 'a.md'), 'two\n');
  assert.deepEqual(f.files('layer/ai'), ['.gitlayer', 'a.md', 'b.md', 'dir/new.md']);
  unchangedMain(f, main);
  if (on) {
    assert.deepEqual(['a.md', 'b.md', 'dir/new.md', '.gitlayer'].map(f.read), ['two\n', 'my edit\n', 'new\n', 'mine\n']);
    assert.equal(existsSync(join(f.root, 'old.md')), false);
    assert.deepEqual([state(f, 'ai').outdated, state(f, 'ai').modified.map(file => file.path)], [false, ['b.md']]);
  } else assert.equal(existsSync(join(f.root, 'a.md')), false);
  const now = check(f);
  assert.deepEqual([now.version, now.source?.commit, now.update?.commit], ['1.1.0', seen, later]);
  assert.equal(f.git(['log', '--format=%s', 'layer/ai']), 'Update Layer ai\nImport Layer ai\n');
  f.git(['fsck', '--strict']);
}));

test('an edit that is not committed and an update of the same place end in a conflict in the file, with a copy of the edit', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'my edit\n');
  const { status, stderr } = f.layer(['update', 'ai', '--to', other.publish({ 'a.md': 'two\n' })], { ok: false });
  assert.equal(status, 1);
  assert.match(stderr, /^ai: updated, with 1 in conflict: a\.md\n/);
  assert.match(f.read('a.md'), /<<<<<<<[\s\S]*two\n[\s\S]*my edit\n[\s\S]*>>>>>>>/);
  assert.equal(check(f).update, null);
  assert.match(f.layer(['update', 'ai'], { ok: false }).stderr, /in conflict: a\.md/);
}));

test('an update is joined with what was committed in the layer', { skip: before(38) }, () => inRepo(f => {
  const long = 'one\n2\n3\n4\n5\n6\n7\n8\n';
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': long, 'b.md': 'b\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', `${long}mine\n`);
  f.write('mine.md', 'mine\n');
  f.layer(['add', 'ai', 'a.md', 'mine.md']);
  f.layer(['commit', 'ai', '-m', 'Mine']);
  const mine = tip(f);
  f.write('b.md', 'not committed\n');
  const seen = other.publish({ '.gitlayer': about('2.0.0'), 'a.md': long.replace('one', 'ONE'), 'c.md': 'c\n' });
  const shown = f.layer(['update', 'ai'], { ok: false }).stdout;
  assert.match(shown, /\n {2}changed {2}a\.md\n {2}added {4}c\.md\nYou also committed changes to a\.md, mine\.md\. Git can join both\.\n$/);
  assert.doesNotMatch(f.layer(['update', 'ai', '--diff']), /mine/, 'what is mine does not change');
  f.layer(['update', 'ai', '--to', seen]);
  assert.deepEqual(['a.md', 'b.md', 'c.md', 'mine.md'].map(f.read), [`${long.replace('one', 'ONE')}mine\n`, 'not committed\n', 'c\n', 'mine\n']);
  assert.equal(f.git(['rev-parse', 'layer/ai^1']).trim(), mine, 'my commits are still there');
  assert.equal(check(f).update, null);
  // And once more, on top of a merge.
  f.layer(['update', 'ai', '--to', other.publish({ 'a.md': long.replace('one', 'UNO'), 'c.md': null })]);
  assert.deepEqual([f.read('a.md'), f.read('mine.md'), existsSync(join(f.root, 'c.md'))], [`${long.replace('one', 'UNO')}mine\n`, 'mine\n', false]);
  assert.equal(f.read('b.md'), 'not committed\n');
}));

for (const on of [true, false]) test(`a conflict with my commits changes nothing, and the commands of the message finish the update, with the layer ${on ? 'on' : 'off'}`, () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n', 'b.md': 'b\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'mine\n');
  f.layer(['add', 'ai']);
  f.layer(['commit', 'ai', '-m', 'Mine']);
  if (!on) f.layer(['off', 'ai']);
  const [mine, seen] = [tip(f), other.publish({ '.gitlayer': about('2.0.0'), 'a.md': 'theirs\n', 'b.md': 'new\n' })];
  const left = everything(f);
  const { status, stderr } = f.layer(['update', 'ai', '--to', seen], { ok: false });
  assert.equal(status, 1);
  assert.match(stderr, before(38) ? /Git 2\.38 or newer/ : /You and the author changed the same place of a\.md\. Nothing was changed\./);
  assert.deepEqual([tip(f), everything(f)], [mine, left]);
  if (on) {
    f.write('b.md', 'pending\n');
    assert.match(f.layer(['update', 'ai'], { ok: false }).stderr, /not committed: b\.md\. Commit them first/);
    f.write('b.md', 'b\n');
  }
  follow(f, stderr, folder => writeFileSync(join(folder, 'a.md'), 'mine and theirs\n'));
  assert.deepEqual([show(f, 'a.md'), show(f, 'b.md')], ['mine and theirs\n', 'new\n']);
  if (on) assert.deepEqual([f.read('a.md'), f.read('b.md'), state(f, 'ai').outdated], ['mine and theirs\n', 'new\n', false]);
  const now = check(f);
  assert.deepEqual([now.version, now.source?.commit, now.update, now.error], ['2.0.0', seen, null, null], 'the same update is not offered again');
  assert.equal(f.layer(['update', 'ai']), 'ai: nothing new\n');
}));

test('when only the version is in conflict, the one of the author stays', { skip: before(38) }, () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['version', 'ai', '1.0.1']);
  const seen = other.publish({ '.gitlayer': about('1.1.0'), 'a.md': 'two\n' });
  assert.equal(check(f).version, '1.0.0', 'the one that was imported');
  const said = f.layer(['update', 'ai', '--to', seen]);
  assert.match(said, /^ai: new commits, version 1\.0\.0 -> 1\.1\.0 [^\n]*\n {2}changed {2}a\.md\nYou had given it version 1\.0\.1\. The one of the author takes its place\.\nai: updated to 1\.1\.0\n$/);
  assert.deepEqual([show(f, '.gitlayer'), show(f, 'a.md')], [about('1.1.0'), 'two\n']);
  assert.equal(f.layer(['version', 'ai']), 'ai: version 1.1.0\n');
}));

test('what else the user wrote in .gitlayer gives way to the author with a warning that says where it is', { skip: before(38) }, () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0') } });
  f.layer(['import', other.url, 'ai']);
  elsewhere(f, 'ai', { '.gitlayer': `${about('1.0.0')}\tnotes = mine\n` });
  const own = tip(f);
  const said = f.layer(['update', 'ai', '--to', other.publish({ '.gitlayer': `${about('1.0.0')}\tlicense = MIT\n` })]);
  assert.ok(said.includes(`You had changed .gitlayer, where its version is. The one of the author takes its place. To see yours: git show ${own}:.gitlayer\n`), said);
  assert.match(f.git(['show', `${own}:.gitlayer`]), /notes = mine/);
  assert.match(said, /\nai: updated\n$/, 'the version is the same');
}));

test('what was put into the import commit with --amend is work of the user', { skip: before(38) }, () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n', 'b.md': 'b\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'mine\n');
  f.write('mine.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '--amend', '--reset-author', '--no-edit']);
  f.layer(['update', 'ai', '--to', other.publish({ 'b.md': 'new\n' })]);
  assert.deepEqual(['a.md', 'b.md', 'mine.md'].map(f.read), ['mine\n', 'new\n', 'mine\n']);
  f.layer(['update', 'ai', '--to', other.publish({ 'b.md': 'newer\n' })]);
  assert.deepEqual(['a.md', 'b.md', 'mine.md'].map(f.read), ['mine\n', 'newer\n', 'mine\n']);
  const { stderr } = f.layer(['update', 'ai', '--to', other.publish({ 'a.md': 'theirs\n' })], { ok: false });
  follow(f, stderr, folder => writeFileSync(join(folder, 'a.md'), 'both\n'));
  assert.deepEqual(['a.md', 'b.md', 'mine.md'].map(f.read), ['both\n', 'newer\n', 'mine\n']);
}));

test('a conflict right after an --amend of the import is also joined with the commands of the message', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n', 'b.md': 'b\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('a.md', 'mine\n');
  f.write('mine.md', 'mine\n');
  f.layer(['add', 'ai', '.']);
  f.layer(['commit', 'ai', '--amend', '--no-edit']);
  const { stderr } = f.layer(['update', 'ai', '--to', other.publish({ 'a.md': 'theirs\n', 'b.md': 'new\n' })], { ok: false });
  follow(f, stderr, folder => {
    assert.match(f.git(['diff', '--name-only', '--diff-filter=U'], { cwd: folder }), /^a\.md\n$/);
    writeFileSync(join(folder, 'a.md'), 'both\n');
  });
  assert.deepEqual(['a.md', 'b.md', 'mine.md'].map(f.read), ['both\n', 'new\n', 'mine\n']);
  assert.equal(check(f).update, null);
}));

for (const [when, place, run] of [['before the branch moves', 'update-ref -m', false], ['after the branch moves', 'update-ref -m', true], ['while the files change', 'checkout -q --detach', true]] as const) {
  test(`an update interrupted ${when} loses nothing`, () => inRepo(f => {
    const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n', 'b.md': 'b\n', 'c.md': 'c\n' } });
    f.layer(['import', other.url, 'ai']);
    f.layer(['on', 'ai']);
    f.write('b.md', 'staged\n');
    f.layer(['add', 'ai', 'b.md']);
    f.write('c.md', 'edited\n');
    const was = tip(f);
    const seen = other.publish({ '.gitlayer': about('2.0.0'), 'a.md': 'two\n' });
    stopAfter(f, place, ['update', 'ai', '--to', seen], run);
    assert.deepEqual([f.read('b.md'), f.read('c.md')], ['staged\n', 'edited\n']);
    if (run) {
      assert.match(f.layer(['status']), /run on/);
      f.layer(['on', 'ai']);
    } else {
      assert.equal(tip(f), was);
      assert.equal(f.read('a.md'), 'one\n');
      f.layer(['update', 'ai', '--to', seen]);
    }
    assert.deepEqual(['a.md', 'b.md', 'c.md'].map(f.read), ['two\n', 'staged\n', 'edited\n']);
    const { staged, outdated, interrupted } = state(f, 'ai');
    assert.deepEqual([staged.map(file => file.path), outdated, interrupted], [['b.md'], false, false]);
    assert.equal(check(f).update, null);
    assert.deepEqual(readdirSync(join(f.root, '.git')).filter(name => name.startsWith('gitlayer-')), [], 'the next command cleans');
  }));
}

test('check and update tell what the author did since the import, and the layers of the user do not count', { skip: before(38) }, () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': '0\n' } });
  f.layer(['import', other.url, 'ai', 'ai:later']);
  f.layer(['on', 'ai']);
  f.write('mine.md', 'mine\n');
  f.layer(['add', 'ai', 'mine.md']);
  f.layer(['commit', 'ai', '-m', 'Only mine']);
  const titles = ['First', 'Second\nline\n\nAnd the rest', '\u001b[31mred\u202e', 'x'.repeat(200), '', 'Sixth'];
  const shown = ['First', 'Second line', '\ufffd[31mred\ufffd', `${'x'.repeat(100)}...`, '(no message)', 'Sixth'].map(title => `  - ${title}`);
  const commits = titles.map((title, at) => {
    const commit = other.publish({ 'a.md': `${at + 1}\n` }, 'ai', title);
    if (at === 1) f.layer(['update', 'later', '--to', commit]);
    return commit;
  });
  const day = new Date().getFullYear();
  const lines = f.layer(['check']).split('\n');
  const of = (name: string): string[] => lines.slice(lines.findIndex(line => line.startsWith(`${name}: `)));
  assert.match(of('ai')[0] ?? '', new RegExp(`^ai: 6 new commits, the last one on ${day}-\\d\\d-\\d\\d$`));
  assert.deepEqual(of('ai').slice(2, 8), [...shown.slice(1).reverse(), '  and 1 more']);
  // The same branch there, imported at two moments.
  assert.match(of('later')[0] ?? '', /^later: 4 new commits, /);
  assert.deepEqual(of('later').slice(2, 7), [...shown.slice(2).reverse(), '']);
  assert.deepEqual([check(f).update?.commits.map(item => item.commit), check(f).update?.whole], [commits.toReversed(), true]);
  const asked = f.layer(['update', 'ai'], { ok: false }).stdout.split('\n');
  assert.match(asked[0] ?? '', /^ai: 6 new commits, the last one on .* \(commit [0-9a-f]{7}\)$/);
  assert.deepEqual(asked.slice(1, 9), [...shown.toReversed(), '  changed  a.md', 'You also committed changes to mine.md. Git can join both.']);
  f.layer(['update', 'ai', '--to', commits.at(-1) ?? '']);
  assert.match(f.layer(['check']), /^ai: up to date$/m);
}));

test('when the history of the author does not reach the import, only the last commits are told, without a number', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': '0\n' }, tests: { 't.md': '0\n' } });
  f.layer(['import', other.url, 'ai', 'tests']);
  // The author writes the history again.
  const git = (...args: string[]): string => f.git([...WHO, ...args], { cwd: other.folder }).trim();
  const again = git('commit-tree', 'layer/tests^{tree}', '-m', 'All in one');
  git('update-ref', 'refs/heads/layer/ai', again);
  // And sends more than what is asked for.
  let many = git('rev-parse', 'layer/tests');
  for (let at = 1; at <= 60; at++) many = git('commit-tree', 'layer/tests^{tree}', '-p', many, '-m', `Number ${at}`);
  git('update-ref', 'refs/heads/layer/tests', many);
  const said = f.layer(['check']);
  assert.match(said, /^ai: new commits, the last one on .*\n {2}imported .*\n {2}The last ones there:\n {2}- All in one\n/);
  assert.match(said, /\ntests: new commits, the last one on .*\n {2}imported .*\n {2}The last ones there:\n(?: {2}- Number (?:60|59|58|57|56)\n){5}\n/);
  assert.deepEqual([check(f).update?.whole, check(f, 'tests').update?.whole, check(f).update?.commits.length], [false, false, 1]);
  f.layer(['update', 'tests', '--to', many]);
  assert.match(f.layer(['update', 'ai'], { ok: false }).stdout, /\n {2}The last ones there:\n {2}- All in one\n {2}removed {2}a\.md\n {2}added {4}t\.md\n/);
}));

/** A layer as GitLayer 0.2.0 imported it. */
function olderImport(f: Fixture, other: Project): void {
  f.layer(['import', other.url, 'ai']);
  const commit = f.git(['commit-tree', 'layer/ai^{tree}'], { input: 'Import Layer ai\n' }).trim();
  f.git(['update-ref', '-d', 'refs/heads/layer/ai']);
  f.git(['update-ref', '-m', 'git layer import', 'refs/heads/layer/ai', commit]);
}

test('a layer that GitLayer 0.2.0 imported learns its origin once, also when there is nothing new', () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n' } });
  olderImport(f, other);
  assert.match(f.layer(['check']), /^ai: imported without its origin, version 1\.0\.0\n.*\n {2}To say it once: git layer update ai --from <address>\n$/);
  assert.equal(check(f).source, null);
  assert.match(f.layer(['update', 'ai'], { ok: false }).stderr, /git layer update ai --from <address>/);
  f.layer(['on', 'ai']);
  f.write('a.md', 'edited\n');
  assert.equal(f.layer(['update', 'ai', '--from', other.url]), `ai: the files are the same; its origin is now ${other.url}\n`);
  assert.equal(f.read('a.md'), 'edited\n');
  const now = check(f);
  assert.deepEqual([now.source?.address, now.update, now.version], [other.url, null, '1.0.0']);
  other.publish({ 'a.md': 'two\n', 'b.md': 'b\n' });
  assert.equal(check(f).update?.version, '1.0.0');
  // The project moved to another address, and the commit is the one that is known.
  f.layer(['restore', 'ai', 'a.md']);
  f.layer(['update', 'ai', '--to', check(f).update?.commit ?? '']);
  const moved = `${other.url}/`;
  assert.match(f.layer(['update', 'ai', '--from', moved]), /its origin is now/);
  assert.equal(check(f).source?.address, moved);
}));

for (const logged of [true, false]) test(`work put into the import of GitLayer 0.2.0 is not taken for the author's, ${logged ? 'with' : 'without'} the log of the branch`, { skip: logged && before(38) }, () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n', 'b.md': 'b\n' } });
  olderImport(f, other);
  f.layer(['on', 'ai']);
  f.write('a.md', 'one\nmine\n');
  f.layer(['add', 'ai']);
  f.layer(['commit', 'ai', '--amend', '--reset-author', '--no-edit']);
  if (!logged) f.git(['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all']);
  const first = other.publish({ 'b.md': 'new\n' });
  const { stdout, stderr } = f.layer(['update', 'ai', '--from', other.url, '--to', first], { ok: false });
  if (logged) assert.match(stdout, /You also committed changes to a\.md\./);
  else follow(f, stderr, folder => { writeFileSync(join(folder, 'a.md'), 'one\nmine\n'); writeFileSync(join(folder, 'b.md'), 'new\n'); });
  assert.deepEqual([show(f, 'a.md'), f.read('a.md'), f.read('b.md')], ['one\nmine\n', 'one\nmine\n', 'new\n']);
  assert.equal(check(f).update, null);
}));

test('a layer that GitLayer 0.2.0 imported with another name is updated from the name that it has there', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' }, tests: { 't.md': 't\n' } });
  olderImport(f, other);
  f.git(['branch', '-m', 'layer/ai', 'layer/rules']);
  const seen = other.publish({ 'a.md': 'two\n' });
  const { stderr } = f.layer(['update', 'rules', '--from', other.url], { ok: false });
  assert.match(stderr, /has no branch layer\/rules\. It has: ai, tests\n.*git layer update <name there>:rules --from/);
  const shown = f.layer(['update', 'ai:rules', `--from=${other.url}`], { ok: false }).stderr;
  const command = shown.slice(shown.indexOf('git layer ')).trim().split(' ').slice(2).map(arg => arg.replaceAll('"', ''));
  assert.deepEqual(command, ['update', 'ai:rules', '--to', seen, '--from', other.url]);
  f.layer(command);
  assert.equal(show(f, 'a.md', 'rules'), 'two\n');
  assert.equal(check(f, 'rules').source?.branch, 'layer/ai');
}));

test('a layer imported from a folder is updated from the folder, and never says which one it was', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.folder, 'ai']);
  assert.equal(f.layer(['update', 'ai', '--from', other.folder]), 'ai: nothing new\n');
  const seen = other.publish({ 'a.md': 'two\n' });
  assert.match(f.layer(['update', 'ai', '--from', '../templates', '--to', seen]), /ai: updated\n$/);
  assert.equal(show(f, 'a.md'), 'two\n');
  assert.deepEqual([check(f).source, check(f).error], [{ address: null, branch: 'layer/ai', commit: seen }, null]);
  assert.equal(f.git(['log', '--format=%B', 'layer/ai']).includes('templates'), false);
  // With an address that is known, a folder does not take its place.
  f.layer(['update', 'ai', '--from', other.url]);
  f.layer(['update', 'ai', '--from', other.folder, '--to', other.publish({ 'a.md': 'three\n' })]);
  assert.equal(check(f).source?.address, other.url);
}));

test('a commit that the origin does not have any more is refused', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  const [was, seen] = [tip(f), other.publish({ 'a.md': 'two\n' })];
  f.git(['branch', '-f', 'layer/ai', `${seen}~1`], { cwd: other.folder });
  f.git(['reflog', 'expire', '--expire=now', '--all'], { cwd: other.folder });
  f.git(['gc', '-q', '--prune=now'], { cwd: other.folder });
  const left = everything(f);
  const { status, stderr } = f.layer(['update', 'ai', '--to', seen], { ok: false });
  assert.equal(status, 1);
  assert.match(stderr, new RegExp(`does not have the commit ${seen} any more\\. Nothing was changed\\. .*git layer update ai\\n$`));
  assert.deepEqual([tip(f), everything(f)], [was, left]);
  assert.match(f.layer(['update', 'ai', '--to', seen.slice(0, 9)], { ok: false }).stderr, /whole commit/);
}));

test('update refuses a layer that somebody is using as a branch, or that was not imported', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  const seen = other.publish({ 'a.md': 'two\n' });
  const refused = (name: string): string => f.layer(['update', name, '--to', seen], { ok: false }).stderr;
  f.git(['switch', 'layer/ai']);
  assert.match(refused('ai'), /selected as a branch in/);
  f.git(['switch', 'main']);
  f.git(['worktree', 'add', '../linked', 'layer/ai']);
  assert.match(refused('ai'), /selected as a branch in .*linked/);
  f.git(['worktree', 'remove', '../linked']);
  f.layer(['create', 'own']);
  assert.match(refused('own'), /was not imported/);
  assert.match(refused('nothing'), /does not exist/);
  f.layer(['update', 'ai', '--to', seen]);
  assert.equal(show(f, 'a.md'), 'two\n');
}));

test('update and version refuse a layer whose branch a rebase will move, or is selected in a folder that is away', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  const seen = other.publish({ 'b.md': 'b\n' });
  const refused = (said: RegExp): void => {
    const was = tip(f);
    for (const args of [['update', 'ai', '--to', seen], ['version', 'ai', '1.0.0']]) assert.match(f.layer(args, { ok: false }).stderr, said);
    assert.equal(tip(f), was);
  };
  const linked = join(dirname(f.root), 'linked');
  f.git(['worktree', 'add', linked, 'layer/ai']);
  renameSync(linked, `${linked}-away`);
  refused(/selected as a branch in .*linked, which is not there now\. Nothing was changed\. .*git worktree remove ".*linked"\n$/);
  renameSync(`${linked}-away`, linked);
  refused(/selected as a branch in .*linked[.,]/);
  f.git(['commit', '--allow-empty', '-q', '-m', 'Mine'], { cwd: linked });
  f.git(['rebase', '-q', '--force-rebase', '--exec', 'false', 'HEAD~1'], { cwd: linked, ok: false });
  refused(/in the middle of a rebase in .*linked\. Nothing was changed/);
  f.git(['rebase', '--abort'], { cwd: linked });
  rmSync(linked, { recursive: true, force: true });
  f.git(['worktree', 'remove', linked]);
  f.layer(['update', 'ai', '--to', seen]);
  assert.equal(show(f, 'b.md'), 'b\n');
}));

test('an update after a commit that died takes the files too', () => inRepo(f => {
  const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n', 'b.md': 'b\n' } });
  f.layer(['import', other.url, 'ai']);
  f.layer(['on', 'ai']);
  f.write('b.md', 'mine\n');
  f.layer(['add', 'ai']);
  // HEAD is at the branch only during a commit.
  const admin = readFileSync(join(f.root, '.git/layers/ai/.git'), 'utf8').replace('gitdir: ', '').trim();
  writeFileSync(join(admin, 'layer-base'), tip(f));
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/layer/ai\n');
  f.layer(['update', 'ai', '--to', other.publish({ 'a.md': 'two\n' })]);
  assert.deepEqual([f.read('a.md'), f.read('b.md')], ['two\n', 'mine\n']);
  assert.deepEqual(state(f, 'ai').staged.map(file => file.path), ['b.md']);
  f.layer(['commit', 'ai', '-m', 'Mine']);
  assert.deepEqual([show(f, 'a.md'), show(f, 'b.md')], ['two\n', 'mine\n']);
}));

test('the text of another person does not control the terminal or the computer', () => inRepo(f => {
  const other = project(f, { ai: { 'a.md': 'one\n' } });
  f.layer(['import', other.url, 'ai']);
  const git = (args: string[], input = ''): string => f.git([...WHO, ...args], { cwd: other.folder, input }).trim();
  const name = (path: string): void => {
    const tree = git(['mktree', '-z'], `100644 blob ${git(['hash-object', '-w', '--stdin'], 'x\n')}\t${path}\0`);
    git(['update-ref', 'refs/heads/layer/ai', git(['commit-tree', tree, '-p', 'layer/ai'], 'x')]);
  };
  name('red\u009b31m\u202e.md');
  assert.match(f.layer(['update', 'ai'], { ok: false }).stdout, /added {4}red\ufffd31m\ufffd\.md\n/);
  name('red\u001b[31m.md');
  const shown = f.layer(['update', 'ai'], { ok: false });
  assert.equal(`${shown.stdout}${shown.stderr}`.includes('\u001b'), false);
  // On Windows, a recent Git refuses this one.
  assert.match(`${shown.stdout}${shown.stderr}`, /red\ufffd\[31m\.md|invalid path[^]*Nothing was changed\.\n$/);
  // An import commit of another person, in a layer that is shared as a branch.
  const marker = join(dirname(f.root), 'ran').replaceAll('\\', '/');
  const commit = '1'.repeat(40);
  for (const address of [`ext::sh -c "touch ${marker}"`, `-u${marker}`, `file:///${marker}`, '//example.invalid/share']) {
    const forged = f.git(['commit-tree', 'layer/ai^{tree}'], { input: `Import Layer forged\n\nGitLayer-Source: ${address}\nGitLayer-Branch: layer/ai\nGitLayer-Commit: ${commit}\nGitLayer-Tree: ${commit}\n` }).trim();
    f.git(['update-ref', 'refs/heads/layer/forged', forged]);
    assert.deepEqual([check(f, 'forged').source?.address, check(f, 'forged').error], [null, null], address);
  }
  assert.equal(existsSync(marker), false);
}));

test('check gives up on an address that never answers', async () => {
  const f = fixture();
  const open = new Set<Socket>();
  const silent = createServer(socket => { open.add(socket.on('error', () => {}).on('close', () => open.delete(socket))); });
  await new Promise<void>(ready => silent.listen(0, '127.0.0.1', ready));
  try {
    const other = project(f, { ai: { '.gitlayer': about('1.0.0'), 'a.md': 'one\n' } });
    f.layer(['import', other.url, 'ai']);
    other.publish({ 'a.md': 'two\n' });
    const [tree, commit] = [f.git(['rev-parse', 'layer/ai^{tree}']).trim(), '1'.repeat(40)];
    const address = `http://127.0.0.1:${(silent.address() as AddressInfo).port}/x`;
    const slow = f.git(['commit-tree', tree], { input: `Import Layer slow\n\nGitLayer-Source: ${address}\nGitLayer-Branch: layer/slow\nGitLayer-Commit: ${commit}\nGitLayer-Tree: ${tree}\n` }).trim();
    f.git(['update-ref', 'refs/heads/layer/slow', slow]);
    const { layers } = JSON.parse(f.layer(['check', '--json'])) as { layers: Checked[] };
    assert.equal(layers.find(layer => layer.name === 'slow')?.error, 'There was no answer in 20 seconds.');
    assert.notEqual(layers.find(layer => layer.name === 'ai')?.update, null);
    // The program that was waiting ended too.
    for (let i = 0; open.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(open.size, 0);
  } finally { silent.close(); }
  f.cleanup();
});
