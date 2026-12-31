#!/usr/bin/env node
import { GitLayer, type Conflict, type LayerStatus, type SwitchReport } from './core.ts';
import { createInterface } from 'node:readline/promises';

const help = `GitLayer — use layer/<name> branches as layers on top of the current branch
  git layer create <name>                 create the empty branch layer/<name>
  git layer on <name>                     put the layer's files into the project
  git layer off <name>                    take the files out; the branch stays
  git layer list|status [--json] [--read-only]
  git layer add [-f] <name> [path...]     (default: . in the current folder)
  git layer commit <name> [git commit options]
  git layer commit                        go through the layers that have staged files
  git layer diff|restore|log <name> [Git options]
  git layer --cwd <folder> <command>

A layer is still a branch: git switch layer/<name> selects it as usual.
`;

function describe(layer: LayerStatus): string {
  if (layer.selected) return 'selected as the current branch';
  if (layer.remotes.length) return `available on ${layer.remotes.join(', ')}`;
  if (!layer.active) return 'inactive';
  const missing = layer.modified.filter(file => file.status === 'D').length;
  const notes = [`${layer.staged.length} staged`, `${layer.modified.length - missing - layer.conflicts.length} modified`];
  if (missing) notes.push(`${missing} missing`);
  if (layer.conflicts.length) notes.push(`${layer.conflicts.length} in conflict`);
  if (layer.hidden.length) notes.push(`${layer.hidden.length} hidden`);
  if (layer.outdated) notes.push('the branch moved: run on again');
  if (layer.interrupted) notes.push('interrupted: run on or off again');
  return `active; ${notes.join(', ')}`;
}

const list = (files: readonly string[]): string => files.length > 5 ? '<files>' : files.map(file => /[^\w./-]/.test(file) ? `"${file}"` : file).join(' ');

/** How to finish an update that changed the same place as the user's edits. */
function explainConflict(name: string, conflicts: readonly Conflict[]): string {
  const files = list(conflicts.map(item => item.path));
  const deleted = conflicts.filter(item => item.deleted).map(item => item.path);
  const kept = conflicts.filter(item => !item.deleted).map(item => item.path);
  return [
    '  The layer was updated, and the update changed the same place as your edits. To finish:',
    '    1. open each file in conflict and keep what you want (in text files Git marked both versions with <<<<<<< and >>>>>>>)',
    ...deleted.length ? [`       the update deleted ${list(deleted)}: delete the file too, or leave it to keep your version`] : [],
    `    2. git layer add ${name} ${files}`,
    `    3. git layer commit ${name} -m "message"`,
    ...kept.length ? [`  To give up your edits instead: git layer restore ${name} --staged --worktree ${list(kept)}`] : [],
  ].join('\n');
}

/** Edits that an update put aside and could not put back. */
function explainWaiting(name: string, entry: string): string {
  return [
    `${name}: some of your edits are not in the files. They are only in ${entry}, because the same files have other changes or a file of yours is in their place.`,
    `  To put them back: commit those changes to the layer, or move your file to another place, then git layer on ${name}`,
    `  To see them: git stash show -p "${entry}"`,
    `  If you no longer want them: git stash drop "${entry}"`,
  ].join('\n');
}

/** Files that left the disk without `git layer off`: `git clean -x`, or the user deleted them. */
function explainMissing(layer: LayerStatus): string {
  // `.` would also undo the other edits.
  const only = layer.modified.every(file => file.status === 'D');
  return [
    '  Some files of the layer are no longer in the project (deleted, or removed by git clean -x).',
    `  To bring them back: git layer restore ${layer.name} ${only ? '. (from the root folder of the project)' : '<files>'}`,
    `  If you deleted them on purpose: git layer add ${layer.name} <files>`,
  ].join('\n');
}

/** Files of the layer that are hidden for a reason the user probably did not intend. */
function explainHidden(layer: LayerStatus): string[] {
  const staged = layer.hidden.filter(file => file.onlyStaged).map(file => file.path);
  const yours = layer.hidden.filter(file => file.by === 'untracked file').map(file => file.path);
  return [
    ...staged.length ? [
      `  Also added to ${layer.hidden.find(file => file.onlyStaged)?.by}, with git add -f or because of a ! rule in .gitignore: ${list(staged)}`,
      `  To leave it only in the layer: git rm --cached ${list(staged)}, then git layer on ${layer.name}`,
    ] : [],
    ...yours.length ? [
      `  Files of yours are in the place of the layer's: ${list(yours)}`,
      `  To put yours in the layer: git layer add ${layer.name} ${list(yours)}`,
      `  To use the layer's: move yours to another place, then git layer on ${layer.name}`,
    ] : [],
  ];
}

/** Printed by Git after a switch, so it only speaks when a layer changed. */
function printSwitch(reports: readonly SwitchReport[]): void {
  const some = (files: readonly string[]): string => `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`;
  for (const { name, branch, selected, hidden, back } of reports) {
    if (selected) console.log(`Layer ${name}: its branch was selected, so it is no longer active as a layer.`);
    if (hidden.length) console.log(`Layer ${name}: ${branch || 'this commit'} has its own version of ${some(hidden)}. The layer's version comes back when you leave; edits that were not in git layer add were replaced.`);
    if (back.length) console.log(`Layer ${name}: back in the project: ${some(back)}`);
  }
}

function printStatus(layers: readonly LayerStatus[], details: boolean): void {
  if (!layers.length) console.log('No layers.');
  for (const layer of layers) {
    console.log(`${layer.name}: ${describe(layer)}`);
    if (!details || layer.interrupted) continue;
    for (const file of layer.staged) console.log(`  stage ${file.status} ${file.path}`);
    for (const file of layer.modified) console.log(file.status === 'U' ? `  conflict ${file.path}` : `  disk ${file.status} ${file.path}`);
    for (const file of layer.hidden) console.log(`  hidden ${file.path} (${file.by ? `taken by ${file.by}` : `free: git layer on ${layer.name} brings it back`})`);
    for (const line of explainHidden(layer)) console.log(line);
    if (layer.conflicts.length) console.log(explainConflict(layer.name, layer.conflicts));
    if (layer.modified.some(file => file.status === 'D')) console.log(explainMissing(layer));
  }
}

async function commitPending(core: GitLayer): Promise<void> {
  const pending = (await core.status()).layers.filter(layer => layer.staged.length);
  if (!pending.length) { console.log('No staged changes in any layer.'); return; }
  if (!process.stdin.isTTY) throw new Error('Interactive commit needs a terminal; use commit <name> -m <message>.');
  for (const layer of pending) {
    console.log(`\nLayer ${layer.name}\n${layer.staged.map(file => `  ${file.status} ${file.path}`).join('\n')}`);
    // Closed before committing: hooks and signing may need the terminal.
    const input = createInterface({ input: process.stdin, output: process.stdout });
    let message = '';
    try {
      message = (await input.question('Message (empty stops here): ')).trim();
      if (message && !/^y(es)?$/i.test((await input.question('Commit? [y/N] ')).trim())) message = '';
    } finally { input.close(); }
    if (!message) return;
    process.exitCode = await core.commit(layer.name, ['-m', message]);
    if (process.exitCode) return;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let cwd = process.cwd();
  if (args[0] === '--cwd') {
    args.shift();
    const directory = args.shift();
    if (!directory) throw new Error('--cwd needs a folder.');
    cwd = directory;
  }
  const command = args.shift();
  if (!command || ['help', '--help', '-h'].includes(command)) { console.log(help); return; }
  if (!['create', 'on', 'off', 'list', 'status', 'add', 'commit', 'diff', 'restore', 'log', 'after-switch'].includes(command)) throw new Error(`Unknown command: ${command}\n${help}`);
  const query = command === 'list' || command === 'status';
  const core = await GitLayer.open(cwd, query && args.includes('--read-only'));
  if (query) {
    const state = await core.status();
    if (args.includes('--json')) console.log(JSON.stringify(state, null, 2));
    else printStatus(state.layers, command === 'status');
    return;
  }
  // Called by Git itself, through the hook that exists while a layer is active.
  if (command === 'after-switch') { printSwitch(await core.afterSwitch()); return; }
  const force = command === 'add' && ['-f', '--force'].includes(args[0] ?? '');
  if (force) args.shift();
  const name = args.shift();
  switch (command) {
    case 'create': console.log(`${name}: ${await core.create(name)}`); break;
    case 'on': {
      const { layer, saved, waiting } = await core.on(name);
      const copy = saved ? `\n  A copy of your edits is in ${saved} (git stash show -p "${saved}").` : '';
      if (waiting) {
        console.error(explainWaiting(layer.name, waiting));
        process.exitCode = 1;
      }
      if (layer.conflicts.length) {
        console.error(`${layer.name}: updated, with ${layer.conflicts.length} in conflict: ${list(layer.conflicts.map(item => item.path))}\n${explainConflict(layer.name, layer.conflicts)}${copy}`);
        process.exitCode = 1;
        break;
      }
      console.log(`${layer.name}: active${layer.hidden.length ? `; ${layer.hidden.length} files hidden because their path is taken (git layer status)` : ''}`);
      break;
    }
    case 'off': await core.off(name); console.log(`${name}: inactive`); break;
    case 'add': {
      if (args[0] === '--') args.shift();
      const result = await core.add(name, args, force);
      console.log(`${name}: ${result.updated} updated, ${result.added} new files staged`);
      break;
    }
    case 'commit': if (name) process.exitCode = await core.commit(name, args); else await commitPending(core); break;
    case 'diff': process.exitCode = await core.diff(name, args); break;
    case 'restore': process.exitCode = await core.restore(name, args); break;
    case 'log': process.exitCode = await core.log(name, args); break;
  }
}
main().catch((error: unknown) => { console.error(`git-layer: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
