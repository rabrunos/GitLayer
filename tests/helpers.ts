import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The folder of the program under test. */
export const program = join(projectRoot, 'target/release');
export const gitExe = process.env.GIT_LAYER_GIT || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : 'git');
const [, major, minor] = /(\d+)\.(\d+)/.exec(spawnSync(gitExe, ['version'], { encoding: 'utf8', windowsHide: true }).stdout) ?? [];
/** For `skip`: the Git under test is older than 2.<minor>, which has something that the test uses. */
export const before = (wanted: number): string | false => Number(major) === 2 && Number(minor) < wanted && `needs Git 2.${wanted}`;
/** The first Git that reads hooks from its configuration. Without it, GitLayer only knows of a switch in its next command. */
export const hooks = 54;

/** The disk of the tests does not tell `a` from `A`, as on Windows. */
export const oneCase = ((): boolean => {
  const folder = mkdtempSync(join(tmpdir(), 'gitlayer-case-'));
  const same = existsSync(join(dirname(folder), basename(folder).toUpperCase()));
  rmSync(folder, { recursive: true });
  return same;
})();

/** The answer of `git layer status --json`. */
export interface GitLayerStatus { layers: LayerStatus[] }
export interface LayerStatus {
  name: string;
  active: boolean;
  selected: boolean;
  remotes: string[];
  outdated: boolean;
  interrupted: boolean;
  inStash: boolean;
  files: string[];
  staged: FileChange[];
  modified: FileChange[];
  conflicts: { path: string; deleted: boolean }[];
  hidden: { path: string; by: string | null; onlyStaged?: true }[];
}
export interface FileChange { status: string; path: string }

export interface FixtureCommandOptions {
  cwd?: string;
  input?: string;
  ok?: boolean;
}

export interface FixtureCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface FixtureCommand {
  (args: string[], options: FixtureCommandOptions & { ok: false }): FixtureCommandResult;
  (args: string[], options?: FixtureCommandOptions & { ok?: true }): string;
}

export interface Fixture {
  root: string;
  env: NodeJS.ProcessEnv;
  git: FixtureCommand;
  layer: FixtureCommand;
  write(path: string, text: string): void;
  read(path: string): string;
  files(ref: string): string[];
  head(): string;
  mainIndex(): Buffer;
  cleanup(): void;
}

// Every write and removal belongs to a newly created fixture; no user repository is opened.
export function fixture(): Fixture {
  const container = mkdtempSync(join(tmpdir(), 'gitlayer-test-'));
  const token = randomUUID();
  writeFileSync(join(container, '.fixture-owner'), token);
  const root = join(container, 'repo');
  const home = join(container, 'home');
  mkdirSync(root);
  mkdirSync(home);
  mkdirSync(join(home, 'hooks'));
  writeFileSync(join(home, 'gitconfig'), '');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) || /^(HOME|USERPROFILE|XDG_CONFIG_HOME|PATH)$/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    PATH: program + delimiter + (process.env.PATH || process.env.Path || ''),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'false',
    GIT_LAYER_GIT: gitExe,
  });
  function git(args: string[], options: FixtureCommandOptions & { ok: false }): FixtureCommandResult;
  function git(args: string[], options?: FixtureCommandOptions & { ok?: true }): string;
  function git(args: string[], options: FixtureCommandOptions = {}): string | FixtureCommandResult {
    const result = spawnSync(gitExe, args, {
      cwd: options.cwd || root, env, input: options.input,
      encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const output = { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
    if (options.ok === false) return output;
    assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${output.stdout}\n${output.stderr}`);
    return output.stdout;
  }
  function layer(args: string[], options: FixtureCommandOptions & { ok: false }): FixtureCommandResult;
  function layer(args: string[], options?: FixtureCommandOptions & { ok?: true }): string;
  function layer(args: string[], options: FixtureCommandOptions = {}): string | FixtureCommandResult {
    if (options.ok === false) return git(['layer', ...args], { ...options, ok: false });
    return git(['layer', ...args], { ...options, ok: true });
  }
  function write(path: string, text: string): void {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const result: Fixture = {
    root, env, git,
    layer,
    write,
    read: path => readFileSync(join(root, path), 'utf8'),
    files: ref => git(['ls-tree', '-r', '--name-only', '-z', ref]).split('\0').filter(Boolean).sort(),
    head: () => git(['rev-parse', 'HEAD']).trim(),
    mainIndex: () => readFileSync(join(root, '.git', 'index')),
    cleanup() {
      assert.equal(dirname(container), resolve(tmpdir()));
      assert.equal(readFileSync(join(container, '.fixture-owner'), 'utf8'), token);
      rmSync(container, { recursive: true, force: true });
    },
  };
  git(['init', '-b', 'main']);
  for (const [key, value] of Object.entries({
    'user.name': 'GitLayer Lab', 'user.email': 'lab@example.invalid',
    'core.autocrlf': 'false', ...process.platform === 'win32' ? { 'core.filemode': 'false' } : {},
    'core.hooksPath': join(home, 'hooks'), 'credential.helper': '', 'commit.gpgsign': 'false',
  })) git(['config', '--local', key, value]);
  write('app/base.txt', 'application baseline\n');
  git(['add', '.']);
  git(['commit', '-m', 'Application baseline']);
  return result;
}

export function inRepo(run: (f: Fixture) => void): void {
  const f = fixture();
  try { run(f); }
  catch (error) { console.error(`Fixture retained for inspection: ${f.root}`); throw error; }
  f.cleanup();
}
export function state(f: Fixture, name: string): LayerStatus {
  // The CLI serializes the typed Core status; functional assertions below check its contents.
  const { layers } = JSON.parse(f.layer(['status', '--json'])) as GitLayerStatus;
  const item = layers.find(layer => layer.name === name);
  assert.ok(item, `Layer ${name} appears in status`);
  return item;
}
export const paths = (entries: Pick<FileChange, 'path'>[]): string[] => entries.map(entry => entry.path).sort();
export function snapshot(f: Fixture) {
  return { head: f.head(), branch: f.git(['symbolic-ref', 'HEAD']).trim(), index: f.mainIndex() };
}
export function unchangedMain(f: Fixture, before: ReturnType<typeof snapshot>): void {
  assert.equal(f.head(), before.head);
  assert.equal(f.git(['symbolic-ref', 'HEAD']).trim(), before.branch);
  assert.deepEqual(f.mainIndex(), before.index, 'Layer commands preserve bytes of the main index');
}
export function seed(f: Fixture, name: string, files: Record<string, string>): void {
  f.layer(['create', name]);
  f.layer(['on', name]);
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.layer(['add', name, ...Object.keys(files)]);
  f.layer(['commit', name, '-m', `Initial ${name} files`]);
}
/** A branch with its own version of these files; the selected branch does not change. */
export function branch(f: Fixture, name: string, files: Record<string, string>): void {
  f.git(['switch', '-c', name]);
  for (const [path, text] of Object.entries(files)) f.write(path, text);
  f.git(['add', '.']);
  f.git(['commit', '-m', name]);
  f.git(['switch', 'main']);
}
/** Commits to a layer from another worktree, as another person would. */
export function elsewhere(f: Fixture, name: string, files: Record<string, string>): void {
  const tree = join(dirname(f.root), `other-${name}`);
  f.git(['worktree', 'add', tree, `layer/${name}`]);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(tree, path), text);
  f.git(['add', '--sparse', '.'], { cwd: tree });
  f.git(['commit', '-m', 'from elsewhere'], { cwd: tree });
  f.git(['worktree', 'remove', tree]);
}
/** Another repository, with a layer for each name. Every layer has two commits, and only the files of the last one. */
export function otherRepository(f: Fixture, layers: Record<string, Record<string, string>>, format = 'sha1', name = 'elsewhere'): string {
  const other = join(dirname(f.root), name);
  const git = (args: string[], input?: string): string => f.git(['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid', ...args], { cwd: other, input });
  f.git(['init', '-b', 'main', `--object-format=${format}`, other]);
  git(['commit', '--allow-empty', '-m', 'Start']);
  for (const [layer, files] of Object.entries(layers)) {
    git(['switch', '--orphan', `layer/${layer}`]);
    writeFileSync(join(other, 'old.txt'), 'only in the history\n');
    git(['add', '.']);
    git(['commit', '-m', 'Old version']);
    git(['rm', '-q', 'old.txt']);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(other, path)), { recursive: true });
      writeFileSync(join(other, path), text);
      git(['add', '--', path]);
    }
    git(['commit', '--allow-empty', '-m', 'New version']);
  }
  git(['switch', 'main']);
  return other;
}
/** Another person's commit to a layer that is in use, as `git pull origin layer/ai:layer/ai` brings it. `git fetch` refuses to.
 *  A path without text is deleted. */
export function pull(f: Fixture, files: Record<string, string | null>): void {
  const tree = join(dirname(f.root), 'colleague');
  f.git(['worktree', 'add', '--detach', tree, 'layer/ai']);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) f.git(['rm', '-q', path], { cwd: tree });
    else {
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      writeFileSync(join(tree, path), text);
    }
  }
  // The rules of the layer that is on also count in this folder.
  const written = Object.keys(files).filter(path => files[path] !== null);
  if (written.length) f.git(['add', '-f', '--', ...written], { cwd: tree });
  f.git(['commit', '-m', 'colleague'], { cwd: tree });
  f.git(['update-ref', 'refs/heads/layer/ai', f.git(['rev-parse', 'HEAD'], { cwd: tree }).trim()]);
  f.git(['worktree', 'remove', tree]);
}
/** Runs a command of GitLayer with this script in the place of Git. */
function through(f: Fixture, cmd: string[], sh: string[], args: string[]): FixtureCommandResult {
  const windows = process.platform === 'win32';
  const script = join(dirname(f.root), 'home', windows ? 'stop.cmd' : 'stop.sh');
  writeFileSync(script, windows ? ['@echo off', ...cmd, ''].join('\r\n') : ['#!/bin/sh', ...sh, ''].join('\n'), { mode: 0o755 });
  f.env.GIT_LAYER_GIT = script;
  const result = f.layer(args, { ok: false });
  f.env.GIT_LAYER_GIT = gitExe;
  return result;
}
/** Runs a command that dies when it is about to call this command of Git. */
export function stopAt(f: Fixture, place: string, args: string[]): void {
  const { status, stderr } = through(f,
    [`echo %* | findstr /C:"${place}" >nul && exit /b 1`, `"${gitExe}" %*`],
    [`case "$*" in *"${place}"*) exit 1;; esac`, `exec "${gitExe}" "$@"`], args);
  assert.equal(status, 1, `${args.join(' ')} should have stopped at ${place}: ${stderr}`);
}
/** Runs a command that dies right after this command of Git ends or, when it does not `run`, right before. */
export function stopAfter(f: Fixture, place: string, args: string[], run = true): void {
  const mark = join(dirname(f.root), 'home/stopped');
  const dead = { cmd: `if exist "${mark}" exit /b 3`, sh: `[ -e "${mark}" ] && exit 3` };
  const { status, stderr } = through(f,
    [dead.cmd, `echo %* | findstr /C:"${place}" >nul && type nul > "${mark}"`, ...run ? [] : [dead.cmd], `"${gitExe}" %*`],
    [dead.sh, `case "$*" in *"${place}"*) : > "${mark}";; esac`, ...run ? [] : [dead.sh], `exec "${gitExe}" "$@"`], args);
  assert.ok(existsSync(mark), `${args.join(' ')} should have called ${place}`);
  rmSync(mark);
  assert.equal(status, 1, `${args.join(' ')} should have stopped ${run ? 'after' : 'before'} ${place}: ${stderr}`);
}
/** Runs a command while another terminal uses Git: it does so right before this command of Git, or right `after` it. */
export function meanwhile(f: Fixture, place: string, other: string, args: string[], after = false): FixtureCommandResult {
  // Git may be working for the layer then, and the other terminal is not.
  const own = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];
  return through(f,
    [
      `echo %* | findstr /C:"${place}" >nul || goto run`, ...after ? [`"${gitExe}" %*`, 'if errorlevel 1 exit /b 1'] : [],
      'setlocal', ...own.map(name => `set ${name}=`), `set GIT_LAYER_GIT=${gitExe}`, `"${gitExe}" -C "${f.root}" ${other} >nul 2>nul <nul`, 'endlocal',
      ...after ? ['exit /b 0'] : [], ':run', `"${gitExe}" %*`,
    ],
    [
      `case "$*" in *"${place}"*) ${after ? `"${gitExe}" "$@" || exit 1; ` : ''}env ${own.map(name => `-u ${name}`).join(' ')} GIT_LAYER_GIT="${gitExe}" "${gitExe}" -C "${f.root}" ${other} >/dev/null 2>&1 </dev/null; ${after ? 'exit 0' : ''};; esac`,
      `exec "${gitExe}" "$@"`,
    ], args);
}
export const rules = (f: Fixture): string[] => readFileSync(join(f.root, '.git/info/exclude'), 'utf8').split('\n').filter(line => line.startsWith('/'));
