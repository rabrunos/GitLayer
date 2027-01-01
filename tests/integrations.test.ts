import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

// What shows layers outside the terminal. The pages of GitHub and VS Code are checked by hand; here, only what both must have in common.

type Color = { hue: number; tone: number };
const integrations = join(import.meta.dirname, '..', 'integrations');
const extension = join(integrations, 'vscode-extension');
const read = (...path: string[]): string => readFileSync(join(integrations, ...path), 'utf8').replaceAll('\r\n', '\n');
const { paint, nearest, declared } = createRequire(import.meta.url)(join(extension, 'colors.js')) as {
  paint: (...groups: string[][]) => Map<string, Color>; nearest: (color: Color) => string; declared: () => { id: string }[];
};
const names = ['ai', 'tests', 'benchmarks', 'docs', 'scripts', 'design', 'tools', 'config', 'ci', 'skills', 'examples', 'notes'];
const distance = (one: Color, other: Color): number => Math.hypot((one.tone - other.tone) * 0.6, 0.26 * Math.sin((one.hue - other.hue) * Math.PI / 360));

test('the browser script and the VS Code extension generate the same colors', () => {
  const calculation = (text: string): string => {
    const from = text.indexOf('const CHROMA'), to = text.indexOf('return colors;', from);
    assert.ok(from > 0 && to > from, 'the calculation is not where it was');
    return text.slice(from, to).split('\n').map(line => line.trim()).join('\n');
  };
  assert.equal(calculation(read('browser-script', 'gitlayer.user.js')), calculation(read('vscode-extension', 'colors.js')));
});

test('the layers of a repository get colors that are easy to tell apart, in any order and with any capitals', () => {
  for (let count = 1; count <= 8; count += 1) {
    const colors = paint(names.slice(0, count));
    const all = [...colors.values()];
    for (const [at, one] of all.entries()) for (const other of all.slice(0, at)) assert.ok(distance(one, other) >= 0.08, `${count} layers: ${distance(one, other)}`);
    const shouted = paint(names.slice(0, count).map(name => name.toUpperCase()).reverse());
    for (const [name, color] of colors) assert.deepEqual(shouted.get(name.toUpperCase()), color);
  }
});

test('a layer that is not published never changes the color of a published one', () => {
  for (let count = 1; count < names.length; count += 1) {
    const published = names.slice(0, count), alone = paint(published), together = paint(published, names.slice(count));
    for (const name of published) assert.deepEqual(together.get(name), alone.get(name));
    assert.equal(together.size, names.length);
  }
});

test('VS Code knows every color that a layer can have', () => {
  const { contributes } = JSON.parse(read('vscode-extension', 'package.json')) as { contributes: { colors: { id: string }[] } };
  assert.deepEqual(contributes.colors, declared(), 'run node colors.js in integrations/vscode-extension');
  const known = new Set(contributes.colors.map(({ id }) => id));
  for (let hue = 0; hue < 360; hue += 1) for (const tone of [-0.08, 0, 0.07, 0.1399]) assert.ok(known.has(nearest({ hue, tone })), nearest({ hue, tone }));
});
