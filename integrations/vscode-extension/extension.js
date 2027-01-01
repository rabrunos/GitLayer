// Two jobs: show in the explorer which files belong to a layer, and choose the active layers.
// All the work is done by `git layer`. JavaScript because VS Code loads the folder without a build.
const vscode = require('vscode');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * @typedef {{ status: string, path: string }} Change
 * @typedef {{ name: string, active: boolean, selected: boolean, remotes: string[], interrupted: boolean, files: string[], staged: Change[], modified: Change[], hidden: { path: string }[] }} Layer
 * @typedef {{ layer: string, status: string }} Owned
 */

// Built from this same repository; without it, the installed one.
const built = path.join(__dirname, '..', '..', 'target', 'release', process.platform === 'win32' ? 'git-layer.exe' : 'git-layer');
const symbol = '⧉';
/** @type {Record<string, [string, string]>} */
const looks = {
  M: ['modified', 'gitDecoration.modifiedResourceForeground'],
  A: ['new, staged', 'gitDecoration.addedResourceForeground'],
  D: ['deleted', 'gitDecoration.deletedResourceForeground'],
};
/** @param {string} file */
const key = file => process.platform === 'linux' ? path.normalize(file) : path.normalize(file).toLowerCase();

/** @param {string} command @param {string[]} args @param {string} cwd @returns {Promise<string>} */
const run = (command, args, cwd) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (error, out, err) => {
    if (error) reject(new Error(err.trim().replace(/^git-layer: /, '') || error.message));
    else resolve(out);
  });
});
/** @param {string} root @param {...string} args */
const layerCommand = (root, ...args) => fs.existsSync(built) ? run(built, ['--cwd', root, ...args], root) : run('git', ['layer', '--cwd', root, ...args], root);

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
    this.running = false;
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

  async refresh() {
    if (this.running) { this.again = true; return; }
    this.running = true;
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
      this.error = error instanceof Error ? error.message : String(error);
      console.error('GitLayer:', error);
    } finally {
      this.running = false;
      if (this.again) { this.again = false; this.schedule(); }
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
  /** @type {Map<string, Repository>} */
  const repositories = new Map();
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
    repository.start(git.git.path).catch(error => console.error('GitLayer:', error));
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
        try { await layerCommand(repository.root, command, name); } catch (error) { vscode.window.showErrorMessage(`GitLayer: ${error instanceof Error ? error.message : error}`); }
      }
    });
    await repository.refresh();
  };

  context.subscriptions.push(
    decorations, button,
    vscode.commands.registerCommand('gitlayer.select', select),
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
