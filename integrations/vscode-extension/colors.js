// The colors of layers. From here to `paint`, the same as in the browser script, so that a layer has the same color in both.
const CHROMA = 0.13;
const CLOSE = 0.08; // two colors nearer than this look alike in a small icon: about 36 degrees of hue, or a light and a dark tone of the same one

/** A number from 0 to 1, always the same for a text and very different for a similar one. @param {string} text */
function numberFrom(text) {
  let sum = 2166136261;
  for (const byte of new TextEncoder().encode(text)) sum = Math.imul(sum ^ byte, 16777619);
  sum = Math.imul(sum ^ (sum >>> 16), 2246822507);
  sum = Math.imul(sum ^ (sum >>> 13), 3266489909);
  return ((sum ^ (sum >>> 16)) >>> 0) / 2 ** 32;
}

/** A name has as many colors as needed, one for each turn. The tone is added to the lightness of the theme. @param {string} name @param {number} turn */
const generate = (name, turn) => ({ hue: numberFrom(`hue ${turn} ${name}`) * 360, tone: numberFrom(`tone ${turn} ${name}`) * 0.22 - 0.08 });
/** @param {{ hue: number, tone: number }} one @param {{ hue: number, tone: number }} other */
const distance = (one, other) => Math.hypot((one.tone - other.tone) * 0.6, 2 * CHROMA * Math.sin((one.hue - other.hue) * Math.PI / 360));

/**
 * The colors of the layers of a repository, by name. There is no list to choose from: each one is generated from the name, whatever its capitals.
 * A name by itself cannot promise that two colors are easy to tell apart. So they are compared, and a layer too close to another takes the next
 * color of its own name. The same names always give the same colors, in any order. A group never changes the colors of the ones before it.
 * @param {...string[]} groups
 */
function paint(...groups) {
  /** @type {Map<string, { hue: number, tone: number }>} */
  const colors = new Map();
  /** @param {{ hue: number, tone: number }} color */
  const room = (color) => Math.min(...[...colors.values()].map((other) => distance(color, other)));
  for (const group of groups) {
    const names = group.map((name) => ({ name, key: name.toLowerCase() }))
      .sort((one, other) => (one.key < other.key || (one.key === other.key && one.name < other.name) ? -1 : 1));
    const late = names.filter(({ name, key }) => {
      const first = generate(key, 0);
      if (room(first) < CLOSE) return true;
      colors.set(name, first);
      return false;
    });
    for (const { name, key } of late) {
      let color = generate(key, 1);
      // With very many layers nothing may be far enough from all the others: then the farthest of a hundred.
      for (let turn = 2; turn <= 100 && room(color) < CLOSE; turn += 1) {
        const next = generate(key, turn);
        if (room(next) > room(color)) color = next;
      }
      colors.set(name, color);
    }
  }
  return colors;
}

// VS Code only accepts colors that package.json declares. So it declares many, and a layer uses the nearest one.
const HUES = 60;
const TONES = 6;
/** The lightness that the tone is added to: the one of GitHub's gray text, in each kind of theme. */
const LIGHTNESS = { dark: 0.677, light: 0.497, highContrast: 0.8, highContrastLight: 0.42 };

/** The declared color that is nearest to a generated one. @param {{ hue: number, tone: number }} color */
const nearest = ({ hue, tone }) => `gitlayer.hue${Math.round(hue / 360 * HUES) % HUES * 360 / HUES}tone${Math.min(TONES - 1, Math.floor((tone + 0.08) / 0.22 * TONES))}`;

/** From OKLCH to what a screen shows. @param {number} lightness @param {number} hue */
function hex(lightness, hue) {
  const a = CHROMA * Math.cos(hue * Math.PI / 180);
  const b = CHROMA * Math.sin(hue * Math.PI / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return '#' + [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
    .map((part) => Math.min(1, Math.max(0, part <= 0.0031308 ? 12.92 * part : 1.055 * part ** (1 / 2.4) - 0.055)))
    .map((part) => Math.round(part * 255).toString(16).padStart(2, '0')).join('');
}

/** What package.json declares. */
const declared = () => Array.from({ length: HUES * TONES }, (_, at) => {
  const hue = Math.floor(at / TONES) * 360 / HUES;
  const tone = (at % TONES + 0.5) / TONES * 0.22 - 0.08;
  const defaults = Object.fromEntries(Object.entries(LIGHTNESS).map(([theme, lightness]) => [theme, hex(lightness + tone, hue)]));
  return { id: nearest({ hue, tone }), description: 'One of the colors that layers can have', defaults };
});

module.exports = { paint, nearest, declared };

// After a change here, `node colors.js` writes the list in package.json again.
if (require.main === module) {
  const fs = require('node:fs');
  const file = require('node:path').join(__dirname, 'package.json');
  const lines = declared().map((color) => `      ${JSON.stringify(color)}`).join(',\n');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"colors": \[[^\]]*\]/, () => `"colors": [\n${lines}\n    ]`));
}
