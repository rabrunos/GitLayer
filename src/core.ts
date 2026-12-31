import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A layer is always an ordinary branch, `layer/<name>`. While active it has a native worktree
// context (its own HEAD and index) whose files live in the project folder. While inactive it leaves
// no state behind: `git switch`, `git fetch` and `git push` treat it like any other branch.

export type LayerName = string;
export type RepositoryPath = string;
export type GitObjectId = string;

export interface GitResult { code: number; out: string; err: string; bytes: Buffer }
export interface GitOptions {
  cwd?: string | undefined;
  layer?: ActiveLayer | undefined;
  input?: string | undefined;
  allowFailure?: boolean | undefined;
  /** The answer is read by the program, so it cannot be translated. */
  untranslated?: boolean | undefined;
}
/**
 * Entries of `git stash` with the user's edits. `saved`: a copy from before a conflict; the files have them too.
 * `waiting`: they could not be put back and are only there; another `on` tries again.
 */
export interface OnResult { layer: ActiveLayer; saved: string | undefined; waiting: string | undefined }
export interface AddResult { updated: number; added: number }
export interface FileChange { status: string; path: RepositoryPath }
/** `deleted`: the update deleted the file, which stays on disk only because of the user's edits. */
export interface Conflict { path: RepositoryPath; deleted: boolean }
/** `by` says who has the path; null means it is free and another `on` brings the file back. */
export interface HiddenFile {
  path: RepositoryPath;
  by: string | null;
  /** The branch does not have it in a commit yet: it was only staged there, with `git add`. */
  onlyStaged?: true;
}
/** What a branch switch did to an active layer. */
export interface SwitchReport { name: LayerName; branch: string; selected: boolean; hidden: RepositoryPath[]; back: RepositoryPath[] }
export interface LayerStatus {
  name: LayerName;
  active: boolean;
  /** The layer's branch is the one selected in regular Git. */
  selected: boolean;
  /** Exists only on the listed remotes; `on` creates the local branch. */
  remotes: string[];
  /** The branch moved after the layer was activated (fetch, another folder). */
  outdated: boolean;
  /** An on/off was interrupted; running on or off again finishes it. */
  interrupted: boolean;
  /** Files the layer has in the project. */
  files: RepositoryPath[];
  staged: FileChange[];
  /** Includes the files in conflict, with status U. */
  modified: FileChange[];
  /** An update and the user's edits changed the same place; the file holds both versions. */
  conflicts: Conflict[];
  hidden: HiddenFile[];
}
export interface GitLayerStatus { layers: LayerStatus[] }

export interface ActiveLayer {
  name: LayerName;
  stub: string;
  admin: string;
  head: GitObjectId;
  attached: boolean;
  /** Belongs to the current folder, not to another worktree of the user. */
  here: boolean;
  visible: RepositoryPath[];
  hidden: RepositoryPath[];
  /** Staged deletions: the path still belongs to the layer until the commit. */
  removed: RepositoryPath[];
  /** Visible files that Git left unmerged. */
  conflicts: Conflict[];
}

interface Worktree { path: string; head: GitObjectId; branch: string }
interface HeadEvent { commit: GitObjectId; id: string; subject: string }

const gitExe = process.env.GIT_LAYER_GIT || 'git';
const begin = '# >>> gitlayer';
const end = '# <<< gitlayer';
const split = (text: string): string[] => text.split('\0').filter(Boolean);
const folded = process.platform === 'win32' || process.platform === 'darwin';
const fold = (file: string): string => folded ? file.toLowerCase() : file;
const slash = (file: string): string => file.split(path.sep).join('/');
const hook = 'hook.gitlayer';
/**
 * Runs after a switch made by regular Git, while a layer is active. Git calls it with the old commit, the new one
 * and 1 for a branch switch. It stays quiet if GitLayer was moved, and never makes the user's command fail.
 */
const hookCli = slash(fileURLToPath(new URL('./cli.ts', import.meta.url)));
const hookNode = slash(fs.realpathSync(process.execPath));
const quote = (file: string): string => `"${file.replace(/(["$`\\])/g, '\\$1')}"`;
const hookCommand = [
  'test "$1" = "$2"', 'test "$3" = 0', 'test -z "${1##0000000*}"', // same files, not a switch, new worktree
  `test ! -f ${quote(hookCli)}`, `test ! -f ${quote(hookNode)}`, `${quote(hookNode)} ${quote(hookCli)} after-switch`, 'true',
].join(' || ');
const place = (file: string): string => fold(slash(path.resolve(file)));
const exists = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const preview = (files: readonly string[]): string => files.slice(0, 5).join(', ') + (files.length > 5 ? ` and ${files.length - 5} more` : '');
const unresolved = (layer: ActiveLayer): string => `Layer ${layer.name} has files in conflict: ${preview(layer.conflicts.map(item => item.path))}. Run git layer status to see how to finish.`;

function environment(layer: ActiveLayer | undefined, root: string | undefined): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  if (layer) { env.GIT_DIR = layer.admin; env.GIT_WORK_TREE = root; }
  return env;
}

function runGit(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitExe, ['--literal-pathspecs', '-c', `${hook}.enabled=false`, ...args], { cwd, env, windowsHide: true, stdio: 'pipe' });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.stdin.on('error', () => { /* Git may finish without reading all of its input; the exit code decides. */ });
    child.on('error', reject);
    child.on('close', code => {
      const bytes = Buffer.concat(out);
      resolve({ code: code ?? 1, out: bytes.toString('utf8'), err: Buffer.concat(err).toString('utf8').trim(), bytes });
    });
    child.stdin.end(input ?? '');
  });
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Markers of operations this process started. If it ends leaving one, the work is unfinished but nobody is doing it,
 * and the system may give its number to another program. Zeros of the same length never leave the marker half written.
 */
const started = new Set<string>();
process.on('exit', () => {
  for (const marker of started) {
    try {
      const owner = String(process.pid);
      if (!fs.readFileSync(marker, 'utf8').startsWith(`${owner}\n`)) continue;
      const open = fs.openSync(marker, 'r+');
      try { fs.writeSync(open, '0'.repeat(owner.length), 0); } finally { fs.closeSync(open); }
    } catch { /* The operation finished and removed it. */ }
  }
});

interface StashEntry { commit: GitObjectId; subject: string }
interface Paths { conflicts(file: RepositoryPath): boolean }

/** Taken paths, including file × folder conflicts and names that differ only in case on Windows. */
class PathSet implements Paths {
  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();

  constructor(files: Iterable<RepositoryPath> = []) { this.add(files); }
  add(files: Iterable<RepositoryPath>): void {
    for (const file of files) {
      const key = fold(file);
      this.files.add(key);
      for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
        const folder = key.slice(0, i);
        if (this.folders.has(folder)) break;
        this.folders.add(folder);
      }
    }
  }
  conflicts(file: RepositoryPath): boolean {
    const key = fold(file);
    if (this.files.has(key) || this.folders.has(key)) return true;
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) if (this.files.has(key.slice(0, i))) return true;
    return false;
  }
}

export class GitLayer {
  declare private readonly cwd: string;
  declare private root: string;
  /** Where `cwd` is inside `root`, according to Git: `cwd` may be a link or a short Windows name. */
  declare private folder: string;
  declare private gitDir: string;
  declare private commonDir: string;
  /** Branch selected in regular Git, without refs/heads/; empty when HEAD is detached. */
  declare private branch: string;
  declare private tips: Map<LayerName, GitObjectId>;
  declare private remotes: Map<LayerName, string[]>;
  declare private layers: ActiveLayer[];
  declare private main: PathSet;
  declare private events: HeadEvent[];
  declare private readonly readOnly: boolean;
  /** The stash has something, so it may have edits that an update put aside. */
  private stashed = false;
  /** This command tried to put edits back. */
  private putting = false;
  /** What reconciling did, for the report after a switch. */
  private readonly reports: SwitchReport[] = [];
  /** Contexts whose worktree folder the user deleted. */
  private orphans: string[] = [];

  private constructor(cwd: string, readOnly: boolean) { this.cwd = path.resolve(cwd); this.readOnly = readOnly; }

  /**
   * Reads the state straight from Git and reconciles it with what was done outside. With `readOnly` that only
   * affects the answer: nothing is written, so an editor can ask while another command is working.
   */
  static async open(cwd = process.cwd(), readOnly = false): Promise<GitLayer> {
    const core = new GitLayer(cwd, readOnly);
    await core.load();
    await core.reconcile();
    return core;
  }

  private async git(args: readonly string[], { cwd, layer, input, allowFailure = false, untranslated = false }: GitOptions = {}): Promise<GitResult> {
    const env = environment(layer, this.root);
    if (this.readOnly) env.GIT_OPTIONAL_LOCKS = '0';
    if (untranslated) env.LC_ALL = 'C';
    const result = await runGit(args, cwd ?? this.root ?? this.cwd, env, input);
    if (result.code !== 0 && !allowFailure) throw new Error(result.err || `git ${args[0]} exited with code ${result.code}`);
    return result;
  }

  /** Hands the terminal to Git: editor, pager, hooks and signing work as usual. */
  private native(args: readonly string[], layer?: ActiveLayer): Promise<number> {
    const config = ['-c', `${hook}.enabled=false`, ...layer ? ['-c', 'status.showUntrackedFiles=no'] : []];
    return new Promise((resolve, reject) => {
      const child = spawn(gitExe, [...config, ...args], { cwd: this.cwd, env: environment(layer, this.root), stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', code => resolve(code ?? 1));
    });
  }

  private async load(): Promise<void> {
    const at = { cwd: this.cwd };
    const [dirs, refs, trees, log] = await Promise.all([
      this.git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir', '--show-prefix'], at),
      this.git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/layer/', 'refs/remotes/*/layer/**', 'refs/stash'], at),
      this.worktrees(at.cwd),
      this.git(['log', '-g', '-n', '200', '--date=unix', '--format=%H%x09%gd%x09%gs', 'HEAD', '--'], { ...at, allowFailure: true }),
    ]);
    const [root, gitDir, commonDir, prefix = ''] = dirs.out.trim().split(/\r?\n/);
    if (!root || !gitDir || !commonDir) throw new Error('Git did not report the repository folders.');
    this.root = root;
    this.folder = path.join(root, prefix);
    this.gitDir = gitDir;
    this.commonDir = commonDir;
    const selected = trees.get(place(root))?.branch ?? (await this.git(['symbolic-ref', '-q', 'HEAD'], { ...at, allowFailure: true })).out.trim();
    this.branch = selected.replace(/^refs\/heads\//, '');
    this.tips = new Map();
    this.remotes = new Map();
    for (const line of refs.out.split('\n').filter(Boolean)) {
      const oid = line.slice(0, line.indexOf(' '));
      const ref = line.slice(oid.length + 1);
      if (ref === 'refs/stash') this.stashed = true;
      const local = /^refs\/heads\/layer\/(.+)$/.exec(ref);
      const remote = /^refs\/remotes\/([^/]+)\/layer\/(.+)$/.exec(ref);
      if (local?.[1]) this.tips.set(local[1], oid);
      else if (remote?.[1] && remote[2]) this.remotes.set(remote[2], [...this.remotes.get(remote[2]) ?? [], remote[1]]);
    }
    this.events = log.code !== 0 ? [] : log.out.split('\n').filter(Boolean).map(line => {
      const [commit = '', date = '', ...subject] = line.split('\t');
      return { commit, id: `${commit} ${date} ${subject.join(' ')}`, subject: subject.join(' ') };
    });
    const [tracked] = await Promise.all([this.tracked(), this.loadLayers(trees)]);
    this.main = new PathSet(tracked);
  }

  /** Files of the selected branch, including deletions that are staged but not committed. */
  private async tracked(): Promise<RepositoryPath[]> {
    const withHead = await this.git(['ls-files', '-z', '--with-tree=HEAD'], { allowFailure: true });
    return split(withHead.code === 0 ? withHead.out : (await this.git(['ls-files', '-z'])).out);
  }

  private stubs(): { base: string; stub: string }[] {
    const found: { base: string; stub: string }[] = [];
    const walk = (base: string, folder = base): void => {
      if (!fs.existsSync(folder)) return;
      if (fs.existsSync(path.join(folder, '.git'))) { found.push({ base, stub: folder }); return; }
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) walk(base, path.join(folder, entry.name));
    };
    const others = path.join(this.commonDir, 'worktrees');
    walk(path.join(this.commonDir, 'layers'));
    if (fs.existsSync(others)) for (const entry of fs.readdirSync(others)) walk(path.join(others, entry, 'layers'));
    return found;
  }

  private async worktrees(cwd: string): Promise<Map<string, Worktree>> {
    const known = new Map<string, Worktree>();
    for (const record of (await this.git(['worktree', 'list', '--porcelain', '-z'], { cwd })).out.split('\0\0')) {
      const fields = new Map(record.split('\0').filter(Boolean).map(line => [line.split(' ', 1)[0] ?? '', line.slice(line.indexOf(' ') + 1)]));
      const at = fields.get('worktree');
      if (at) known.set(place(at), { path: at, head: fields.get('HEAD') ?? '', branch: fields.get('branch') ?? '' });
    }
    return known;
  }

  private async loadLayers(trees: Map<string, Worktree>): Promise<void> {
    // A context Git does not list yet is being created or removed right now; a read-only query skips it.
    const stubs = this.stubs().filter(({ stub }) => !this.readOnly || trees.has(place(stub)));
    this.layers = [];
    const others = place(path.join(this.commonDir, 'worktrees'));
    this.orphans = [...trees].filter(([key]) => key.startsWith(`${others}/`) && /^[^/]+\/layers\//.test(key.slice(others.length + 1))
      && !fs.existsSync(path.join(others, key.slice(others.length + 1).split('/', 1)[0] ?? ''))).map(([, tree]) => tree.path);
    if (!stubs.length) return;
    let known = trees;
    if (stubs.some(({ stub }) => !known.has(place(stub)))) {
      // The repository folder was moved: Git itself rebuilds the absolute paths.
      await this.git(['worktree', 'repair', ...stubs.map(({ stub }) => stub)]);
      known = await this.worktrees(this.root);
    }
    const own = place(path.join(this.gitDir, 'layers'));
    this.layers = await Promise.all(stubs.map(async ({ base, stub }) => {
      const entry = known.get(place(stub));
      const admin = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(stub, '.git'), 'utf8'))?.[1];
      if (!entry || !admin) throw new Error(`Invalid layer context: ${stub}`);
      const layer: ActiveLayer = {
        name: slash(path.relative(base, stub)), stub, admin, head: entry.head, attached: entry.branch !== '', here: place(base) === own, visible: [], hidden: [], removed: [], conflicts: [],
      };
      await this.readFiles(layer);
      return layer;
    }));
  }

  private async readFiles(layer: ActiveLayer): Promise<void> {
    layer.visible = [];
    layer.hidden = [];
    layer.removed = [];
    layer.conflicts = [];
    const absent = new Set<RepositoryPath>();
    for (const entry of split((await this.git(['ls-files', '-t', '-z', '--with-tree=HEAD'], { layer })).out)) {
      const file = entry.slice(2);
      // S: not on disk (skip-worktree). M: in the commit but gone from the index, or in conflict.
      if (entry[0] === 'S') layer.hidden.push(file);
      else if (entry[0] === 'M') absent.add(file);
      else layer.visible.push(file);
    }
    if (!absent.size) return;
    // One line per version: <mode> <object> <stage>\t<path>. Stage 2 is the updated layer's.
    const unmerged = new Map<RepositoryPath, Conflict>();
    for (const entry of split((await this.git(['ls-files', '-u', '-z'], { layer })).out)) {
      const at = entry.indexOf('\t');
      const file = entry.slice(at + 1);
      unmerged.set(file, { path: file, deleted: entry[at - 1] !== '2' && unmerged.get(file)?.deleted !== false });
    }
    layer.conflicts = [...unmerged.values()];
    layer.visible.push(...unmerged.keys());
    for (const file of unmerged.keys()) absent.delete(file);
    layer.removed = [...absent];
  }

  private file(layer: ActiveLayer, name: 'layer-head' | 'layer-busy' | 'layer-commit'): string { return path.join(layer.admin, name); }
  /** Marker left by an on/off that did not finish; without an index, activation never started writing files. */
  private busy(layer: ActiveLayer): boolean { return fs.existsSync(this.file(layer, 'layer-busy')) || !fs.existsSync(path.join(layer.admin, 'index')); }

  /** Interrupted while updating: the layer's index is whole and the edits are on disk or in the stash. */
  private updating(layer: ActiveLayer): boolean {
    const marker = this.file(layer, 'layer-busy');
    return fs.existsSync(marker) && fs.existsSync(path.join(layer.admin, 'index')) && fs.readFileSync(marker, 'utf8').endsWith('update');
  }

  /** Takes over an interrupted operation: makes sure its process is gone and releases the lock Git left on the layer's index. */
  private begin(layer: ActiveLayer, task = ''): void {
    const marker = this.file(layer, 'layer-busy');
    const owner = fs.existsSync(marker) ? parseInt(fs.readFileSync(marker, 'utf8'), 10) || 0 : undefined;
    if (owner !== undefined && owner !== process.pid) {
      if (owner && running(owner)) throw new Error(`Another operation on ${layer.name} is in progress (process ${owner}). If no other git layer command is running, that number now belongs to another program: close it or restart the computer, then run this again.`);
      fs.rmSync(path.join(layer.admin, 'index.lock'), { force: true });
    }
    fs.writeFileSync(marker, `${process.pid}\n${task}`);
    started.add(marker);
  }

  /**
   * Removes files that an interrupted extraction wrote only in part. It applies only to content that is the
   * exact beginning of the committed version, so nothing that is not already in Git can be deleted.
   */
  private async dropPartial(layer: ActiveLayer, files: readonly RepositoryPath[]): Promise<RepositoryPath[]> {
    const kept: RepositoryPath[] = [];
    for (const file of files) {
      const target = path.join(this.root, file);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      const whole = stat?.isFile() ? (await this.git(['cat-file', '--filters', `HEAD:${file}`], { layer, allowFailure: true })) : undefined;
      if (stat && whole?.code === 0 && stat.size < whole.bytes.length && fs.readFileSync(target).equals(whole.bytes.subarray(0, stat.size))) fs.unlinkSync(target);
      else kept.push(file);
    }
    return kept;
  }
  private seen(layer: ActiveLayer): void { if (!this.readOnly) fs.writeFileSync(this.file(layer, 'layer-head'), this.events[0]?.id ?? ''); }
  private outdated(layer: ActiveLayer): boolean { return this.tips.get(layer.name) !== layer.head; }

  /** Moves of the regular HEAD since GitLayer last looked. */
  private moves(layer: ActiveLayer): HeadEvent[] {
    const file = this.file(layer, 'layer-head');
    const last = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const index = this.events.findIndex(event => event.id === last);
    return index === -1 ? this.events : this.events.slice(0, index);
  }

  /** Regular Git is in charge: adjusts the layers to what `git switch`, `git add` and others did. */
  private async reconcile(): Promise<void> {
    let changed = false;
    if (!this.readOnly) for (const orphan of this.orphans) {
      // Without its folder the context is useless, and it could keep the layer's branch reserved forever.
      await this.git(['worktree', 'remove', '--force', '--force', orphan], { allowFailure: true });
      changed = true;
    }
    for (const layer of this.layers.filter(item => item.here)) {
      if (this.busy(layer)) continue;
      const moves = this.moves(layer);
      if (this.branch === `layer/${layer.name}` || moves.some(move => move.subject.startsWith('checkout: moving from ') && move.subject.endsWith(` to layer/${layer.name}`))) {
        // It was selected as an ordinary branch: its files already belong to regular Git, so it is no longer an active layer.
        await this.forget(layer);
        this.reports.push({ name: layer.name, branch: this.branch, selected: true, hidden: [], back: [] });
        changed = true;
        continue;
      }
      // Git cannot hide a file in conflict; it stays pending until the user resolves it.
      const pending = new Set(layer.conflicts.map(item => item.path));
      const taken = layer.visible.filter(file => !pending.has(file) && this.main.conflicts(file));
      if (taken.length) this.reports.push({ name: layer.name, branch: this.branch, selected: false, hidden: [...taken], back: [] });
      if (moves.length) {
        const missing = split((await this.git(['diff-files', '--name-only', '--diff-filter=D', '-z'], { layer })).out).filter(file => !pending.has(file) && !taken.includes(file));
        if (missing.length) {
          // A visited branch had the same path, and Git took it away when leaving. The user did not delete it.
          const visited = new PathSet();
          for (const commit of [...new Set(moves.map(move => move.commit))].slice(0, 20)) {
            visited.add(split((await this.git(['ls-tree', '-r', '--name-only', '-z', commit], { allowFailure: true })).out));
          }
          taken.push(...missing.filter(file => visited.conflicts(file)));
        }
        this.seen(layer);
      }
      if (taken.length) { await this.hide(layer, taken); changed = true; }
    }
    if (changed) await this.syncExclude();
    if (changed && !this.layers.length) await this.watchSwitches();
  }

  private async hide(layer: ActiveLayer, files: readonly RepositoryPath[]): Promise<void> {
    if (!files.length) return;
    if (!this.readOnly) await this.git(['update-index', '--skip-worktree', '-z', '--stdin'], { layer, input: files.join('\0') + '\0' });
    const gone = new Set(files);
    layer.visible = layer.visible.filter(file => !gone.has(file));
    layer.hidden.push(...files);
  }

  private async show(layer: ActiveLayer, files: readonly RepositoryPath[]): Promise<void> {
    if (!files.length) return;
    await this.git(['update-index', '--no-skip-worktree', '-z', '--stdin'], { layer, input: files.join('\0') + '\0' });
    const back = new Set(files);
    layer.hidden = layer.hidden.filter(file => !back.has(file));
    layer.visible.push(...files);
  }

  /** Keeps out of the regular `git add .` only the paths that active layers have. */
  private async syncExclude(): Promise<void> {
    if (this.readOnly) return;
    const owned = new Set(this.layers.flatMap(layer => [...layer.visible, ...layer.removed]));
    const file = path.join(this.commonDir, 'info', 'exclude');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const start = old.indexOf(begin);
    let user = old;
    if (start !== -1) {
      const stop = old.indexOf(end, start);
      if (stop === -1) throw new Error('Incomplete gitlayer block in info/exclude.');
      user = old.slice(0, start) + old.slice(stop + end.length).replace(/^\r?\n/, '');
    }
    const rules = [...owned].sort().map(item => '/' + item.replace(/([\\*?\[\] #!])/g, '\\$1'));
    const next = rules.length ? `${user}${user && !user.endsWith('\n') ? '\n' : ''}${begin}\n${rules.join('\n')}\n${end}\n` : user;
    if (old !== next) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Replaced in one step: a crash halfway must not take the user's own rules with it.
      const draft = `${file}.layer`;
      fs.writeFileSync(draft, next);
      try { fs.renameSync(draft, file); } catch {
        // On Windows the replacement fails while another program is reading the file.
        fs.copyFileSync(draft, file);
        fs.unlinkSync(draft);
      }
    }
    // Many rules make the regular `git status` slow; Git's own untracked cache avoids checking them again.
    if (rules.length > 1000 && (await this.git(['config', '--get', 'core.untrackedCache'], { allowFailure: true })).code !== 0) {
      await this.git(['config', '--local', 'core.untrackedCache', 'true']);
    }
  }

  /** The hook lives in the repository's configuration only while there is an active layer, in any worktree. */
  private async watchSwitches(): Promise<void> {
    const wanted = this.layers.length > 0;
    const config = path.join(this.commonDir, 'config');
    const text = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
    const present = text.includes('[hook "gitlayer"]');
    if (!present && !wanted) return;
    if (!wanted) { await this.git(['config', '--local', '--remove-section', hook], { allowFailure: true }); return; }
    // Written again when GitLayer or Node.js moved.
    if (present && text.includes(hookCli) && text.includes(hookNode) && text.includes('event = post-checkout')) return;
    // Another command may have the configuration locked. The layer works without the hook, and the next activation tries again.
    await this.git(['config', '--local', `${hook}.command`, hookCommand], { allowFailure: true });
    await this.git(['config', '--local', `${hook}.event`, 'post-checkout'], { allowFailure: true });
  }

  private name(name: string | undefined): LayerName {
    const clean = name?.replace(/^layer\//, '');
    if (!clean) throw new Error('Which layer? Give its name.');
    return clean;
  }
  private active(name: LayerName): ActiveLayer | undefined { return this.layers.find(layer => layer.here && layer.name === name); }
  private requireActive(name: LayerName, allowInterrupted = false): ActiveLayer {
    const layer = this.active(name);
    if (layer) {
      if (this.busy(layer) && !allowInterrupted) throw new Error(`An operation on ${name} was interrupted; run git layer on ${name} or git layer off ${name} again.`);
      return layer;
    }
    if (this.branch === `layer/${name}`) throw new Error(`layer/${name} is the current branch; use regular Git commands.`);
    if (!this.tips.has(name) && !this.remotes.has(name)) throw new Error(`Layer ${name} does not exist.`);
    throw new Error(`Layer ${name} is inactive; run git layer on ${name}.`);
  }
  private requireCurrent(layer: ActiveLayer): void {
    if (!this.tips.has(layer.name)) throw new Error(`Branch layer/${layer.name} no longer exists.`);
    if (this.outdated(layer)) throw new Error(`layer/${layer.name} has new commits; run git layer on ${layer.name} to update its files first.`);
  }

  private async changes(layer: ActiveLayer): Promise<{ staged: FileChange[]; modified: FileChange[] }> {
    const staged: FileChange[] = [];
    const modified: FileChange[] = [];
    for (const entry of split((await this.git(['status', '--porcelain', '--no-renames', '-uno', '-z'], { layer })).out)) {
      const file = entry.slice(3);
      if (/^(?:U.|.U|AA|DD)/.test(entry)) { modified.push({ status: 'U', path: file }); continue; }
      if (entry[0] !== ' ') staged.push({ status: entry[0] ?? '', path: file });
      if (entry[1] !== ' ') modified.push({ status: entry[1] ?? '', path: file });
    }
    return { staged, modified };
  }

  /**
   * With known pending changes the context points at the branch, and Git itself refuses
   * `git switch layer/<name>`. Without them it is detached, and the branch can be selected as usual.
   */
  private async reserve(layer: ActiveLayer, pending: boolean): Promise<void> {
    if (this.readOnly || layer.attached === pending || this.outdated(layer)) return;
    // Only one context can point at the branch: a commit would move the others without touching their files.
    if (pending && this.twins(layer).some(twin => twin.attached)) return;
    if (pending) await this.git(['symbolic-ref', 'HEAD', `refs/heads/layer/${layer.name}`], { layer });
    else await this.git(['update-ref', '--no-deref', 'HEAD', layer.head], { layer });
    layer.attached = pending;
  }

  /** The same layer, active in other worktrees. */
  private twins(layer: ActiveLayer): ActiveLayer[] { return this.layers.filter(item => item !== layer && item.name === layer.name); }

  async create(given: string | undefined): Promise<GitObjectId> {
    const name = this.name(given);
    if (this.tips.has(name)) throw new Error(`Layer ${name} already exists.`);
    if (this.remotes.has(name)) throw new Error(`Layer ${name} already exists on ${this.remotes.get(name)?.join(', ')}; use git layer on ${name}.`);
    const tree = (await this.git(['mktree'])).out.trim();
    const oid = (await this.git(['commit-tree', tree], { input: `Initialize Layer ${name}\n` })).out.trim();
    await this.git(['branch', '--no-track', `layer/${name}`, oid]);
    return oid;
  }

  async on(given: string | undefined): Promise<OnResult> {
    const name = this.name(given);
    if (this.branch === `layer/${name}`) throw new Error(`layer/${name} is the current branch; switch to another one before activating it as a layer.`);
    const current = this.active(name);
    // An update that died may have left the edits in the stash and no other sign.
    const waiting = this.stashed && await this.aside(name) !== undefined;
    if (current) {
      const interrupted = this.busy(current);
      if (interrupted) {
        if (this.updating(current)) this.begin(current, 'update');
        else await this.materialize(current);
      }
      let copy = this.outdated(current) ? await this.update(current) : undefined;
      if (!interrupted) await this.retryHidden(this.active(name) ?? current);
      if (interrupted || waiting) copy = await this.putBack(this.active(name) ?? current) ?? copy;
      await this.watchSwitches();
      return this.finished(this.active(name) ?? current, copy);
    }
    if (!this.tips.has(name)) {
      const remotes = this.remotes.get(name) ?? [];
      if (!remotes.length) throw new Error(`Layer ${name} does not exist.`);
      if (remotes.length > 1) throw new Error(`Layer ${name} exists on ${remotes.join(', ')}; choose one with git branch layer/${name} <remote>/layer/${name}.`);
      await this.git(['branch', '--track', `layer/${name}`, `${remotes[0]}/layer/${name}`]);
      this.tips.set(name, (await this.git(['rev-parse', `refs/heads/layer/${name}`])).out.trim());
    }
    const layer = await this.activate(name);
    return this.finished(layer, waiting ? await this.putBack(layer) : undefined);
  }

  /** Looks for the entries only at the end: their positions change when something else enters the stash. */
  private async finished(layer: ActiveLayer, copy: GitObjectId | undefined): Promise<OnResult> {
    if (!this.putting) return { layer, saved: undefined, waiting: undefined };
    const entries = await this.stash();
    const at = (index: number): string | undefined => index === -1 ? undefined : `stash@{${index}}`;
    return { layer, saved: at(entries.findIndex(entry => entry.commit === copy)), waiting: at(entries.findIndex(entry => this.isAside(entry, layer.name))) };
  }

  private async activate(name: LayerName): Promise<ActiveLayer> {
    const stub = path.join(this.gitDir, 'layers', ...name.split('/'));
    fs.mkdirSync(path.dirname(stub), { recursive: true });
    await this.git(['worktree', 'add', '-q', '-f', '-f', '--detach', '--no-checkout', '--lock', '--reason', `Active layer; use git layer off ${name}`, stub, `refs/heads/layer/${name}`]);
    const admin = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(stub, '.git'), 'utf8'))?.[1];
    if (!admin) throw new Error(`Git did not create the context of layer ${name}.`);
    const layer: ActiveLayer = { name, stub, admin, head: this.tips.get(name) ?? '', attached: false, here: true, visible: [], hidden: [], removed: [], conflicts: [] };
    this.layers.push(layer);
    await this.materialize(layer);
    await this.watchSwitches();
    return layer;
  }

  /** Writes the files without ever overwriting: the selected branch comes first, then the layer activated first. */
  private async materialize(layer: ActiveLayer): Promise<void> {
    const resumed = this.busy(layer) && fs.existsSync(this.file(layer, 'layer-busy'));
    this.begin(layer);
    fs.rmSync(path.join(layer.admin, 'info', 'sparse-checkout'), { force: true });
    const [files] = await Promise.all([this.git(['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { layer }), this.git(['read-tree', 'HEAD'], { layer })]);
    Object.assign(layer, { visible: split(files.out), hidden: [], removed: [], conflicts: [] });
    const taken = this.occupied(layer);
    const blocked = this.blockedFolders(layer.visible);
    await this.hide(layer, layer.visible.filter(file => taken.conflicts(file) || blocked.conflicts(file)));
    // The rules go in before the files: an interruption does not expose them to the regular `git add .`.
    await this.syncExclude();
    const extract = (): Promise<GitResult> => this.git(['-c', 'checkout.workers=8', 'checkout-index', '-a', '-u'], { layer, allowFailure: true });
    const pending = async (): Promise<RepositoryPath[]> => {
      await this.git(['update-index', '-q', '--refresh'], { layer, allowFailure: true });
      return split((await this.git(['diff-files', '--name-only', '-z'], { layer })).out);
    };
    let result = await extract();
    if (result.code !== 0) {
      let different = await pending();
      if (resumed && (await this.dropPartial(layer, different)).length < different.length) {
        result = await extract();
        different = await pending();
      }
      const absent = different.filter(file => !exists(path.join(this.root, file)));
      if (absent.length) throw new Error(`${result.err}\nActivation did not finish; run git layer on ${layer.name} again or use git layer off ${layer.name}.`);
      await this.hide(layer, different);
      await this.syncExclude();
    }
    this.seen(layer);
    fs.rmSync(this.file(layer, 'layer-busy'), { force: true });
  }

  private occupied(layer: ActiveLayer): Paths {
    const others = new PathSet(this.layers.filter(item => item !== layer && item.here).flatMap(item => [...item.visible, ...item.removed]));
    return { conflicts: file => this.main.conflicts(file) || others.conflicts(file) };
  }

  /** A file or link of the user where the layer has a folder; Git would abort the whole extraction. */
  private blockedFolders(files: readonly RepositoryPath[]): PathSet {
    const folders = new Set<string>();
    for (const file of files) for (let i = file.lastIndexOf('/'); i > 0 && !folders.has(file.slice(0, i)); i = file.lastIndexOf('/', i - 1)) folders.add(file.slice(0, i));
    return new PathSet([...folders].filter(folder => {
      const stat = fs.lstatSync(path.join(this.root, folder), { throwIfNoEntry: false });
      return stat !== undefined && !stat.isDirectory();
    }));
  }

  /** Brings back hidden files whose path is free, or whose place has a file with the same content. */
  private async retryHidden(layer: ActiveLayer): Promise<RepositoryPath[]> {
    if (!layer.hidden.length) return [];
    const taken = this.occupied(layer);
    const blocked = this.blockedFolders(layer.hidden);
    const open = layer.hidden.filter(file => !taken.conflicts(file) && !blocked.conflicts(file));
    const same = await this.sameContent(layer, open.filter(file => exists(path.join(this.root, file))));
    const free = open.filter(file => same.has(file) || !exists(path.join(this.root, file)));
    if (!free.length) return [];
    await this.show(layer, free);
    await this.syncExclude();
    const absent = free.filter(file => !same.has(file));
    if (absent.length) await this.git(['checkout-index', '-u', '-z', '--stdin'], { layer, input: absent.join('\0') + '\0' });
    if (same.size) await this.git(['update-index', '-q', '--refresh'], { layer, allowFailure: true });
    return free;
  }

  /** Git computes the object each file would become; no content is compared here. */
  private async sameContent(layer: ActiveLayer, files: readonly RepositoryPath[]): Promise<Set<RepositoryPath>> {
    const candidates = files.filter(file => !file.includes('\n') && fs.lstatSync(path.join(this.root, file)).isFile());
    if (!candidates.length) return new Set();
    const [index, disk] = await Promise.all([
      this.git(['ls-files', '-s', '-z'], { layer }),
      this.git(['hash-object', '--stdin-paths'], { input: candidates.join('\n') + '\n', allowFailure: true }),
    ]);
    if (disk.code !== 0) return new Set();
    // <mode> <object> <stage>\t<path>
    const wanted = new Map(split(index.out).map(entry => [entry.slice(entry.indexOf('\t') + 1), entry.split(' ', 2)[1]]));
    const found = disk.out.trim().split('\n');
    return new Set(candidates.filter((file, at) => wanted.get(file) === found[at]));
  }

  /** After a switch made by regular Git: hides what the new branch has, brings back what it does not, and reports. */
  async afterSwitch(): Promise<SwitchReport[]> {
    for (const layer of this.layers.filter(item => item.here && !this.busy(item))) {
      const back = await this.retryHidden(layer);
      if (back.length) this.reports.push({ name: layer.name, branch: this.branch, selected: false, hidden: [], back });
    }
    if (!this.layers.length) await this.watchSwitches();
    return this.reports;
  }

  /** The branch moved (fetch, another folder): Git takes the files to the new commit and keeps compatible edits. */
  private async update(layer: ActiveLayer, stashed = false): Promise<string | undefined> {
    const tip = this.tips.get(layer.name);
    if (!tip) throw new Error(`Branch layer/${layer.name} no longer exists.`);
    const moved = await this.git(['checkout', '-q', '--detach', '--no-overwrite-ignore', tip], { layer, allowFailure: true });
    if (moved.code === 0) {
      layer.head = tip;
      layer.attached = false;
      await this.readFiles(layer);
      await this.syncExclude();
      return undefined;
    }
    if (layer.conflicts.length) throw new Error(unresolved(layer));
    const { staged, modified } = await this.changes(layer);
    if (staged.length || modified.length) {
      if (stashed) throw new Error(moved.err);
      return this.updateUnderEdits(layer);
    }
    await this.remove(layer, 'on');
    await this.activate(layer.name);
    return undefined;
  }

  /**
   * The new commit changes files the user is editing. The edits wait in a native stash, so an interruption
   * cannot lose them, and Git merges them back.
   */
  private async updateUnderEdits(layer: ActiveLayer): Promise<string | undefined> {
    this.begin(layer, 'update');
    const push = await this.git(['stash', 'push', '-q', '-m', this.asideName(layer.name)], { layer, allowFailure: true });
    if (push.code !== 0) {
      // Git may have failed after putting the edits aside; then the marker stays, and another `on` gives them back.
      if (!await this.aside(layer.name)) fs.rmSync(this.file(layer, 'layer-busy'), { force: true });
      throw new Error(push.err || `The update of ${layer.name} was interrupted; run git layer on ${layer.name} again.`);
    }
    const edits = await this.aside(layer.name);
    try { await this.update(layer, true); } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nYour edits are in git stash; run git layer on ${layer.name} again to put them back.`);
    }
    return this.putBack(this.requireActive(layer.name, true), edits);
  }

  /** Entries of the stash, the most recent first. The position is not asked for: %gd depends on the user's date format. */
  private async stash(): Promise<StashEntry[]> {
    return split((await this.git(['stash', 'list', '-z', '--encoding=UTF-8', '--format=%H %gs'])).out).map(line => ({ commit: line.split(' ', 1)[0] ?? '', subject: line.slice(line.indexOf(' ') + 1) }));
  }

  /** Name of the entry while an update is working. Every worktree shares the stash, so a linked one says which it is. */
  private asideName(name: LayerName): string {
    const own = slash(path.relative(this.commonDir, this.gitDir));
    return `your edits to layer/${name}${own ? ` in ${own}` : ''}, waiting for the update`;
  }
  private isAside(entry: StashEntry, name: LayerName): boolean { return entry.subject.endsWith(`: ${this.asideName(name)}`); }

  /** The edits an unfinished update put aside. */
  private async aside(name: LayerName): Promise<GitObjectId | undefined> { return (await this.stash()).find(entry => this.isAside(entry, name))?.commit; }

  /**
   * Takes one entry out of the stash. Git only drops by position, and another terminal may use git stash in
   * between: when the entry that left was another one, it goes back.
   */
  private async dropStash(commit: GitObjectId): Promise<void> {
    for (;;) {
      const at = (await this.stash()).findIndex(entry => entry.commit === commit);
      if (at === -1) return;
      const dropped = /\(([0-9a-f]{40,64})\)/.exec((await this.git(['stash', 'drop', `stash@{${at}}`], { untranslated: true })).out)?.[1];
      if (!dropped || dropped === commit) continue;
      const subject = (await this.git(['log', '-1', '--format=%s', dropped])).out.trim();
      const stored = await this.git(['stash', 'store', '-q', '-m', subject, dropped], { allowFailure: true });
      if (stored.code !== 0) throw new Error(`${stored.err}\nAn entry of your git stash left it by mistake. To bring it back: git stash store -m "from git layer" ${dropped}`);
    }
  }

  /**
   * Merges back the edits an update put aside. In a conflict the file gets both versions, and a copy of the edits
   * stays in the stash under another name; the answer is its commit. When Git cannot even try, they keep waiting.
   */
  private async putBack(layer: ActiveLayer, put?: GitObjectId): Promise<GitObjectId | undefined> {
    this.putting = true;
    this.begin(layer, 'update');
    let copy: GitObjectId | undefined;
    const edits = put ?? await this.aside(layer.name);
    if (edits && !await this.inTheWay(layer, edits)) {
      const applied = await this.git(['stash', 'apply', '-q', edits], { layer, allowFailure: true });
      await this.readFiles(layer);
      // Stored before the original leaves, with a commit of its own: Git does not store the same one twice.
      if (applied.code !== 0 && layer.conflicts.length) copy = await this.copyStash(edits, `copy of your edits to layer/${layer.name} from before an update`);
      if (applied.code === 0 || copy) await this.dropStash(edits);
    }
    await this.readFiles(layer);
    await this.syncExclude();
    fs.rmSync(this.file(layer, 'layer-busy'), { force: true });
    await this.reserve(layer, edits !== undefined);
    return copy;
  }

  /** Git does not merge over a conflict, and would replace an ignored file that the user wrote where the edits go. */
  private async inTheWay(layer: ActiveLayer, edits: GitObjectId): Promise<boolean> {
    if (layer.conflicts.length) return true;
    const visible = new Set(layer.visible);
    return split((await this.git(['diff', '--name-only', '--no-renames', '-z', `${edits}^1`, edits])).out).some(file => !visible.has(file) && exists(path.join(this.root, file)));
  }

  private async copyStash(commit: GitObjectId, message: string): Promise<GitObjectId> {
    const [tree = '', ...parents] = (await this.git(['log', '-1', '--format=%T %P', commit])).out.trim().split(' ');
    // Like git stash, it does not require the user's name to be configured.
    const copy = (await this.git(['-c', 'user.name=git stash', '-c', 'user.email=git@stash', 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent])], { input: `${message}\n` })).out.trim();
    await this.git(['stash', 'store', '-q', '-m', message, copy]);
    return copy;
  }

  async off(given: string | undefined): Promise<void> {
    const name = this.name(given);
    const layer = this.active(name);
    if (this.stashed && !(layer && this.updating(layer)) && await this.aside(name)) throw new Error(`Edits of yours to ${name}, from an update that did not finish, are in git stash. Run git layer on ${name} to put them back, or take them out with git stash drop if you no longer want them.`);
    if (!layer) {
      if (!this.tips.has(name)) throw new Error(`Layer ${name} does not exist.`);
      return;
    }
    if (this.updating(layer)) throw new Error(`An update of ${name} was interrupted; run git layer on ${name} to finish it.`);
    const resumed = this.busy(layer);
    if (resumed) this.begin(layer);
    const { staged, modified } = await this.changes(layer);
    // After an interruption, missing or partial files are expected; edited content still blocks.
    const pending = resumed
      ? await this.dropPartial(layer, modified.filter(item => item.status !== 'D').map(item => item.path))
      : [...staged, ...modified].map(item => item.path);
    if (pending.length && resumed) throw new Error(`An operation on ${name} was interrupted and some files differ from the commit: ${preview(pending)}. Run git layer on ${name}; they will be kept.`);
    if (pending.length) {
      await this.reserve(layer, true);
      if (layer.conflicts.length) throw new Error(unresolved(layer));
      throw new Error(`Layer ${name} has uncommitted changes: ${preview([...new Set(pending)])}. Commit them or discard them with git layer restore ${name} --staged --worktree <paths>.`);
    }
    await this.remove(layer);
  }

  /** `again` is the command that finishes the job if this one fails. */
  private async remove(layer: ActiveLayer, again: 'on' | 'off' = 'off'): Promise<void> {
    this.begin(layer);
    fs.mkdirSync(path.join(layer.admin, 'info'), { recursive: true });
    fs.writeFileSync(path.join(layer.admin, 'info', 'sparse-checkout'), '!/*\n');
    // Git checks each file before removing it; hidden ones are not the layer's on disk and stay untouched.
    const result = await this.git(['-c', 'core.sparseCheckout=true', '-c', 'core.sparseCheckoutCone=false', '-c', 'sparse.expectFilesOutsideOfPatterns=true', 'sparse-checkout', 'reapply'], { layer });
    if (result.err) throw new Error(`${result.err}\nLayer ${layer.name} was not fully deactivated; run git layer ${again} ${layer.name} again.`);
    await this.forget(layer);
    await this.syncExclude();
  }

  /** Drops only the layer's context. The branch, its commits and the files on disk do not change. */
  private async forget(layer: ActiveLayer): Promise<void> {
    if (!this.readOnly) await this.git(['worktree', 'remove', '--force', '--force', layer.stub]);
    this.layers = this.layers.filter(item => item !== layer);
    if (!this.readOnly) await this.watchSwitches();
  }

  async add(given: string | undefined, paths: readonly string[], force = false): Promise<AddResult> {
    const layer = this.requireActive(this.name(given));
    this.requireCurrent(layer);
    const wanted = paths.length ? paths : ['.'];
    const inside = (file: string): string | undefined => {
      const relative = slash(path.relative(this.root, file));
      return relative === '..' || relative.startsWith('../') || path.isAbsolute(relative) ? undefined : relative;
    };
    const scopes = wanted.map(item => {
      const scope = (path.isAbsolute(item) ? inside(item) : undefined) ?? inside(path.resolve(this.folder, path.relative(this.cwd, path.resolve(this.cwd, item))));
      if (scope === undefined) throw new Error(`Path outside the repository: ${item}`);
      return scope;
    });
    const at = { cwd: this.cwd };
    const [changed, removed, untracked] = await Promise.all([
      this.git(['diff-files', '--name-only', '-z', '--', ...wanted], { ...at, layer }),
      this.git(['diff-index', '--cached', '--name-only', '--diff-filter=D', '-z', 'HEAD', '--', ...wanted], { ...at, layer }),
      this.git(['ls-files', '--others', ...(force ? [] : ['--exclude-standard']), '--full-name', '-z', '--', ...wanted], at),
    ]);
    const others = new PathSet(this.layers.filter(item => item !== layer && item.here).flatMap(item => [...item.visible, ...item.removed]));
    const mine = new PathSet([...layer.visible, ...layer.removed]);
    // Git lists a file in conflict more than once.
    const own = [...new Set([...split(changed.out), ...split(removed.out).filter(file => exists(path.join(this.root, file)))])];
    // A path ending in a slash is another Git repository inside this one; it does not belong to the layer.
    const free = split(untracked.out).filter(file => !file.endsWith('/') && !this.main.conflicts(file) && !others.conflicts(file) && !mine.conflicts(file));
    const selected = [...own, ...free];
    scopes.forEach((scope, index) => this.explain(layer, wanted[index] ?? scope, scope, selected, others));
    if (!selected.length) return { updated: 0, added: 0 };
    const hidden = new Set(layer.hidden);
    await this.show(layer, free.filter(file => hidden.has(file)));
    // Many files go into one packfile instead of one loose object each.
    await this.git([...(selected.length > 100 ? ['-c', 'core.bigFileThreshold=1'] : []), 'add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { layer, input: selected.join('\0') + '\0' });
    const [staged] = await Promise.all([this.git(['diff-index', '--cached', '--quiet', 'HEAD'], { layer, allowFailure: true }), this.readFiles(layer)]);
    await this.syncExclude();
    if (staged.code !== 0) await this.reserve(layer, true);
    return { updated: own.length, added: free.length };
  }

  /** As in Git, a requested path that cannot be added is an error, and nothing is staged. */
  private explain(layer: ActiveLayer, given: string, scope: RepositoryPath, selected: readonly RepositoryPath[], others: PathSet): void {
    const inside = (file: RepositoryPath): boolean => !scope || fold(file) === fold(scope) || fold(file).startsWith(fold(scope) + '/');
    if (selected.some(inside) || [...layer.visible, ...layer.removed].some(inside)) return;
    const stat = fs.lstatSync(path.join(this.root, scope), { throwIfNoEntry: false });
    if (!stat) throw new Error(`Path '${given}' does not exist.`);
    if (stat.isDirectory()) return;
    if (this.main.conflicts(scope)) throw new Error(`'${given}' belongs to ${this.branch ? `branch ${this.branch}` : 'the current commit'}. To move it, use git rm --cached and commit that first.`);
    if (others.conflicts(scope)) throw new Error(`'${given}' belongs to another active layer.`);
    throw new Error(`'${given}' is ignored by Git's rules; use git layer add -f ${layer.name} to include it.`);
  }

  /** Native `git commit` on the layer's branch: takes Git's options and runs hooks, signing and the editor. */
  async commit(given: string | undefined, args: readonly string[]): Promise<number> {
    const layer = this.requireActive(this.name(given));
    this.requireCurrent(layer);
    // Written before looking at the others: of two commits at the same time, at least one sees the other and stops.
    const marker = this.file(layer, 'layer-commit');
    fs.writeFileSync(marker, `${process.pid}\n`);
    try { return await this.commitAlone(layer, args); } finally { fs.rmSync(marker, { force: true }); }
  }

  private async commitAlone(layer: ActiveLayer, args: readonly string[]): Promise<number> {
    for (const twin of this.twins(layer)) {
      const other = this.file(twin, 'layer-commit');
      if (fs.existsSync(other) && running(parseInt(fs.readFileSync(other, 'utf8'), 10))) throw new Error(`Layer ${layer.name} is being committed in another worktree; try again when that finishes.`);
    }
    // A commit that has just finished there may be newer than what this command read.
    const tip = (await this.git(['rev-parse', `refs/heads/layer/${layer.name}`])).out.trim();
    this.tips.set(layer.name, tip);
    this.requireCurrent(layer);
    for (const twin of this.twins(layer)) {
      const head = await this.git(['symbolic-ref', '-q', 'HEAD'], { layer: twin, allowFailure: true });
      if (head.code === 0) await this.git(['update-ref', '--no-deref', 'HEAD', tip], { layer: twin });
      twin.attached = false;
    }
    await this.reserve(layer, true);
    const code = await this.native(['commit', ...args], layer);
    await this.refresh(layer);
    if (code !== 0 && layer.conflicts.length) throw new Error(unresolved(layer));
    return code;
  }

  async diff(given: string | undefined, args: readonly string[]): Promise<number> {
    return this.native(['diff', ...args], this.requireActive(this.name(given), true));
  }

  async restore(given: string | undefined, args: readonly string[]): Promise<number> {
    const layer = this.requireActive(this.name(given));
    const code = await this.native(['restore', ...args], layer);
    await this.refresh(layer);
    return code;
  }

  async log(given: string | undefined, args: readonly string[]): Promise<number> {
    return this.native(['log', `refs/heads/layer/${this.name(given)}`, ...args]);
  }

  private async refresh(layer: ActiveLayer): Promise<void> {
    const [head, { staged, modified }] = await Promise.all([this.git(['rev-parse', 'HEAD'], { layer }), this.changes(layer), this.readFiles(layer)]);
    if (layer.attached) {
      layer.head = head.out.trim();
      this.tips.set(layer.name, layer.head);
    }
    await this.syncExclude();
    await this.reserve(layer, staged.length + modified.length > 0);
  }

  async status(): Promise<GitLayerStatus> {
    const names = [...new Set([...this.tips.keys(), ...this.remotes.keys(), ...this.layers.filter(layer => layer.here).map(layer => layer.name)])].sort();
    let added: Promise<Set<RepositoryPath>> | undefined;
    const onlyStaged = (): Promise<Set<RepositoryPath>> => added ??= this.git(['diff-index', '--cached', '--name-only', '--diff-filter=A', '-z', 'HEAD'], { allowFailure: true }).then(result => new Set(split(result.out)));
    return { layers: await Promise.all(names.map(async (name): Promise<LayerStatus> => {
      const layer = this.active(name);
      const base = { name, active: layer !== undefined, selected: this.branch === `layer/${name}`, remotes: this.tips.has(name) || layer ? [] : this.remotes.get(name) ?? [] };
      if (!layer) return { ...base, outdated: false, interrupted: false, files: [], staged: [], modified: [], conflicts: [], hidden: [] };
      const interrupted = this.busy(layer);
      const { staged, modified } = await this.changes(layer);
      if (!interrupted) await this.reserve(layer, staged.length + modified.length > 0);
      // In a read-only query, a file that has just become hidden is not marked in the index yet.
      const hidden = new Set(layer.hidden);
      const addedToMain = layer.hidden.some(file => this.main.conflicts(file)) ? await onlyStaged() : new Set<RepositoryPath>();
      return { ...base, outdated: this.outdated(layer), interrupted, files: layer.visible, staged, modified: modified.filter(item => !hidden.has(item.path)), conflicts: layer.conflicts, hidden: layer.hidden.map(file => ({ path: file, by: this.occupant(layer, file), ...addedToMain.has(file) ? { onlyStaged: true as const } : {} })) };
    })) };
  }

  private occupant(layer: ActiveLayer, file: RepositoryPath): string | null {
    if (this.main.conflicts(file)) return this.branch || 'HEAD';
    const other = this.layers.find(item => item !== layer && item.here && new PathSet([...item.visible, ...item.removed]).conflicts(file));
    if (other) return `layer/${other.name}`;
    return exists(path.join(this.root, file)) || this.blockedFolders([file]).conflicts(file) ? 'untracked file' : null;
  }
}
