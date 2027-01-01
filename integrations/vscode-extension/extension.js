// Three jobs: show in the explorer which files belong to a layer, choose the active layers, and bring the updates of imported ones.
// All the work is done by `git layer`. JavaScript because VS Code loads the folder without a build.
const vscode = require('vscode');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * @typedef {{ status: string, path: string }} Change
 * @typedef {{ name: string, active: boolean, selected: boolean, remotes: string[], interrupted: boolean, files: string[], staged: Change[], modified: Change[], hidden: { path: string }[] }} Layer
 * @typedef {{ layer: string, status: string }} Owned
 * @typedef {{ name: string, version: string | null, update: { commit: string, version: string | null } | null, error: string | null }} Checked
 * @typedef {{ version: string | null, update: { commit: string, version: string | null, files: Change[], yours: string[], joins: boolean, conflicts: string[], diff: string } | null }} Plan
 * @typedef {{ repository: Repository, name: string, commit: string, text: string }} Shown
 */

const exe = process.platform === 'win32' ? 'git-layer.exe' : 'git-layer';
// The program that comes inside the packaged extension. In a clone of the repository there is none, but there can be a build.
const brought = path.join(__dirname, 'bin', exe);
const built = path.join(__dirname, '..', '..', 'target', 'release', exe);
/** How to run `git layer`: the program, and what comes before the other arguments. @type {[string, string[]]} */
let program = ['git', ['layer']];
const symbol = '⧉';
/** @type {Record<string, [string, string]>} */
const looks = {
  M: ['modified', 'gitDecoration.modifiedResourceForeground'],
  A: ['new, staged', 'gitDecoration.addedResourceForeground'],
  D: ['deleted', 'gitDecoration.deletedResourceForeground'],
};
/** @param {string} file */
const key = file => process.platform === 'linux' ? path.normalize(file) : path.normalize(file).toLowerCase();

const day = 24 * 60 * 60 * 1000;
/** @param {string | null} old @param {string | null} next */
const versions = (old, next) => old === next ? old ? `new commits, still version ${old}` : 'new commits' : `${old ?? 'no version'} → ${next ?? 'no version'}`;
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
  /** @param {string} root @param {(moved: boolean) => void} changed `moved`: some file entered or left a layer */
  constructor(root, changed) {
    this.root = root;
    this.changed = changed;
    /** @type {Layer[]} */
    this.layers = [];
    /** @type {Map<string, Owned>} */
    this.files = new Map();
    /** @type {vscode.Disposable[]} */
    this.disposables = [];
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    /** The read that is running. @type {Promise<void> | undefined} */
    this.reading = undefined;
    this.again = false;
    this.error = '';
  }

  /** @param {string} gitPath */
  async start(gitPath) {
    const gitDir = (await run(gitPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], this.root)).trim();
    // Only what can change a layer: its context, the rules, the selected branch and the layer/* branches.
    this.watch(gitDir, '{HEAD,packed-refs,info/exclude,worktrees/**,refs/heads/layer/**,refs/remotes/*/layer/**}', () => true);
    this.watch(this.root, '**', file => this.files.has(key(file)));
    await this.refresh();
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
      const { layers } = /** @type {{ layers: Layer[] }} */ (JSON.parse(await layerCommand(this.root, 'status', '--json', '--read-only')));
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
        this.changed(before.size !== this.files.size || [...this.files.keys()].some(file => !before.has(file)));
      }
    } catch (error) {
      this.error = reason(error);
      console.error('GitLayer:', error);
    }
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

  /** @param {{ rootUri: vscode.Uri }} opened */
  const open = opened => {
    const root = opened.rootUri.fsPath;
    if (repositories.has(key(root))) return;
    const repository = new Repository(root, moved => {
      changed();
      // The Git extension does not notice changes in info/exclude and would keep showing the file as untracked.
      if (moved) git.getRepository(opened.rootUri)?.status();
    });
    repositories.set(key(root), repository);
    ready.then(() => repository.start(git.git.path)).then(() => daily(repository)).catch(error => console.error('GitLayer:', error));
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

  /** Shows what an update changes. Nothing is changed until the user presses Update. @param {Repository} repository @param {string} name */
  const review = async (repository, name) => {
    /** @type {Plan} */
    let plan;
    try {
      plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `GitLayer: reading the changes of ${name}` },
        async () => JSON.parse(await layerCommand(repository.root, 'update', name, '--diff', '--json')));
    } catch (error) { vscode.window.showErrorMessage(`GitLayer: ${reason(error)}`); return; }
    if (!plan.update) { vscode.window.showInformationMessage(`GitLayer: layer ${name} has nothing new.`); return; }
    const { commit, version, files, yours, joins, conflicts, diff } = plan.update;
    const change = versions(plan.version, version);
    if (!joins) {
      const why = conflicts.length ? `you and the author changed the same place of ${conflicts.join(', ')}` : 'you also committed changes to it';
      vscode.window.showWarningMessage(`GitLayer: layer ${name} has an update (${change}), but ${why}. For the steps to join both, run this in a terminal: git layer update ${name}`);
    }
    // The commit tells two updates of the same layer apart.
    const uri = vscode.Uri.from({ scheme: 'gitlayer', path: `/${name}.diff`, query: new URLSearchParams({ root: repository.root, commit }).toString() });
    shown.set(uri.toString(), { repository, name, commit, text: diff });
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
    const change = versions(first.version, first.update?.version ?? null);
    const message = found.length === 1 ? `Layer ${first.name} has an update: ${change}.` : `These layers have updates: ${found.map(layer => layer.name).join(', ')}.`;
    if (!await vscode.window.showInformationMessage(message, 'Show Changes')) return;
    const picked = found.length === 1 ? first.name : (await vscode.window.showQuickPick(
      found.map(layer => ({ label: layer.name, description: versions(layer.version, layer.update?.version ?? null) })),
      { title: 'Layers with updates', placeHolder: 'Choose one to see its changes' },
    ))?.label;
    if (picked) await review(repository, picked);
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
          const owned = repository.files.get(file);
          if (!owned) continue;
          const [label, color] = looks[owned.status] ?? ['', 'foreground'];
          const decoration = new vscode.FileDecoration(owned.status + symbol, `Layer ${owned.layer}${label && ` (${label})`}`, new vscode.ThemeColor(color));
          decoration.propagate = owned.status !== '';
          return decoration;
        }
        return undefined;
      },
    }),
    git.onDidOpenRepository(open),
    git.onDidCloseRepository(close),
    vscode.window.onDidChangeActiveTextEditor(show),
    { dispose: () => { for (const repository of repositories.values()) repository.dispose(); } },
  );
  for (const repository of git.repositories) open(repository);
}

module.exports = { activate };
