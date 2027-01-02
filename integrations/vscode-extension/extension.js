// Three jobs: show in the explorer which files belong to a layer, choose the active layers, and bring the updates of imported ones.
// All the work is done by `git layer`. JavaScript because VS Code loads the folder without a build.
const vscode = require('vscode');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { paint, nearest } = require('./colors');

/**
 * @typedef {{ status: string, path: string }} Change
 * @typedef {{ name: string, active: boolean, selected: boolean, remotes: string[], interrupted: boolean, files: string[], staged: Change[], modified: Change[], hidden: { path: string }[] }} Layer
 * @typedef {{ layer: string, status: string }} Owned
 * @typedef {{ layers: Set<string>, changed: Set<string>, statuses: Set<string> }} Folder
 * @typedef {{ uri: vscode.Uri, status: number }} GitChange
 * @typedef {{ HEAD?: { commit?: string }, indexChanges: GitChange[], workingTreeChanges: GitChange[], mergeChanges: GitChange[], untrackedChanges?: GitChange[], onDidChange: vscode.Event<void> }} GitState
 * @typedef {{ commit: string, version: string | null, commits?: { title: string }[], whole?: boolean }} News
 * @typedef {{ name: string, version: string | null, update: News | null, error: string | null }} Checked
 * @typedef {{ version: string | null, update: { commit: string, version: string | null, files: Change[], yours: string[], joins: boolean, conflicts: string[], diff: string } | null }} Plan
 * @typedef {{ repository: Repository, name: string, commit: string, text: string }} Shown
 */

const exe = process.platform === 'win32' ? 'git-layer.exe' : 'git-layer';
// The program that comes inside the packaged extension. In a clone of the repository there is none, but there can be a build.
const brought = path.join(__dirname, 'bin', exe);
const built = path.join(__dirname, '..', '..', 'target', 'release', exe);
/** How to run `git layer`: the program, and what comes before the other arguments. @type {[string, string[]]} */
let program = ['git', ['layer']];
// The mark comes before the letter, as in `❐M`: after it, VS Code puts one right against the other.
const symbol = '❐';
/** What happened to a file of a layer: its letter and color in the explorer, as in the Git extension. The first ones matter more to a folder. @type {Record<string, [string, string, string]>} */
const looks = {
  U: ['conflict', '!', 'gitDecoration.conflictingResourceForeground'],
  M: ['modified', 'M', 'gitDecoration.modifiedResourceForeground'],
  T: ['type changed', 'T', 'gitDecoration.modifiedResourceForeground'],
  A: ['new, staged', 'A', 'gitDecoration.addedResourceForeground'],
  D: ['deleted', 'D', 'gitDecoration.deletedResourceForeground'],
};
/** In the Git extension: INDEX_DELETED and DELETED, which do not mark the folder. */
const gone = [2, 6];
/** @param {string} file */
const key = file => process.platform === 'linux' ? path.normalize(file) : path.normalize(file).toLowerCase();

/** Every folder between a file and the project, which has no mark of its own. @param {string} root @param {string} file */
const above = (root, file) => {
  const folders = [];
  for (let folder = path.dirname(file); folder.length > root.length; folder = path.dirname(folder)) folders.push(folder);
  return folders;
};
/** @param {Set<string>} one @param {Set<string>} other */
const same = (one, other) => one.size === other.size && [...one].every(item => other.has(item));

/**
 * The layers that the remote has, from what Git already knows, without the network. They are the ones that GitHub shows.
 * @param {string} refs
 */
const published = refs => {
  /** @type {Map<string, string[]>} */
  const remotes = new Map();
  for (const ref of refs.split('\n').filter(Boolean)) {
    const [remote = '', ...name] = ref.slice('refs/remotes/'.length).split('/layer/');
    remotes.set(remote, [...remotes.get(remote) ?? [], name.join('/layer/')]);
  }
  return remotes.get('origin') ?? [...remotes.values()][0] ?? [];
};

const day = 24 * 60 * 60 * 1000;
/** What is new in a layer. An older `git layer` does not tell the commits. @param {string | null} old @param {News} news */
const novelty = (old, { version, commits = [], whole }) =>
  (!whole || !commits.length ? 'new commits' : commits.length === 1 ? '1 new commit' : `${commits.length} new commits`)
  + (old === version ? '' : ` (${old ?? 'no version'} → ${version ?? 'no version'})`);
/** What the author wrote in each commit, the last one first. In a message of VS Code, `[text](address)` is a link, and this is the text of another person. @param {News} news */
const titles = ({ commits = [] }) => commits.map(({ title }) => title.replace(/\p{C}/gu, '').replaceAll('[', '(').replaceAll(']', ')').slice(0, 100) || '(no message)');
/** @param {unknown} error */
const reason = error => {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes("'layer' is not a git command") ? 'git layer is not installed. See https://github.com/rabrunos/GitLayer#install' : text;
};

/** @param {string} command @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} [env] @returns {Promise<string>} */
const run = (command, args, cwd, env) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd, env, windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (error, out, err) => {
    if (error) reject(new Error(err.trim().replace(/^git-layer: /, '') || error.message));
    else resolve(out);
  });
});
/** @param {string} root @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const layerWith = (root, args, env) => run(program[0], [...program[1], '--cwd', root, ...args], root, env);
/** @param {string} root @param {...string} args */
const layerCommand = (root, ...args) => layerWith(root, args);

/**
 * Puts the program that came with the extension in this folder. Git's hook keeps the path of the program while a layer is on, and
 * the folder of the extension has another name in each version.
 * @param {string} home
 */
const settle = async home => {
  const place = path.join(home, exe);
  const content = await fs.promises.readFile(brought);
  if (await fs.promises.readFile(place).then(old => old.equals(content), () => false)) return place;
  await fs.promises.mkdir(home, { recursive: true });
  const next = `${place}.${process.pid}.new`;
  await fs.promises.writeFile(next, content, { mode: 0o755 });
  // Windows does not replace a program that is running, but lets it have another name.
  await fs.promises.rename(place, `${place}.${Date.now()}.old`).catch(() => {});
  await fs.promises.rename(next, place);
  for (const old of await fs.promises.readdir(home)) if (old.endsWith('.old')) await fs.promises.rm(path.join(home, old)).catch(() => {});
  return place;
};

/** Chooses the `git layer` to use. The one that the user installed comes before the one of the extension. @param {vscode.ExtensionContext} context */
const choose = async context => {
  const terminals = context.environmentVariableCollection;
  const installed = await run('git', ['layer', 'version'], __dirname).then(text => text.startsWith('GitLayer '), () => false);
  if (installed || !fs.existsSync(brought)) {
    if (!fs.existsSync(brought) && fs.existsSync(built)) program = [built, []];
    terminals.clear();
    return;
  }
  const home = path.join(context.globalStorageUri.fsPath, 'bin');
  // Only the terminals of VS Code. At the end, so that one that the user installs later comes first.
  terminals.description = 'Makes git layer work in these terminals.';
  terminals.append('PATH', path.delimiter + home);
  try { program = [await settle(home), []]; } catch (error) {
    console.error('GitLayer:', error);
    program = [[path.join(home, exe), brought].find(fs.existsSync) ?? brought, []];
  }
};

class Repository {
  /**
   * @param {string} root
   * @param {string} git the program
   * @param {GitState} state what the Git extension knows
   * @param {(moved: boolean) => void} changed `moved`: some file entered or left a layer
   */
  constructor(root, git, state, changed) {
    this.root = root;
    this.git = git;
    this.state = state;
    this.changed = changed;
    /** @type {Layer[]} */
    this.layers = [];
    /** @type {Map<string, Owned>} */
    this.files = new Map();
    /** The folders with something from layers. @type {Map<string, Folder>} */
    this.folders = new Map();
    /** @type {Map<string, vscode.ThemeColor>} */
    this.colors = new Map();
    /** The folders where the branch has files, in the commit that was read. @type {Set<string>} */
    this.shared = new Set();
    /** @type {string | undefined} */
    this.commit = undefined;
    /** The folders with changes of the branch. @type {Set<string>} */
    this.touched = new Set();
    /** @type {vscode.Disposable[]} */
    this.disposables = [];
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    /** The read that is running. @type {Promise<void> | undefined} */
    this.reading = undefined;
    this.again = false;
    this.error = '';
  }

  async start() {
    const gitDir = (await run(this.git, ['rev-parse', '--path-format=absolute', '--git-common-dir'], this.root)).trim();
    // Only what can change a layer: its context, the rules, the selected branch and the layer/* branches.
    this.watch(gitDir, '{HEAD,packed-refs,info/exclude,worktrees/**,refs/heads/layer/**,refs/remotes/*/layer/**}', () => true);
    this.watch(this.root, '**', file => this.files.has(key(file)));
    this.disposables.push(this.state.onDidChange(() => this.follow()));
    await Promise.all([this.refresh(), this.follow()]);
  }

  /** What the Git extension knows: the commit, which has the folders of the branch, and the changes, which it marks by itself. */
  async follow() {
    const { HEAD, indexChanges, workingTreeChanges, mergeChanges, untrackedChanges = [] } = this.state;
    const changes = [...indexChanges, ...workingTreeChanges, ...mergeChanges, ...untrackedChanges].filter(change => !gone.includes(change.status));
    const touched = new Set(changes.flatMap(change => above(this.root, key(change.uri.fsPath))));
    const moved = !same(touched, this.touched);
    this.touched = touched;
    const commit = HEAD?.commit;
    if (commit !== this.commit) {
      this.commit = commit;
      const folders = commit ? await run(this.git, ['ls-tree', '-r', '-d', '-z', '--name-only', commit], this.root).catch(() => '') : '';
      if (this.commit !== commit) return; // another one came in the meantime
      this.shared = new Set(folders.split('\0').filter(Boolean).map(folder => key(path.join(this.root, folder))));
    } else if (!moved) return;
    this.changed(false);
  }

  /** @param {string} folder @param {string} glob @param {(file: string) => boolean} matters */
  watch(folder, glob, matters) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(folder), glob));
    /** @param {vscode.Uri} uri */
    const react = uri => { if (matters(uri.fsPath)) this.schedule(); };
    this.disposables.push(watcher, watcher.onDidChange(react), watcher.onDidCreate(react), watcher.onDidDelete(react));
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 300);
  }

  /** Reads the layers. During a read, it waits for that one, and another comes after it. */
  refresh() {
    if (this.reading) this.again = true;
    else this.reading = this.read().finally(() => {
      this.reading = undefined;
      if (this.again) { this.again = false; this.schedule(); }
    });
    return this.reading;
  }

  async read() {
    try {
      // --read-only: a background query never gets in the way of a command in the terminal.
      const [answer, refs] = await Promise.all([
        layerCommand(this.root, 'status', '--json', '--read-only'),
        run(this.git, ['for-each-ref', '--format=%(refname)', 'refs/remotes/*/layer/**'], this.root),
      ]);
      const { layers } = /** @type {{ layers: Layer[] }} */ (JSON.parse(answer));
      // An on or off is in progress: keep what is on screen; its end triggers another read.
      this.error = '';
      if (!layers.some(layer => layer.interrupted)) {
        const before = this.files;
        this.layers = layers;
        this.files = new Map();
        for (const layer of layers) {
          for (const file of layer.files) this.files.set(key(path.join(this.root, file)), { layer: layer.name, status: '' });
          for (const change of [...layer.staged, ...layer.modified]) this.files.set(key(path.join(this.root, change.path)), { layer: layer.name, status: change.status });
        }
        this.folders = new Map();
        for (const [file, { layer, status }] of this.files) {
          for (const folder of above(this.root, file)) {
            const found = this.folders.get(folder) ?? { layers: new Set(), changed: new Set(), statuses: new Set() };
            found.layers.add(layer);
            if (status) { found.changed.add(layer); found.statuses.add(status); }
            this.folders.set(folder, found);
          }
        }
        // The published layers choose first, so that a layer that only exists here never changes the color another one has on GitHub.
        const known = published(refs);
        const colors = paint(known, layers.map(layer => layer.name).filter(name => !known.includes(name)));
        this.colors = new Map([...colors].map(([name, color]) => [name, new vscode.ThemeColor(nearest(color))]));
        this.changed(before.size !== this.files.size || [...this.files.keys()].some(file => !before.has(file)));
      }
    } catch (error) {
      this.error = reason(error);
      console.error('GitLayer:', error);
    }
  }

  /** The mark of a file or folder in the explorer. @param {string} place */
  mark(place) {
    const colored = vscode.workspace.getConfiguration('gitlayer').get('colors', false);
    const file = this.files.get(place);
    if (file) {
      // Without a color, the file would have the gray of the ignored ones.
      const [label, letter, color] = looks[file.status] ?? ['', '', 'foreground'];
      return new vscode.FileDecoration(symbol + letter, `Layer ${file.layer}${label && ` (${label})`}`, colored ? this.colors.get(file.layer) : new vscode.ThemeColor(color));
    }
    const folder = this.folders.get(place);
    if (!folder) return undefined;
    // With changes of the branch inside, the dot and the color are Git's. A mark here would take its color away.
    const touched = this.touched.has(place);
    if (touched && vscode.workspace.getConfiguration('git').get('decorations.enabled', true)) return undefined;
    const shared = touched || this.shared.has(place);
    const layers = [...folder.layers];
    const changed = [...folder.changed];
    // More than one layer has no color, because it would be the one of only one of them.
    const [only, another] = changed.length ? changed : layers;
    const text = `${layers.length > 1 ? 'Layers' : 'Layer'} ${layers.join(', ')}${shared ? ' and files of the branch' : ''}${changed.length ? ` (changes in ${changed.join(', ')})` : ''}`;
    const status = Object.keys(looks).find(letter => folder.statuses.has(letter));
    const own = only && !another ? this.colors.get(only) : undefined;
    const usual = status ? new vscode.ThemeColor(looks[status]?.[2] ?? 'foreground') : undefined;
    return new vscode.FileDecoration(symbol + (changed.length ? '●' : shared ? '+' : ''), text, colored ? own : usual);
  }

  dispose() {
    clearTimeout(this.timer);
    for (const item of this.disposables) item.dispose();
  }
}

/** @param {vscode.ExtensionContext} context */
async function activate(context) {
  const git = vscode.extensions.getExtension('vscode.git')?.exports?.getAPI(1);
  if (!git) return;
  const ready = choose(context);
  /** @type {Map<string, Repository>} */
  const repositories = new Map();
  /** The changes that are open, by address. @type {Map<string, Shown>} */
  const shown = new Map();
  const decorations = new vscode.EventEmitter();
  const button = vscode.window.createStatusBarItem('gitlayer.layers', vscode.StatusBarAlignment.Left, 99);
  button.name = 'GitLayer';
  button.command = 'gitlayer.select';

  /** The repository of the open file or, without one, the first. */
  const current = () => {
    const file = vscode.window.activeTextEditor?.document.uri;
    const root = file && git.getRepository(file)?.rootUri.fsPath;
    return (root && repositories.get(key(root))) || [...repositories.values()][0];
  };
  const show = () => {
    const repository = current();
    if (!repository?.layers.length) { button.hide(); return; }
    const active = repository.layers.filter(layer => layer.active).map(layer => layer.name);
    button.text = `$(layers) ${active.join(', ') || 'Layers'}`;
    button.tooltip = active.length ? `Active layers: ${active.join(', ')}` : 'No active layers';
    button.show();
  };
  const changed = () => { decorations.fire(undefined); show(); };

  /** @param {{ rootUri: vscode.Uri, state: GitState }} opened */
  const open = opened => {
    const root = opened.rootUri.fsPath;
    if (repositories.has(key(root))) return;
    const repository = new Repository(root, git.git.path, opened.state, moved => {
      changed();
      // The Git extension does not notice changes in info/exclude and would keep showing the file as untracked.
      if (moved) git.getRepository(opened.rootUri)?.status();
    });
    repositories.set(key(root), repository);
    ready.then(() => repository.start()).then(() => daily(repository)).catch(error => console.error('GitLayer:', error));
  };
  /** @param {{ rootUri: vscode.Uri }} closed */
  const close = closed => {
    const root = key(closed.rootUri.fsPath);
    repositories.get(root)?.dispose();
    repositories.delete(root);
    changed();
  };

  const select = async () => {
    const repository = current();
    if (!repository) { vscode.window.showInformationMessage('No Git repository is open.'); return; }
    await ready;
    await repository.refresh();
    if (repository.error) { vscode.window.showErrorMessage(`GitLayer: ${repository.error}`); return; }
    const choices = repository.layers.filter(layer => !layer.selected).map(layer => ({
      label: layer.name,
      description: layer.remotes.length ? `on ${layer.remotes.join(', ')}` : layer.modified.length + layer.staged.length ? 'uncommitted changes' : '',
      picked: layer.active,
      active: layer.active,
    }));
    if (!choices.length) { vscode.window.showInformationMessage('This repository has no layers. Create one with: git layer create <name>'); return; }
    const picked = await vscode.window.showQuickPick(choices, { canPickMany: true, title: 'Active layers', placeHolder: 'Check the layers to keep in the project' });
    if (!picked) return;
    const names = new Set(picked.map(choice => choice.label));
    const steps = [
      ...choices.filter(choice => choice.active && !names.has(choice.label)).map(choice => ['off', choice.label]),
      ...choices.filter(choice => !choice.active && names.has(choice.label)).map(choice => ['on', choice.label]),
    ];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'GitLayer' }, async progress => {
      for (const [command = '', name = ''] of steps) {
        progress.report({ message: `${command} ${name}` });
        try { await layerCommand(repository.root, command, name); } catch (error) { vscode.window.showErrorMessage(`GitLayer: ${reason(error)}`); }
      }
    });
    await repository.refresh();
  };

  /** Brings exactly what the diff shows. @param {vscode.Uri | undefined} uri */
  const update = async uri => {
    const seen = uri && shown.get(uri.toString());
    if (!seen) return;
    const { repository, name, commit } = seen;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `GitLayer: updating ${name}` }, async () => {
      try {
        const said = await layerCommand(repository.root, 'update', name, '--to', commit);
        vscode.window.showInformationMessage(`GitLayer: ${said.trim().split('\n').at(-1)}`);
      } catch (error) { vscode.window.showErrorMessage(`GitLayer: ${reason(error)}`); }
    });
    const open = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
    await vscode.window.tabGroups.close(open);
    await repository.refresh();
  };

  /** Shows what an update changes. Nothing is changed until the user presses Update. @param {Repository} repository @param {string} name @param {News} news */
  const review = async (repository, name, news) => {
    /** @type {Plan} */
    let plan;
    try {
      plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `GitLayer: reading the changes of ${name}` },
        async () => JSON.parse(await layerCommand(repository.root, 'update', name, '--diff', '--json')));
    } catch (error) { vscode.window.showErrorMessage(`GitLayer: ${reason(error)}`); return; }
    if (!plan.update) { vscode.window.showInformationMessage(`GitLayer: layer ${name} has nothing new.`); return; }
    const { commit, version, files, yours, joins, conflicts, diff } = plan.update;
    // The author can have published something else since the check.
    const told = news.commit === commit ? news : { commit, version };
    const change = novelty(plan.version, told);
    if (!joins) {
      const why = conflicts.length ? `you and the author changed the same place of ${conflicts.join(', ')}` : 'you also committed changes to it';
      vscode.window.showWarningMessage(`GitLayer: layer ${name} has an update (${change}), but ${why}. For the steps to join both, run this in a terminal: git layer update ${name}`);
    }
    // The commit tells two updates of the same layer apart.
    const uri = vscode.Uri.from({ scheme: 'gitlayer', path: `/${name}.diff`, query: new URLSearchParams({ root: repository.root, commit }).toString() });
    const wrote = titles(told).map(title => `  ${title}\n`).join('');
    const text = wrote && `${told.whole ? change : 'The last commits'} in layer ${name}:\n\n${wrote}\n`;
    shown.set(uri.toString(), { repository, name, commit, text: text + diff });
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    if (!joins) return;
    const stays = yours.length ? ' What you committed to the layer stays.' : '';
    const answer = await vscode.window.showInformationMessage(`Layer ${name}: ${change}, ${files.length} ${files.length === 1 ? 'file' : 'files'}.${stays} Read the changes before you update.`, 'Update');
    if (answer) await update(uri);
  };

  /**
   * Asks where the imported layers came from if there is something new. `asked`: by the user, who then gets an answer in any case.
   * @param {Repository} repository @param {boolean} asked
   */
  const check = async (repository, asked) => {
    const place = `updates:${key(repository.root)}`;
    const { told } = context.globalState.get(place, { told: /** @type {Record<string, string>} */ ({}) });
    await ready;
    /** @type {Checked[]} */
    let layers;
    try {
      // Without the user, only the addresses that protect what travels.
      const env = asked ? undefined : { ...process.env, GIT_ALLOW_PROTOCOL: 'https:ssh' };
      layers = JSON.parse(await layerWith(repository.root, ['check', '--json'], env)).layers;
    } catch (error) {
      const old = reason(error).startsWith('Unknown command');
      if (asked) vscode.window.showErrorMessage(`GitLayer: ${old ? 'this version of git layer does not check for updates. Install a newer one.' : reason(error)}`);
      else console.error('GitLayer:', error);
      layers = [];
      if (asked) return;
    }
    // One notice for each version, or for each commit when the version is the same.
    /** @param {Checked} layer */
    const news = ({ version, update }) => update ? update.version !== version && update.version || update.commit : '';
    const found = layers.filter(layer => layer.update && (asked || told[layer.name] !== news(layer)));
    await context.globalState.update(place, { date: Date.now(), told: { ...told, ...Object.fromEntries(found.map(layer => [layer.name, news(layer)])) } });
    const failed = layers.filter(layer => layer.error);
    if (asked && failed.length) vscode.window.showWarningMessage(`GitLayer: could not check ${failed.map(layer => `${layer.name} (${layer.error})`).join(', ')}`);
    const [first] = found;
    if (!first) {
      if (asked && !failed.length) vscode.window.showInformationMessage(layers.length ? 'GitLayer: no updates for the imported layers.' : 'GitLayer: this repository has no imported layers.');
      return;
    }
    const [last] = first.update ? titles(first.update) : [];
    const message = found.length === 1
      ? `Layer ${first.name} has ${first.update ? novelty(first.version, first.update) : ''}.${last ? ` The last one: ${last}` : ''}`
      : `These layers have updates: ${found.map(layer => layer.name).join(', ')}.`;
    if (!await vscode.window.showInformationMessage(message, 'Show Changes')) return;
    const picked = found.length === 1 ? first : (await vscode.window.showQuickPick(
      found.map(layer => ({ label: layer.name, description: layer.update ? novelty(layer.version, layer.update) : '', detail: layer.update ? titles(layer.update)[0] : '', layer })),
      { title: 'Layers with updates', placeHolder: 'Choose one to see its changes' },
    ))?.layer;
    if (picked?.update) await review(repository, picked.name, picked.update);
  };
  /** @param {Repository} repository */
  const daily = async repository => {
    const { date } = context.globalState.get(`updates:${key(repository.root)}`, { date: 0 });
    const wanted = vscode.workspace.getConfiguration('gitlayer').get('checkForUpdates', true);
    if (wanted && repository.layers.length && Date.now() - date >= day) await check(repository, false);
  };
  // VS Code can stay open for days.
  const clock = setInterval(() => { for (const repository of repositories.values()) daily(repository).catch(error => console.error('GitLayer:', error)); }, day / 24);

  context.subscriptions.push(
    decorations, button, { dispose: () => clearInterval(clock) },
    vscode.commands.registerCommand('gitlayer.select', select),
    vscode.commands.registerCommand('gitlayer.update', update),
    vscode.commands.registerCommand('gitlayer.checkUpdates', () => {
      const repository = current();
      if (repository) return check(repository, true);
      vscode.window.showInformationMessage('No Git repository is open.');
    }),
    vscode.workspace.registerTextDocumentContentProvider('gitlayer', {
      provideTextDocumentContent: uri => shown.get(uri.toString())?.text ?? 'These changes are not here any more. To see them again, run GitLayer: Check for Layer Updates.\n',
    }),
    vscode.workspace.onDidCloseTextDocument(document => shown.delete(document.uri.toString())),
    // Registered after the Git extension, it takes priority over the "ignored" grey that one gives these files.
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decorations.event,
      provideFileDecoration(uri) {
        if (uri.scheme !== 'file') return undefined;
        const file = key(uri.fsPath);
        for (const repository of repositories.values()) {
          const made = repository.mark(file);
          if (made) return made;
        }
        return undefined;
      },
    }),
    git.onDidOpenRepository(open),
    git.onDidCloseRepository(close),
    vscode.window.onDidChangeActiveTextEditor(show),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('gitlayer.colors') || event.affectsConfiguration('git.decorations')) decorations.fire(undefined);
    }),
    { dispose: () => { for (const repository of repositories.values()) repository.dispose(); } },
  );
  for (const repository of git.repositories) open(repository);
}

module.exports = { activate };
