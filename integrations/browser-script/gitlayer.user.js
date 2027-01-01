// ==UserScript==
// @name         GitLayer for GitHub
// @namespace    https://github.com/rabrunos/GitLayer
// @version      0.6.1
// @description  Shows GitLayer layers on GitHub. View only: it never creates, changes, commits or deletes anything.
// @author       rabrunos
// @homepageURL  https://github.com/rabrunos/GitLayer
// @supportURL   https://github.com/rabrunos/GitLayer/issues
// @downloadURL  https://raw.githubusercontent.com/rabrunos/GitLayer/main/integrations/browser-script/gitlayer.user.js
// @updateURL    https://raw.githubusercontent.com/rabrunos/GitLayer/main/integrations/browser-script/gitlayer.user.js
// @match        https://github.com/*
// @run-at       document-start
// @grant        none
// @license      MIT
// @noframes
// ==/UserScript==

// A layer is an ordinary branch named `layer/<name>`. This script only changes how the page looks:
// every request is a GET to github.com, made with the session the browser already has.
// The parts of GitHub's page it relies on are described in the branch layer/ai, in .claude/skills/github-script/page-map.md.

(() => {
  'use strict';

  const PREFIX = 'layer/';
  const MAX_AGE = 60_000;
  const SOURCE = 'https://raw.githubusercontent.com/rabrunos/GitLayer/main/integrations/browser-script/gitlayer.user.js';

  // Address parameter of a layer's file opened from another branch: `?gitlayer=main` keeps `main` around it.
  const OVER = 'gitlayer';

  const SETTINGS = {
    notices: 'Hide pull request notices for layers',
    names: 'Show an icon instead of "layer/"',
    branches: 'Keep layers apart from branches',
    compare: 'Hide the comparison with the default branch on a layer',
  };

  // Parts of GitHub's page.
  const SELECTOR = '[id^="ref-picker-repos-header-ref-selector"]';
  const TABLE = 'table[aria-labelledby="folders-and-files"]';
  const TREE = 'nav[aria-label="File Tree Navigation"]';
  const SECTION = '[class*="SectionContainer"]';

  // Lucide "layers" (ISC licence, https://lucide.dev) and Octicons (MIT, https://primer.style/octicons).
  const LAYERS = [
    'M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z',
    'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12',
    'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17',
  ];
  const LAYERS_PLUS = [
    'M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 .83.18 2 2 0 0 0 .83-.18l8.58-3.9a1 1 0 0 0 0-1.831z',
    'M16 17h6', 'M19 14v6', 'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 .825.178', 'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l2.116-.962',
  ];
  const IMPORT = [
    'M12 7v15', 'M2 12a1 1 0 0 0 .58.91l5.093 2.316', 'M22 12a1 1 0 0 1-.59.92l-5.077 2.308', 'm9 19 3 3 3-3',
    'M8 10.37 2.6 7.91a1 1 0 0 1 0-1.831l8.57-3.9a2 2 0 0 1 1.66.001l8.59 3.91a1 1 0 0 1 0 1.831l-5.392 2.45',
  ];
  const FOLDER = 'M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z';
  const FOLDER_OPEN = 'M.513 1.513A1.75 1.75 0 0 1 1.75 1h3.5c.55 0 1.07.26 1.4.7l.9 1.2a.25.25 0 0 0 .2.1H13a1 1 0 0 1 1 1v.5H2.75a.75.75 0 0 0 0 1.5h11.978a1 1 0 0 1 .994 1.117L15 13.25A1.75 1.75 0 0 1 13.25 15H1.75A1.75 1.75 0 0 1 0 13.25V2.75c0-.464.184-.91.513-1.237Z';
  const FILE = 'M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z';
  const CHEVRON = 'M4.7 10c-.2 0-.4-.1-.5-.2-.3-.3-.3-.8 0-1.1L6.9 6 4.2 3.3c-.3-.3-.3-.8 0-1.1.3-.3.8-.3 1.1 0l3.3 3.2c.3.3.3.8 0 1.1L5.3 9.7c-.2.2-.4.3-.6.3Z';
  const COPY = 'M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25ZM5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z';
  const CHECK = 'M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z';
  const BACK = 'M7.78 12.53a.75.75 0 0 1-1.06 0L2.47 8.28a.75.75 0 0 1 0-1.06l4.25-4.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042L4.81 7h7.44a.75.75 0 0 1 0 1.5H4.81l2.97 2.97a.75.75 0 0 1 0 1.06Z';
  const GEAR = 'M8 0a8.2 8.2 0 0 1 .701.031C9.444.095 9.99.645 10.16 1.29l.288 1.107c.018.066.079.158.212.224.231.114.454.243.668.386.123.082.233.09.299.071l1.103-.303c.644-.176 1.392.021 1.82.63.27.385.506.792.704 1.218.315.675.111 1.422-.364 1.891l-.814.806c-.049.048-.098.147-.088.294.016.257.016.515 0 .772-.01.147.038.246.088.294l.814.806c.475.469.679 1.216.364 1.891a7.977 7.977 0 0 1-.704 1.217c-.428.61-1.176.807-1.82.63l-1.102-.302c-.067-.019-.177-.011-.3.071a5.909 5.909 0 0 1-.668.386c-.133.066-.194.158-.211.224l-.29 1.106c-.168.646-.715 1.196-1.458 1.26a8.006 8.006 0 0 1-1.402 0c-.743-.064-1.289-.614-1.458-1.26l-.289-1.106c-.018-.066-.079-.158-.212-.224a5.738 5.738 0 0 1-.668-.386c-.123-.082-.233-.09-.299-.071l-1.103.303c-.644.176-1.392-.021-1.82-.63a8.12 8.12 0 0 1-.704-1.218c-.315-.675-.111-1.422.363-1.891l.815-.806c.05-.048.098-.147.088-.294a6.214 6.214 0 0 1 0-.772c.01-.147-.038-.246-.088-.294l-.815-.806C.635 6.045.431 5.298.746 4.623a7.92 7.92 0 0 1 .704-1.217c.428-.61 1.176-.807 1.82-.63l1.102.302c.067.019.177.011.3-.071.214-.143.437-.272.668-.386.133-.066.194-.158.211-.224l.29-1.106C6.009.645 6.556.095 7.299.03 7.53.01 7.764 0 8 0Zm-.571 1.525c-.036.003-.108.036-.137.146l-.289 1.105c-.147.561-.549.967-.998 1.189-.173.086-.34.183-.5.29-.417.278-.97.423-1.529.27l-1.103-.303c-.109-.03-.175.016-.195.045-.22.312-.412.644-.573.99-.014.031-.021.11.059.19l.815.806c.411.406.562.957.53 1.456a4.709 4.709 0 0 0 0 .582c.032.499-.119 1.05-.53 1.456l-.815.806c-.081.08-.073.159-.059.19.162.346.353.677.573.989.02.03.085.076.195.046l1.102-.303c.56-.153 1.113-.008 1.53.27.161.107.328.204.501.29.447.222.85.629.997 1.189l.289 1.105c.029.109.101.143.137.146a6.6 6.6 0 0 0 1.142 0c.036-.003.108-.036.137-.146l.289-1.105c.147-.561.549-.967.998-1.189.173-.086.34-.183.5-.29.417-.278.97-.423 1.529-.27l1.103.303c.109.029.175-.016.195-.045.22-.313.411-.644.573-.99.014-.031.021-.11-.059-.19l-.815-.806c-.411-.406-.562-.957-.53-1.456a4.709 4.709 0 0 0 0-.582c-.032-.499.119-1.05.53-1.456l.815-.806c.081-.08.073-.159.059-.19a6.464 6.464 0 0 0-.573-.989c-.02-.03-.085-.076-.195-.046l-1.102.303c-.56.153-1.113.008-1.53-.27a4.44 4.44 0 0 0-.501-.29c-.447-.222-.85-.629-.997-1.189l-.289-1.105c-.029-.11-.101-.143-.137-.146a6.6 6.6 0 0 0-1.142 0ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9.5 8a1.5 1.5 0 1 0-3.001.001A1.5 1.5 0 0 0 9.5 8Z';

  // The marks of files and folders. Two sheets are the "layers" above without the last one, moved down to the middle.
  const picture = (paths, down = 0) => `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${-down} 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths.map((d) => `<path d="${d}"/>`).join('')}</svg>`)}")`;
  const ONE = picture(LAYERS.slice(0, 2), 2.5);
  const ONE_PLUS = picture([LAYERS[0], 'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l.6-.27', 'M16 16.5h6', 'M19 13.5v6'], 2);

  // Colors, corners, letters and heights come from GitHub's theme variables, so that they change together with the site. The number is only for when one is missing.
  const STYLE = `
    /* These need no script: GitHub's own markup says when a notice or a comparison is about a layer. */
    :root:not([data-gitlayer-off~="notices"]) :is([data-component="Flash"], [data-component="Banner"], .flash):has(a[href*="/tree/${PREFIX}"]) { display: none !important; }
    :root:not([data-gitlayer-off~="compare"]) body:has(${SELECTOR}[aria-label^="${PREFIX}"]) [class*="BranchInfoBarContainer"] { display: none !important; }
    [data-gitlayer-hidden] { display: none !important; }

    /* The icon that stands for layers: before the name of one, or after a file or folder that has something from them. */
    [data-gitlayer-mark="one"], [data-gitlayer-name], :root[data-gitlayer-over] { --gitlayer-icon: ${ONE}; }
    [data-gitlayer-mark="one-plus"] { --gitlayer-icon: ${ONE_PLUS}; }
    [data-gitlayer-mark="many"] { --gitlayer-icon: ${picture(LAYERS)}; }
    [data-gitlayer-mark="many-plus"] { --gitlayer-icon: ${picture(LAYERS_PLUS)}; }
    .gitlayer-mark, [data-gitlayer-name]::before, tr[data-gitlayer-mark] .react-directory-filename-cell::after,
    :root[data-gitlayer-over] body:has(${SELECTOR}[aria-label^="${PREFIX}"]) h1[id*="file-name-id"]::after {
      content: ""; display: inline-block; flex: none; width: 16px; height: 16px; vertical-align: -3px;
      background: var(--gitlayer-color, var(--fgColor-muted)); mask: var(--gitlayer-icon) center / contain no-repeat;
    }
    [data-gitlayer-name]::before { margin-right: 6px; }
    button:has([data-gitlayer-name]) .octicon-git-branch { display: none; }
    button:has([data-gitlayer-name]) [data-component="leadingVisual"] { margin: 0; }
    h1[id*="file-name-id"]::after { margin-left: 8px; }
    .gitlayer-name, tr[data-gitlayer-mark] .react-directory-filename-cell { display: flex; align-items: center; gap: 6px; }

    /* "View file on default branch" leads nowhere when only the layer has the file. */
    :root[data-gitlayer-over] [data-component="ButtonGroup"]:has(${SELECTOR}) > :has(.octicon-chevron-left) { display: none; }
    :root[data-gitlayer-over] [data-component="ButtonGroup"] ${SELECTOR} { border-radius: var(--borderRadius-medium, 6px); }

    /* Button and menu. */
    .gitlayer-icon { fill: none; vertical-align: text-bottom; }
    .gitlayer-button[data-shown="true"] svg { color: var(--fgColor-accent); }
    .gitlayer-square { flex: none; width: var(--control-medium-size, 32px); padding: 0; justify-content: center; }
    .gitlayer-phone { display: none; color: var(--fgColor-muted); }
    @media (width < 544px) { .gitlayer-phone { display: inline-flex; } }

    .gitlayer-menu {
      position: absolute; z-index: 99; box-sizing: border-box; width: 296px; max-width: calc(100vw - 32px);
      padding: 8px; border-radius: var(--borderRadius-large, 12px); font-size: var(--text-body-size-medium, 14px); line-height: 20px;
      color: var(--fgColor-default); background: var(--overlay-bgColor); box-shadow: var(--shadow-floating-small);
    }
    .gitlayer-menu header { display: flex; align-items: center; min-height: var(--control-small-size, 28px); font-weight: 600; }
    .gitlayer-menu header span { flex: 1; min-width: 0; padding-left: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gitlayer-menu header button + span { padding-left: 4px; }
    .gitlayer-menu :is(header, li, .gitlayer-command) button {
      flex: none; display: grid; place-content: center; width: var(--control-small-size, 28px); height: var(--control-small-size, 28px); padding: 0; border: 0; border-radius: var(--borderRadius-medium, 6px);
      color: var(--fgColor-muted); background: none; cursor: pointer;
    }
    .gitlayer-menu li button { width: var(--control-medium-size, 32px); height: var(--control-medium-size, 32px); }
    /* The command to import, like the address in GitHub's own "Code" menu: the box grows with it, and then it breaks into lines. */
    .gitlayer-menu:has(.gitlayer-command) { width: max-content; min-width: min(400px, 100vw - 32px); max-width: min(560px, 100vw - 32px); }
    .gitlayer-menu:has(.gitlayer-command) p { box-sizing: border-box; width: 0; min-width: 100%; }
    .gitlayer-command { display: flex; align-items: flex-start; gap: 8px; margin: 8px; }
    .gitlayer-command code {
      flex: 1; min-width: 0; padding: 5px 12px; border: 1px solid var(--control-borderColor-rest, var(--borderColor-default)); border-radius: var(--borderRadius-medium, 6px);
      font: var(--text-body-size-small, 12px)/20px var(--fontStack-monospace, monospace); background: var(--bgColor-muted); overflow-wrap: anywhere; user-select: all; cursor: text;
    }
    .gitlayer-menu .gitlayer-command button { width: var(--control-medium-size, 32px); height: var(--control-medium-size, 32px); }
    .gitlayer-command button[data-copied] { color: var(--fgColor-success); }
    .gitlayer-menu header button[aria-pressed="true"] { color: var(--fgColor-accent); }
    .gitlayer-menu p { margin: 0; padding: 0 8px 8px; color: var(--fgColor-muted); }
    .gitlayer-menu footer { display: flex; justify-content: space-between; gap: 8px; margin: 8px -8px 0; padding: 8px 16px 4px; border-top: 1px solid var(--borderColor-muted); font-size: var(--text-body-size-small, 12px); color: var(--fgColor-muted); }
    .gitlayer-menu footer button { padding: 0; border: 0; font: inherit; color: inherit; background: none; cursor: pointer; }
    .gitlayer-menu footer button:hover { color: var(--fgColor-accent); text-decoration: underline; }
    .gitlayer-menu ul { margin: 0; padding: 0; list-style: none; max-height: 50vh; overflow-y: auto; }
    .gitlayer-menu li { display: flex; min-height: var(--control-medium-size, 32px); }
    .gitlayer-menu label { display: flex; align-items: center; gap: 8px; padding: 0 8px; border-radius: var(--borderRadius-medium, 6px); font-weight: 400; cursor: pointer; }
    .gitlayer-menu label:not(:only-child) { flex: none; }
    .gitlayer-menu label:only-child { flex: 1; padding-block: 6px; }
    .gitlayer-menu li .gitlayer-mark { margin-right: 8px; }
    .gitlayer-menu li a {
      flex: 1; min-width: 0; padding: 6px 8px; border-radius: var(--borderRadius-medium, 6px); color: inherit; text-decoration: none;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .gitlayer-menu :is(label, li a, li button, header button, .gitlayer-command button):hover { background: var(--control-transparent-bgColor-hover); }
    .gitlayer-menu input {
      appearance: none; flex: none; display: grid; place-content: center; width: 16px; height: 16px; margin: 0; cursor: pointer;
      border: 1px solid var(--control-borderColor-emphasis); border-radius: var(--borderRadius-small, 3px); background: var(--bgColor-default);
    }
    .gitlayer-menu input:checked { border-color: var(--control-checked-borderColor-rest); background: var(--control-checked-bgColor-rest); }
    .gitlayer-menu input:checked::before {
      content: ""; width: 10px; height: 10px; background: var(--control-checked-fgColor-rest);
      clip-path: polygon(14% 44%, 0 58%, 38% 94%, 100% 24%, 86% 10%, 38% 66%);
    }
    .gitlayer-menu :is(a, input, button):focus-visible, .gitlayer-item:focus-visible { outline: 2px solid var(--focus-outlineColor); outline-offset: -2px; }

    /* File tree with the branch and its layers together. Same measures as GitHub's. */
    .gitlayer-tree { margin: 0; padding: 0; list-style: none; }
    .gitlayer-item {
      position: relative; display: flex; height: var(--control-medium-size, 32px); padding-left: calc((var(--level) - 1) * 8px);
      border-radius: var(--borderRadius-medium, 6px); font-size: var(--text-body-size-medium, 14px); cursor: pointer;
    }
    .gitlayer-item:not([aria-current]) { content-visibility: auto; contain-intrinsic-size: auto var(--control-medium-size, 32px); }
    .gitlayer-item:hover { background: var(--control-transparent-bgColor-hover); }
    .gitlayer-item[aria-current] { background: var(--control-transparent-bgColor-selected); }
    .gitlayer-item[aria-current]::after {
      content: ""; position: absolute; left: -8px; top: 4px; width: 4px; height: 24px; border-radius: var(--borderRadius-medium, 6px); background: var(--borderColor-accent-emphasis);
    }
    .gitlayer-toggle { flex: none; display: grid; place-content: center; width: 16px; border-radius: var(--borderRadius-medium, 6px) 0 0 var(--borderRadius-medium, 6px); color: var(--fgColor-muted); }
    .gitlayer-toggle:not(:empty):hover { background: var(--control-transparent-bgColor-hover); }
    [aria-expanded="true"] > .gitlayer-toggle svg { transform: rotate(90deg); }
    .gitlayer-entry { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 0 8px; color: inherit !important; text-decoration: none !important; }
    .gitlayer-entry > svg { flex: none; color: var(--fgColor-muted); }
    .gitlayer-entry > svg.icon-directory { color: var(--treeViewItem-leadingVisual-iconColor-rest, var(--fgColor-muted)); }
    .gitlayer-entry > span:first-of-type { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gitlayer-entry > .gitlayer-mark { margin-left: -2px; }

    /* On small screens GitHub hides the end of a long list until "View all files" is pressed. */
    @media (width <= 768px) { tr.truncate-for-mobile ~ tr[data-gitlayer] { display: none; } }

    @media (pointer: coarse) {
      .gitlayer-menu li { min-height: var(--control-minTarget-coarse, 44px); }
      .gitlayer-menu li a { padding-block: 12px; }
      .gitlayer-menu label { padding-inline: 14px; }
      .gitlayer-menu :is(header, li, .gitlayer-command) button { width: var(--control-minTarget-coarse, 44px); height: var(--control-minTarget-coarse, 44px); }
      .gitlayer-command code { padding-block: 11px; }
      .gitlayer-menu footer button { min-height: var(--control-minTarget-coarse, 44px); }
      .gitlayer-item { height: var(--control-minTarget-coarse, 44px); }
      .gitlayer-item[aria-current]::after { top: 10px; }
    }
  `;

  // ---------- small helpers ----------

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) if (value != null && value !== false) node.setAttribute(name, value === true ? '' : value);
    node.append(...children);
    return node;
  }

  function svg(path, size, className = '') {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const lucide = Array.isArray(path);
    const attributes = {
      'aria-hidden': 'true', focusable: 'false', width: size, height: size, class: lucide ? 'gitlayer-icon' : `octicon ${className}`,
      viewBox: lucide ? '0 0 24 24' : `0 0 ${size} ${size}`, fill: lucide ? 'none' : 'currentColor',
      ...(lucide && { stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
    };
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    for (const d of [].concat(path)) {
      const part = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      part.setAttribute('d', d);
      node.append(part);
    }
    return node;
  }

  const encode = (path) => path.split('/').map(encodeURIComponent).join('/');
  const decode = (path) => { try { return decodeURIComponent(path); } catch { return path; } };
  const isLayer = (ref) => ref.startsWith(PREFIX);
  const label = (layer) => layer.slice(PREFIX.length);
  const makeTime = (date) => element('relative-time', { datetime: date, tense: 'past' }, new Date(date).toLocaleDateString('en-US'));
  const layersPage = (repo) => `/${repo}/branches/all?query=${encodeURIComponent(PREFIX)}`;

  const COLORS = CSS.supports('color', 'oklch(from red l c h)');

  const GRAY = 'var(--fgColor-muted)';

  // From here to `paint`, the same as in the VS Code extension (colors.js), so that a layer has the same color in both.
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

  let painted = { key: '', colors: new Map() };

  function colorOf(layer, layers) {
    const key = layers.join('\n');
    if (painted.key !== key) painted = { key, colors: paint(layers.map(label)) };
    const color = COLORS && painted.colors.get(label(layer));
    return color ? `oklch(from var(--fgColor-muted) calc(l + ${color.tone.toFixed(3)}) ${CHROMA} ${color.hue.toFixed(1)})` : GRAY;
  }

  /**
   * The mark of a file or folder, from the branches that have something in it: two sheets in the color of its layer, or three gray ones for more layers.
   * The plus says that the branch itself has files there too. Nothing when no layer has.
   */
  function describe(owners, layers) {
    const found = owners.filter(isLayer);
    if (!found.length) return null;
    const many = found.length > 1;
    return { kind: (many ? 'many' : 'one') + (found.length < owners.length ? '-plus' : ''), color: many ? GRAY : colorOf(found[0], layers), title: owners.join(', ') };
  }

  function mark(owners, layers) {
    const { kind, color, title } = describe(owners, layers);
    return element('span', { class: 'gitlayer-mark', 'data-gitlayer-mark': kind, title, style: `--gitlayer-color: ${color}` });
  }

  function setColor(node, color) {
    if (node.style.getPropertyValue('--gitlayer-color') !== color) node.style.setProperty('--gitlayer-color', color);
  }

  /** Git's own order: folders first, compared as `name/`, then files. */
  const sortKey = (name, folder) => (folder ? `0${name}/` : `1${name}`);
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  /** GitHub sends commit titles as escaped HTML; only the text is wanted. */
  function plainText(html) {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return String(html ?? '').replace(/<[^>]*>/g, '').replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
      hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : named[name] ?? all);
  }

  const originals = new WeakMap();

  /** Changes a text that belongs to GitHub, which may write it again at any time. Returns what GitHub wrote. */
  function retext(text, change) {
    const known = originals.get(text);
    const original = known && known.written === text.nodeValue ? known.original : text.nodeValue;
    const written = change(original) ?? original;
    if (text.nodeValue !== written) text.nodeValue = written;
    originals.set(text, { original, written });
    return original;
  }

  // ---------- what is remembered ----------

  const memory = (area) => ({
    get(key) { try { return JSON.parse(window[area].getItem(`gitlayer:${key}`)); } catch { return null; } },
    set(key, value) {
      try {
        if (value == null) window[area].removeItem(`gitlayer:${key}`);
        else window[area].setItem(`gitlayer:${key}`, JSON.stringify(value));
      } catch { /* blocked or full: everything still works, only slower or without memory */ }
    },
  });
  const choices = memory('localStorage'); // settings and shown layers: survive script updates
  const session = memory('sessionStorage'); // answers from GitHub: gone when the tab is closed

  let off = new Set(choices.get('off') ?? []);
  const on = (setting) => !off.has(setting);

  /** Layers chosen to appear over the branch, in the order they were chosen: the first one wins a shared path. */
  const readShown = (repo, layers) => [].concat(choices.get(`shown:${repo.toLowerCase()}`) ?? []).filter((layer) => layers.includes(layer));
  const saveShown = (repo, shown) => choices.set(`shown:${repo.toLowerCase()}`, shown.length ? shown : null);

  // ---------- what GitHub answers ----------

  const cache = new Map();

  /** Returns what is already known and, when missing or old, asks again and redraws. Undefined: still loading. Null: not available. */
  function load(path, maxAge = MAX_AGE) {
    let entry = cache.get(path);
    if (!entry) {
      entry = { time: 0, value: undefined, ...session.get(`data:${path}`), loading: false };
      cache.set(path, entry);
    }
    if (!entry.loading && Date.now() - entry.time > (entry.value == null ? MAX_AGE : maxAge)) {
      entry.loading = true;
      fetch(location.origin + path, {
        credentials: 'include', headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      }).then(async (response) => {
        const text = response.ok ? await response.text() : null;
        entry.value = text === null ? null : JSON.parse(text);
        if (text === null || text.length < 500_000) session.set(`data:${path}`, text === null ? null : { value: entry.value, time: Date.now() });
      }).catch(() => { entry.value ??= null; }).then(() => {
        entry.time = Date.now();
        entry.loading = false;
        schedule();
      });
    }
    return entry.value;
  }

  /** Branch and layer names of a repository, or nothing while loading or when it has no layers. */
  function readBranches(repo) {
    const branches = load(`/${repo}/refs?type=branch`)?.refs;
    const layers = Array.isArray(branches) ? branches.filter(isLayer).sort() : [];
    return layers.length ? { branches, layers } : null;
  }

  /** Every path of a branch. */
  function readFiles(repo, ref) {
    const head = load(`/${repo}/latest-commit/${encode(ref)}`);
    if (!head?.oid) return head && null;
    const list = load(`/${repo}/tree-list/${head.oid}`, Infinity);
    return list && { oid: head.oid, paths: list.paths ?? [] };
  }

  // ---------- what the page shows ----------

  /** Branch names may contain slashes, so the longest one that fits is the branch. */
  function resolve(rest, branches) {
    const ref = branches.filter((name) => rest === name || rest.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0] ?? rest.split('/')[0];
    return { ref, path: rest.slice(ref.length + 1) };
  }

  function readAddress({ pathname, search } = location) {
    const match = /^\/([^/]+\/[^/]+)(?:\/(tree|blob|blame)\/(.+?))?\/?$/.exec(pathname);
    return match && { repo: match[1], folder: (match[2] ?? 'tree') === 'tree', rest: decode(match[3] ?? ''), over: new URLSearchParams(search).get(OVER) };
  }

  function readTable() {
    const table = document.querySelector(TABLE);
    for (const link of table?.querySelectorAll('tr.react-directory-row:not([data-gitlayer]) a.Link--primary') ?? []) {
      const match = /^\/([^/]+\/[^/]+)\/(?:tree|blob)\/(.+)$/.exec(decode(link.pathname));
      const name = link.textContent.trim();
      if (match?.[2].endsWith(`/${name}`)) return { table, repo: match[1], rest: match[2].slice(0, -name.length - 1) };
    }
    return null;
  }

  let last = null;

  /**
   * Describes the file list or file being shown, or null when there is none or the repository has no layers.
   * The address changes before the content does, so the list itself says what it is, and the last answer holds until it changes.
   */
  function readPage() {
    const address = readAddress();
    const list = readTable();
    const repo = list?.repo ?? address?.repo;
    if (!address || !document.querySelector(SELECTOR)) return null;
    const known = readBranches(repo);
    if (!known) return null;
    const { branches, layers } = known;

    const target = address.rest ? resolve(address.rest, branches) : { ref: null, path: '' };
    if (!list && !address.rest) return last?.repo === repo ? last : null;
    const { ref, path } = list ? resolve(list.rest, branches) : target;
    const moving = target.path !== path || (target.ref !== null && target.ref !== ref);
    if (moving && last?.repo === repo && last.ref === ref && last.path === path) return Object.assign(last, { target: { ...target, folder: address.folder } });

    // `base` is the branch the layers are shown over; a layer opened by itself has none.
    const base = !isLayer(ref) ? ref : address.over && !isLayer(address.over) ? address.over : null;
    const shown = base === null ? [] : readShown(repo, layers);
    if (base !== null && base !== ref && !shown.includes(ref)) shown.push(ref);
    last = { repo, branches, layers, ref, path, base, shown, table: list?.table ?? null, target: { ref, path, folder: address.folder } };
    return last;
  }

  const linkTo = (page, ref, path, folder) =>
    `/${page.repo}/${folder ? 'tree' : 'blob'}/${encode(path ? `${ref}/${path}` : ref)}${isLayer(ref) && page.base ? `?${OVER}=${encodeURIComponent(page.base)}` : ''}`;

  let joined = { key: '' };

  /** The branch and its shown layers as one tree, with what is known so far: `loading` when something is missing, `whole` when it has the branch. */
  function joinFiles(page) {
    const sources = [page.base, ...page.shown];
    const trees = sources.map((ref) => readFiles(page.repo, ref));
    const known = { loading: trees.includes(undefined), whole: Boolean(trees[0]) };
    const key = JSON.stringify([page.repo, sources, trees.map((tree) => tree?.oid)]);
    if (joined.key === key) return Object.assign(joined, known);

    const root = { path: '', layer: null, folder: true, owners: [], children: new Map() };
    trees.forEach((tree, index) => {
      const owner = sources[index];
      for (const path of tree?.paths ?? []) {
        const way = [root];
        const names = path.split('/');
        for (let depth = 0; depth < names.length; depth += 1) {
          const folder = depth < names.length - 1;
          const { children } = way[depth];
          let node = children.get(names[depth]);
          // The first source keeps the path, also when one has a file where another has a folder.
          if (node && !(folder && node.folder)) break;
          if (!node) {
            node = { name: names[depth], path: names.slice(0, depth + 1).join('/'), layer: index ? owner : null, folder, key: sortKey(names[depth], folder), owners: [], children: folder ? new Map() : null };
            children.set(names[depth], node);
          }
          way.push(node);
          if (!folder) for (const { owners } of way) if (owners.at(-1) !== owner) owners.push(owner);
        }
      }
    });
    const find = (path) => (path ? path.split('/').reduce((node, name) => node?.children?.get(name), root) : root);
    joined = { key, root, find, ...known };
    return joined;
  }

  // ---------- moving between pages ----------

  // The last thing the person did: 'choose' a branch by its name, go through the 'history', or something else.
  // The branch menu loads the whole page again, so the choice is kept for the next one.
  let action = session.get('choosing') ? 'choose' : performance.getEntriesByType('navigation')[0]?.type === 'navigate' ? null : 'history';
  session.set('choosing', null);

  function onAction(event) {
    if (!event.isTrusted) return;
    const choosing = event.type !== 'popstate' && (event.target.closest?.('.gitlayer-menu')
      || (document.querySelector(`${SELECTOR}[aria-expanded="true"]`) && !event.target.closest?.('main')));
    action = choosing ? 'choose' : event.type === 'popstate' ? 'history' : null;
    session.set('choosing', choosing ? true : null);
  }

  /** The page this one was opened from, when it was in the same repository. Undefined when unknown. */
  function opener(repo) {
    if (!document.referrer.startsWith(`${location.origin}/`)) return undefined;
    const before = readAddress(new URL(document.referrer));
    const known = before?.over && before.repo === repo && readBranches(repo);
    return known ? { repo, branches: known.branches, ref: resolve(before.rest, known.branches).ref, base: before.over } : undefined;
  }

  /**
   * GitHub's own links lead to the layer by itself, and not all of them can be caught: its file tree, its tabs, a link opened in another tab.
   * When one of them is followed from a layer shown over a branch, the branch stays selected. Only choosing another one changes it.
   */
  function stayOver() {
    const address = readAddress();
    if (!address?.rest || action === 'history' || (address.over && action !== 'choose')) return;
    const from = last ?? opener(address.repo);
    if (!from?.base || from.base === from.ref || from.repo !== address.repo) return;
    const { ref, path } = resolve(address.rest, from.branches);
    const search = new URLSearchParams(location.search);
    if (action === 'choose' && ref !== from.ref) search.delete(OVER); // the branch menu keeps the rest of the address
    else if (action !== 'choose' && ref === from.ref && path) search.set(OVER, from.base);
    else return;
    history.replaceState(history.state, '', `${location.pathname}${search.size ? `?${search}` : ''}${location.hash}`);
  }

  /** Opens another file or folder the way GitHub does, without loading the whole page again. */
  function visit(href) {
    const { ref } = resolve(decode(new URL(href, location.origin).pathname).split('/').slice(4).join('/'), last?.branches ?? []);
    history.pushState({ usr: null, key: Math.random().toString(36).slice(2, 10), idx: (history.state?.idx ?? 0) + 1 }, '', href);
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    const address = location.href;
    // If GitHub did not follow, load the page the ordinary way.
    setTimeout(() => {
      const selector = document.querySelector(SELECTOR)?.getAttribute('aria-label') ?? '';
      if (location.href === address && !selector.startsWith(ref)) location.reload();
    }, 5000);
  }

  /** Inside a layer's folder, GitHub's own links lead further into the layer: take them back to the branch when it has the path. */
  function homeward(page, link) {
    const match = /^\/([^/]+\/[^/]+)\/(tree|blob)\/(.+)$/.exec(decode(link.pathname));
    if (match?.[1] !== page.repo) return null;
    const { ref, path } = resolve(match[3], page.branches);
    if (ref !== page.ref) return null;
    const node = joinFiles(page).find(path);
    return linkTo(page, node ? node.layer ?? page.base : ref, path, match[2] === 'tree') + link.hash;
  }

  function onClick(event) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
    const link = event.target.closest?.('a[href]');
    if (!link || link.target || !last || !document.querySelector('react-app[app-name="code-view"]')) return;
    let href = null;
    const own = link.hasAttribute('data-gitlayer-link');
    if (own) href = link.getAttribute('href');
    else if (last.base && last.base !== last.ref && link.closest(`${TABLE}, nav[data-testid="breadcrumbs"]`)) href = homeward(last, link);
    if (!href) return;
    event.preventDefault();
    if (!own) event.stopPropagation();
    closeMenu();
    if (href !== location.pathname + location.search) visit(href);
    // On phones the tree covers the page, and GitHub closes it once something is chosen.
    if (link.closest('.gitlayer-tree') && matchMedia('(width < 768px)').matches) document.querySelector('[data-testid="collapse-file-tree-button"]')?.click();
  }

  // ---------- names and notices ----------

  /** "layer/ia" becomes the layers icon and "ia" wherever GitHub names a branch. */
  function drawNames(page) {
    // The Branches pages show no files.
    const layersHere = () => page?.layers ?? readBranches(location.pathname.split('/').slice(1, 3).join('/'))?.layers ?? [];
    const places = `.ref-selector-button-text-container, :is([role="menuitemradio"], [role="option"]) [class*="HighlightedText"], [class*="prc-BranchName-BranchName"]`;
    for (let node of document.querySelectorAll(places)) {
      const selector = node.closest(SELECTOR);
      while (node.childNodes.length === 1 && node.firstElementChild) node = node.firstElementChild;
      let named = null;
      // While searching, GitHub splits the name to highlight what was typed: leave it whole.
      if (node.childNodes.length === 1 && node.firstChild.nodeType === Node.TEXT_NODE) {
        retext(node.firstChild, (original) => {
          if (selector && page?.base && original === page.ref) return page.base;
          if (on('names') && isLayer(original)) named = original;
          return named ? label(original) : original;
        });
      }
      if (node.hasAttribute('data-gitlayer-name') !== Boolean(named)) node.toggleAttribute('data-gitlayer-name', Boolean(named));
      if (named) setColor(node, colorOf(named, layersHere()));
    }
  }

  /** "4 Branches" becomes "2 Branches", because the layers are counted by their own button. */
  function drawCount(page) {
    const count = document.querySelector('.overview-ref-selector')?.parentElement?.parentElement?.querySelector('a[href$="/branches"] strong');
    const number = count?.firstChild;
    const word = count?.nextSibling;
    if (number?.nodeType !== Node.TEXT_NODE || !page) return;
    let left = null;
    retext(number, (original) => {
      const total = Number(original.replace(/\D/g, ''));
      if (!on('branches') || !total || total < page.layers.length) return original;
      left = total - page.layers.length;
      return original.replace(/[\d,.]+/, left.toLocaleString('en-US'));
    });
    if (word?.nodeType === Node.TEXT_NODE) retext(word, (original) => (left === null ? original : left === 1 ? 'Branch' : 'Branches'));
  }

  /** GitHub offers to create a README in any branch without one. A layer does not need it. */
  function drawReadme() {
    const table = document.querySelector(TABLE);
    let box = on('compare') && table && document.querySelector(`a[href*="/new/${PREFIX}"][href$="filename=README.md"]`);
    while (box && !box.parentElement.contains(table)) box = box.parentElement;
    hide('readme', box ? [box] : []);
  }

  /** Hides exactly these elements for this reason. They stay in place: GitHub keeps working with them. */
  function hide(reason, nodes) {
    for (const node of document.querySelectorAll(`[data-gitlayer-hidden="${reason}"]`)) if (!nodes.includes(node)) node.removeAttribute('data-gitlayer-hidden');
    for (const node of nodes) if (!node.hasAttribute('data-gitlayer-hidden')) node.setAttribute('data-gitlayer-hidden', reason);
  }

  // ---------- button ----------

  function makeButton(like, page, { text = false, className = '' } = {}) {
    const base = [...like.classList].filter((name) => text || !/ref-selector|width-full|RefSelector/.test(name)).join(' ');
    const button = element('button', {
      class: `${base} gitlayer-button ${className}`.trim(), 'data-size': 'medium', 'data-variant': like.dataset.variant,
      'data-no-visuals': text ? null : 'true', 'aria-label': text ? null : 'Layers',
      type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
    });
    if (text) {
      button.append(...[...like.childNodes].map((node) => node.cloneNode(true)));
      button.querySelector('svg')?.replaceWith(svg(LAYERS, 16));
      const count = element('strong', { class: 'color-fg-default' }, `${page.layers.length} `);
      (button.querySelector('[data-component="text"]') ?? button).replaceChildren(element('span', {}, count, page.layers.length === 1 ? 'Layer' : 'Layers'));
    } else button.append(svg(LAYERS, 16));
    button.addEventListener('click', () => (menu?.button === button ? closeMenu() : openMenu(button)));
    return button;
  }

  /** Each place keeps at most one button, shaped like the GitHub button that is already there. */
  function place(id, page, anchor, create, before = anchor) {
    const key = anchor ? [id, page.repo, page.layers.length, page.base === null].join(':') : null;
    const existing = document.querySelector(`.gitlayer-button[data-place^="${id}:"]`);
    if (existing && existing.dataset.place === key) return;
    existing?.remove();
    if (!anchor) return;
    const button = create(anchor);
    button.dataset.place = key;
    before.after(button);
  }

  function drawButtons(page) {
    const overview = page && document.querySelector('.overview-ref-selector');
    const links = [...(overview?.parentElement?.parentElement?.querySelectorAll('a[href$="/branches"]') ?? [])];
    // GitHub shows "4 Branches" on wide screens, only the icon on medium ones and nothing on phones.
    const wide = links.find((link) => !link.hasAttribute('aria-label'));
    const icon = links.find((link) => link.hasAttribute('aria-label'));
    place('wide', page, wide, (link) => makeButton(link, page, { text: true }));
    place('icon', page, icon, (link) => makeButton(link, page));

    const choosing = page && page.base !== null;
    const square = (className) => (like) => makeButton(like, page, { className: `gitlayer-square ${className}` });
    const side = choosing && document.querySelector('.react-repos-tree-pane-ref-selector');
    const head = choosing && document.getElementById('ref-picker-repos-header-ref-selector-wide');
    // The branch button may be grouped with "View file on default branch": stay outside of that group.
    const around = (like) => (like && (like.closest('[data-component="ButtonGroup"]') ?? like).parentElement);
    place('phone', page, choosing && icon, square('gitlayer-phone'), overview?.parentElement);
    place('side', page, side, square('ml-2'), around(side));
    place('head', page, head, square('mr-2'), around(head));

    const shown = String(Boolean(page?.shown.length));
    for (const button of document.querySelectorAll('.gitlayer-button')) if (button.dataset.shown !== shown) button.dataset.shown = shown;
  }

  // ---------- menu ----------

  let menu = null;

  function openMenu(button) {
    closeMenu();
    const page = readPage();
    if (!page) return;
    const box = element('div', { class: 'gitlayer-menu', role: 'dialog', 'aria-label': 'Layers' });
    document.body.append(box);
    menu = { box, button, address: location.href };
    button.setAttribute('aria-expanded', 'true');
    // On a layer's own page there is nothing to show over it, only the layer itself.
    fillMenu(page, page.base === null ? page.ref : 'layers');
    box.querySelector('input, a')?.focus({ preventScroll: true });
  }

  const iconButton = (name, icon, action, attributes = {}) => {
    const button = element('button', { type: 'button', 'aria-label': name, title: name, ...attributes }, svg(icon, 16));
    button.addEventListener('click', action);
    return button;
  };

  /** Shows the list of layers, the settings, or how to import: a layer, by its name, or all of them. */
  function fillMenu(page, view) {
    const go = (next) => () => { fillMenu(page, next); (menu.box.querySelector('.gitlayer-command button') ?? menu.box.querySelector('header button')).focus({ preventScroll: true }); };
    const settings = view === 'settings';
    const listed = view === 'layers' || settings;
    const title = settings ? 'GitLayer settings' : listed ? 'Layers' : view === 'all' ? 'Import all layers' : `Import ${label(view)}`;
    menu.box.replaceChildren(
      element('header', {},
        ...(listed || page.base === null ? [] : [iconButton('Back', BACK, go('layers'))]), element('span', {}, title),
        ...(listed ? [iconButton('Settings', GEAR, go(settings ? 'layers' : 'settings'), { 'aria-pressed': String(settings) })] : [])),
      ...(settings ? settingsPanel() : listed ? layersPanel(page, go) : importPanel(page, view)));
    placeMenu();
  }

  function checkbox(checked, change, attributes = {}) {
    const input = element('input', { type: 'checkbox', ...attributes });
    input.checked = checked;
    input.addEventListener('change', () => { change(input.checked); schedule(); });
    return input;
  }

  // The command goes to a terminal, and the name was chosen by whoever made the branch: nothing that a shell would read as its own.
  const isPlain = (layer) => /^[\p{L}\p{N}][\p{L}\p{N}._+/-]*$/u.test(label(layer));

  function importPanel(page, view) {
    const command = `git layer import ${location.origin}/${page.repo} ${view === 'all' ? '--all' : label(view)}`;
    const field = element('code', {}, command);
    let timer = 0;
    const copy = iconButton('Copy', COPY, async () => {
      try { await navigator.clipboard.writeText(command); } catch { getSelection().selectAllChildren(field); document.execCommand('copy'); }
      copy.replaceChildren(svg(CHECK, 16));
      for (const name of ['aria-label', 'title']) copy.setAttribute(name, 'Copied');
      copy.dataset.copied = '';
      clearTimeout(timer);
      timer = setTimeout(() => {
        copy.replaceChildren(svg(COPY, 16));
        for (const name of ['aria-label', 'title']) copy.setAttribute(name, 'Copy');
        delete copy.dataset.copied;
      }, 2000);
    });
    return [
      element('div', { class: 'gitlayer-command' }, field, copy),
      element('p', {}, `Run this in your project, to have ${view === 'all' ? 'these layers' : 'this layer'} there too. Only the files come, without the history.`),
      element('footer', {}, element('a', { href: 'https://github.com/rabrunos/GitLayer#install', class: 'Link--secondary' }, 'Needs GitLayer'),
        ...(page.base === null ? [element('a', { href: layersPage(page.repo), class: 'Link--secondary' }, 'All layers')] : [])),
    ];
  }

  function layersPanel(page, go) {
    const list = element('ul');
    for (const layer of page.layers) {
      const check = checkbox(page.shown.includes(layer), (checked) => {
        const others = readShown(page.repo, page.layers).filter((name) => name !== layer);
        saveShown(page.repo, checked ? [...others, layer] : others);
        // The open file goes away with its layer.
        if (!checked && page.ref === layer) visit(linkTo(page, page.base, '', true));
      }, { 'aria-label': `Show files from ${label(layer)}` });
      const link = element('a', { href: `/${page.repo}/tree/${encode(layer)}`, title: layer, 'data-gitlayer-link': true }, mark([layer], page.layers), label(layer));
      list.append(element('li', {}, element('label', {}, check), link, ...(isPlain(layer) ? [iconButton(`Import ${label(layer)}`, IMPORT, go(layer))] : [])));
    }
    const all = element('button', { type: 'button' }, 'Import all');
    all.addEventListener('click', go('all'));
    return [element('p', {}, 'Check a layer to show its files here.'), list, ...(page.layers.length > 1 ? [element('footer', {}, all)] : [])];
  }

  function settingsPanel() {
    const list = element('ul', {}, ...Object.entries(SETTINGS).map(([name, text]) => element('li', {}, element('label', {}, checkbox(on(name), (checked) => {
      if (checked) off.delete(name); else off.add(name);
      choices.set('off', off.size ? [...off] : null);
    }), text))));
    const version = typeof GM_info === 'object' ? GM_info?.script?.version : null;
    return [list, element('footer', {}, element('span', {}, version ? `Version ${version}` : 'View only'), element('a', { href: SOURCE, class: 'Link--secondary' }, 'Check for updates'))];
  }

  function placeMenu() {
    if (!menu) return;
    const anchor = menu.button.getBoundingClientRect();
    if (!menu.button.isConnected || !anchor.width) { closeMenu(); return; }
    const left = Math.max(16, Math.min(anchor.left, document.documentElement.clientWidth - menu.box.offsetWidth - 16));
    menu.box.style.left = `${left + scrollX}px`;
    menu.box.style.top = `${anchor.bottom + 4 + scrollY}px`;
  }

  function closeMenu(refocus = false) {
    if (!menu) return;
    const { box, button } = menu;
    menu = null;
    box.remove();
    button.setAttribute('aria-expanded', 'false');
    if (refocus) button.focus({ preventScroll: true });
  }

  // ---------- file list ----------

  /** What the shown layers add to the current folder, when the list does not have it already. Undefined while loading. */
  function layerEntries(page, here, taken) {
    if (page.shown.some((layer) => layer !== page.ref && readFiles(page.repo, layer) === undefined)) return undefined;
    return [...here?.children?.values() ?? []].filter(({ name, layer }) => layer && layer !== page.ref && !taken.has(name)).map(({ name, layer, folder, owners }) => {
      const commits = load(`/${page.repo}/tree-commit-info/${encode(page.path ? `${layer}/${page.path}` : layer)}`)?.entries;
      return { name, layer, folder, owners, commit: commits?.[name] };
    });
  }

  function makeRow(page, { name, layer, folder, owners, commit }) {
    const nameCell = (className, span) => {
      const link = element('a', {
        class: 'Link--primary', title: name, 'aria-label': `${name}, (${folder ? 'Directory' : 'File'}), from ${owners.join(', ')}`,
        href: linkTo(page, layer, page.path ? `${page.path}/${name}` : name, folder), 'data-gitlayer-link': true,
      }, name);
      return element('td', { class: className, colspan: span }, element('div', { class: 'react-directory-filename-column' },
        folder ? svg(FOLDER, 16, 'octicon-file-directory-fill icon-directory') : svg(FILE, 16, 'octicon-file color-fg-muted'),
        element('div', { class: 'overflow-hidden' }, element('div', { class: 'react-directory-filename-cell gitlayer-name' },
          element('div', { class: 'react-directory-truncate' }, link), mark(owners, page.layers)))));
    };
    const message = element('div', { class: 'react-directory-commit-message' });
    const age = element('div', { class: 'react-directory-commit-age' });
    if (commit) {
      const text = plainText(commit.shortMessageHtmlLink?.value ?? commit.shortMessageHtmlLink);
      message.append(element('a', { class: 'Link--secondary', title: text, href: commit.url }, text));
      if (commit.date) age.append(makeTime(commit.date));
    }
    return element('tr', { class: 'react-directory-row', 'data-gitlayer': layer, 'data-key': sortKey(name, folder) },
      nameCell('react-directory-row-name-cell-small-screen', 2), nameCell('react-directory-row-name-cell-large-screen', 1),
      element('td', { class: 'react-directory-row-commit-cell' }, element('div', {}, message)), element('td', {}, age));
  }

  /** The mark of a row that GitHub made. It is only attributes, drawn by the style, so that GitHub can keep working with the row. */
  function markRow(row, made) {
    if (row.dataset.gitlayerMark !== made?.kind) { if (made) row.dataset.gitlayerMark = made.kind; else delete row.dataset.gitlayerMark; }
    if (made) setColor(row, made.color); else row.style.removeProperty('--gitlayer-color');
    for (const cell of row.querySelectorAll('.react-directory-filename-cell')) if (cell.title !== (made?.title ?? '')) cell.title = made?.title ?? '';
  }

  let drawnRows = '';

  function drawTable(page) {
    const table = page?.table;
    const body = table?.tBodies[0];
    const old = [...document.querySelectorAll('tr[data-gitlayer]')];
    const clear = () => { drawnRows = ''; for (const row of old) row.remove(); };
    if (!body || !page.shown.length) {
      clear();
      for (const row of document.querySelectorAll('tr[data-gitlayer-mark]')) markRow(row, null);
      return;
    }

    const here = joinFiles(page).find(page.path);
    const own = [...body.querySelectorAll('tr.react-directory-row:not([data-gitlayer])')].map((row) => {
      // GitHub joins folders that hold a single folder ("a/b/c"); only the first name belongs to this list.
      const name = row.querySelector('a.Link--primary')?.textContent.trim().split('/')[0] ?? '';
      const folder = Boolean(row.querySelector('.icon-directory'));
      const inside = folder ? here?.children?.get(name)?.owners ?? [] : [];
      markRow(row, describe([page.ref, ...inside.filter((ref) => ref !== page.ref)], page.layers));
      return { row, name, key: sortKey(name, folder) };
    });
    const entries = layerEntries(page, here, new Set(own.map(({ name }) => name)));
    const state = JSON.stringify([page.repo, page.ref, page.path, page.base, own.map(({ key }) => key), entries, page.layers]);
    // GitHub may have drawn the list again without these rows, or left them behind in another one.
    if (state === drawnRows && old.length === entries?.length && old.every((row) => row.parentElement === body)) return;
    clear();
    if (!entries) return;
    const rows = [...own, ...entries.map((entry) => ({ entry, key: sortKey(entry.name, entry.folder) }))].sort(byKey);
    // From the end, so that each new row goes right before one that is already in place.
    let next = own.at(-1).row.nextSibling;
    for (const { row, entry } of rows.reverse()) {
      if (row) next = row;
      else { const added = makeRow(page, entry); body.insertBefore(added, next); next = added; }
    }
    drawnRows = state;
  }

  // ---------- file tree ----------

  let tree = null; // { repo, open, active, state, top }

  /** Replaces GitHub's tree, while layers are shown, with one that has the branch and its layers together. */
  function drawTree(page) {
    const nav = document.querySelector(TREE);
    const native = nav?.querySelector('ul[role="tree"]:not(.gitlayer-tree)');
    let list = nav?.querySelector('.gitlayer-tree');
    // Also where there is no tree, so that it is ready when the first file or folder is opened.
    const files = page?.shown.length ? joinFiles(page) : null;
    if (!nav || (files?.loading && list)) return;
    if (!files?.whole || files.loading) { list?.remove(); hide('tree', []); return; }

    if (tree?.repo !== page.repo) tree = { repo: page.repo, open: new Set(session.get(`open:${page.repo}`) ?? []), active: null, state: '', top: 0 };
    let created = false;
    if (!list) {
      list = element('ul', { class: 'gitlayer-tree', role: 'tree', 'aria-label': 'Files' });
      list.addEventListener('click', onTreeClick);
      list.addEventListener('keydown', onTreeKey);
      for (const item of native?.querySelectorAll('[aria-expanded="true"][id$="-item"]') ?? []) tree.open.add(item.id.slice(0, -5));
      nav.append(list);
      created = true;
    }
    hide('tree', native ? [native] : []);

    const { path: active, folder } = page.target;
    const moved = tree.active !== active;
    if (moved) {
      const names = active.split('/');
      for (let depth = folder ? names.length : names.length - 1; depth > 0; depth -= 1) tree.open.add(names.slice(0, depth).join('/'));
      tree.active = active;
    }
    const state = JSON.stringify([files.key, active, [...tree.open], page.layers]);
    if (created || state !== tree.state) {
      const focused = list.contains(document.activeElement) ? document.activeElement.dataset.path : null;
      const items = [];
      const add = (node, level) => {
        node.sorted ??= [...node.children.values()].sort(byKey);
        for (const child of node.sorted) {
          items.push(makeItem(page, child, level, child.path === active));
          if (child.folder && tree.open.has(child.path)) add(child, level + 1);
        }
      };
      add(files.root, 1);
      (items.find((item) => item.dataset.path === (focused ?? active)) ?? items[0])?.setAttribute('tabindex', '0');
      list.replaceChildren(...items);
      if (focused !== null) list.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
      tree.state = state;
      session.set(`open:${page.repo}`, [...tree.open]);
    }
    if (created || moved) reveal(list, created);
  }

  function makeItem(page, node, level, current) {
    const open = node.folder && tree.open.has(node.path);
    const layered = node.owners.some(isLayer);
    return element('li', {
      class: 'gitlayer-item', role: 'treeitem', tabindex: '-1', style: `--level: ${level}`, 'data-path': node.path, 'aria-level': level,
      'aria-expanded': node.folder ? String(open) : null, 'aria-current': current ? 'true' : null,
    },
    element('span', { class: 'gitlayer-toggle' }, ...(node.folder ? [svg(CHEVRON, 12)] : [])),
    element('a', { class: 'gitlayer-entry', tabindex: '-1', 'data-gitlayer-link': true, title: layered ? `${node.name} (${node.owners.join(', ')})` : node.name, href: linkTo(page, node.layer ?? page.base, node.path, node.folder) },
      node.folder ? svg(open ? FOLDER_OPEN : FOLDER, 16, 'icon-directory') : svg(FILE, 16),
      element('span', {}, node.name), ...(layered ? [mark(node.owners, page.layers)] : [])));
  }

  function scroller(node) {
    let parent = node.parentElement;
    while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement;
    return parent;
  }

  /** Keeps the position GitHub loses when it draws the panel again, and brings the open file into view. */
  function reveal(list, restore) {
    const box = scroller(list);
    if (!box || box === document.documentElement || box === document.body) return;
    if (restore && tree.top) box.scrollTop = tree.top;
    const item = list.querySelector('[aria-current]')?.getBoundingClientRect();
    const frame = box.getBoundingClientRect();
    if (item && (item.top < frame.top || item.bottom > frame.bottom)) box.scrollTop += item.top - frame.top - frame.height / 3;
  }

  function toggleItem(item, open = item.getAttribute('aria-expanded') !== 'true') {
    if (open) tree.open.add(item.dataset.path); else tree.open.delete(item.dataset.path);
    draw();
  }

  function onTreeClick(event) {
    const item = event.target.closest('.gitlayer-item');
    if (!item?.hasAttribute('aria-expanded')) return;
    if (event.target.closest('.gitlayer-toggle') || item.hasAttribute('aria-current')) toggleItem(item);
  }

  function onTreeKey(event) {
    const item = event.target.closest('.gitlayer-item');
    if (!item || event.ctrlKey || event.metaKey || event.altKey) return;
    const items = [...item.parentElement.children];
    const index = items.indexOf(item);
    const level = Number(item.getAttribute('aria-level'));
    const expanded = item.getAttribute('aria-expanded');
    let next = null;
    switch (event.key) {
      case 'ArrowDown': next = items[index + 1]; break;
      case 'ArrowUp': next = items[index - 1]; break;
      case 'Home': next = items[0]; break;
      case 'End': next = items.at(-1); break;
      case 'ArrowRight': if (expanded === 'false') toggleItem(item, true); else if (expanded) next = items[index + 1]; break;
      case 'ArrowLeft':
        if (expanded === 'true') toggleItem(item, false);
        else next = items.slice(0, index).reverse().find((other) => Number(other.getAttribute('aria-level')) < level);
        break;
      case 'Enter': case ' ': item.querySelector('a').click(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!next) return;
    item.setAttribute('tabindex', '-1');
    next.setAttribute('tabindex', '0');
    next.focus();
  }

  // ---------- "Branches" pages ----------

  const rowLayer = (row) => {
    const match = /\/tree\/(layer\/.+)$/.exec(decode(row.querySelector('a[href*="/tree/"]')?.pathname ?? ''));
    return match?.[1] ?? null;
  };

  function drawBranches() {
    const match = /^\/([^/]+\/[^/]+)\/branches(?:\/(\w+))?\/?$/.exec(location.pathname);
    const known = match && on('branches') ? readBranches(match[1]) : null;
    const rows = new Map();
    const native = [...document.querySelectorAll(`${SECTION}:not([data-gitlayer-section])`)];
    const overview = match && !match[2] && on('branches') ? native.find((section) => section.querySelector('table[aria-labelledby="default" i]')) : null;
    if (overview) {
      for (const section of native) for (const row of section.querySelectorAll('tbody tr')) {
        const layer = rowLayer(row);
        if (layer && !rows.has(layer)) rows.set(layer, { row, section });
      }
    }
    drawSection(match?.[1], overview, native, rows, known);
    if (match) drawSidebar(match[1], match[2], Boolean(known));
  }

  /** The layers of the overview, in a section of their own, as exact copies of the rows GitHub made for them. */
  function drawSection(repo, overview, native, rows, known) {
    const old = document.querySelector('[data-gitlayer-section]');
    if (!rows.size) { old?.remove(); hide('branches', []); return; }
    const layers = [...rows.keys()].sort();
    const more = Boolean(known && known.layers.length > layers.length);
    const state = JSON.stringify([more, ...layers.map((layer) => rows.get(layer).row.outerHTML.replace(' data-gitlayer-hidden="branches"', ''))]);
    if (sectionState !== state || old?.previousElementSibling !== overview) {
      old?.remove();
      const section = rows.get(layers[0]).section.cloneNode(true);
      section.dataset.gitlayerSection = '';
      section.removeAttribute('data-gitlayer-hidden');
      section.querySelector('h2, h3').textContent = 'Layers';
      section.querySelector('th').textContent = 'Layer';
      const table = section.querySelector('table');
      const container = table.closest('[class*="TableContainer"]');
      while (container?.nextSibling) container.nextSibling.remove();
      table.tBodies[0].replaceChildren(...layers.map((layer) => {
        const row = rows.get(layer).row.cloneNode(true);
        row.removeAttribute('data-gitlayer-hidden');
        row.dataset.gitlayerRow = layer;
        const name = row.querySelector('a[href*="/tree/"]');
        (name.querySelector('[title]') ?? name).textContent = layer;
        for (const button of row.querySelectorAll('button')) button.title = button.nextElementSibling?.textContent ?? '';
        return row;
      }));
      for (const node of section.querySelectorAll('[id]')) node.removeAttribute('id');
      section.querySelector('h2, h3').id = 'gitlayer-title';
      table.setAttribute('aria-labelledby', 'gitlayer-title');
      if (more) section.append(element('a', { class: 'Link--secondary f6', href: layersPage(repo) }, 'View more layers'));
      section.addEventListener('click', forward);
      overview.after(section);
      sectionState = state;
    }
    const hidden = [...rows.keys()].length ? native.flatMap((section) => {
      const all = [...section.querySelectorAll('tbody tr')];
      const mine = all.filter(rowLayer);
      return mine.length && mine.length === all.length ? [...mine, section] : mine;
    }) : [];
    hide('branches', hidden);
  }

  let sectionState = '';

  /** GitHub's own buttons do the work: a click on a copied one is passed to the original of the same branch. */
  function forward(event) {
    const button = event.target.closest('button');
    const copy = button?.closest('tr');
    if (!copy) return;
    const index = [...copy.querySelectorAll('button')].indexOf(button);
    for (const row of document.querySelectorAll(`${SECTION}:not([data-gitlayer-section]) tbody tr`)) {
      if (rowLayer(row) !== copy.dataset.gitlayerRow) continue;
      const original = row.querySelectorAll('button')[index];
      if (original?.dataset.telemetryAction === button.dataset.telemetryAction) original.click();
      return;
    }
  }

  /** Adds "Layers" to the side of the Branches pages. It opens GitHub's own list, searching for `layer/`. */
  function drawSidebar(repo, page, active) {
    const all = document.querySelector('[data-component="Sidebar.Item"] a[href$="/branches/all"]');
    const item = all?.parentElement;
    const viewing = active && page === 'all' && (new URLSearchParams(location.search).get('query') ?? '').startsWith(PREFIX);
    let mine = document.querySelector('[data-gitlayer-nav]');
    const title = document.querySelector('h1[data-component="PH_Title"]')?.firstChild;
    if (title?.nodeType === Node.TEXT_NODE) retext(title, (original) => (viewing ? 'Layers' : original));
    if (!item || !active) { mine?.remove(); return; }
    if (!mine) {
      mine = item.cloneNode(true);
      mine.dataset.gitlayerNav = '';
      delete mine.dataset.gitlayerCurrent;
      for (const node of [mine, mine.firstElementChild]) node.classList.remove(...current(node));
      while (mine.children.length > 1) mine.lastElementChild.remove();
      const link = mine.firstElementChild;
      link.removeAttribute('aria-current');
      link.setAttribute('href', layersPage(repo));
      link.querySelector('svg').replaceWith(svg(LAYERS, 16));
      link.lastElementChild.textContent = 'Layers';
      item.parentElement.firstElementChild.after(mine);
    }
    // GitHub marks "All" as the current page: the mark moves to "Layers" and back.
    for (const [node, copy] of [[item, mine], [all, mine.firstElementChild]]) {
      const names = current(node);
      if (viewing && names.length) {
        node.dataset.gitlayerCurrent = names.join(' ');
        node.classList.remove(...names);
        copy.classList.add(...names);
      } else if (!viewing && node.dataset.gitlayerCurrent) {
        const kept = node.dataset.gitlayerCurrent.split(' ');
        delete node.dataset.gitlayerCurrent;
        copy.classList.remove(...kept);
        if (page === 'all') node.classList.add(...kept);
      }
    }
    for (const [link, marked] of [[mine.firstElementChild, viewing], [all, page === 'all' && !viewing]]) {
      if (link.hasAttribute('aria-current') === marked) continue;
      if (marked) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    }
  }

  const current = (node) => [...node.classList].filter((name) => name.startsWith('current'));

  // ---------- drawing ----------

  let style = null;
  let scheduled = false;

  /** Asks early for what the page will need, so that layers are there when GitHub's content appears. */
  function prepare() {
    const address = readAddress();
    const name = document.querySelector('meta[name="octolytics-dimension-repository_nwo"]')?.content;
    if (!address || name?.toLowerCase() !== address.repo.toLowerCase()) return;
    const known = readBranches(address.repo);
    if (known) for (const layer of readShown(address.repo, known.layers)) readFiles(address.repo, layer);
  }

  function draw() {
    scheduled = false;
    const root = document.documentElement;
    if (!root) return;
    if (!style?.isConnected) root.append(style ??= element('style', {}, STYLE));
    const disabled = [...off].join(' ') || null;
    if (root.getAttribute('data-gitlayer-off') !== disabled) { if (disabled) root.setAttribute('data-gitlayer-off', disabled); else root.removeAttribute('data-gitlayer-off'); }

    let page = null;
    try { stayOver(); page = readPage(); if (!page) prepare(); } catch (error) { console.debug('GitLayer:', error); }
    const over = Boolean(page?.base && page.base !== page.ref);
    if (root.hasAttribute('data-gitlayer-over') !== over) root.toggleAttribute('data-gitlayer-over', over);
    if (over) setColor(root, colorOf(page.ref, page.layers)); // the open file is of this layer
    if (menu && menu.address !== location.href) closeMenu();
    // One part that no longer fits GitHub's page must not stop the others.
    for (const part of [drawButtons, drawCount, drawReadme, drawTable, drawTree, drawBranches, drawNames, placeMenu]) {
      try { part(page); } catch (error) { console.debug('GitLayer:', part.name, error); }
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(draw);
  }

  new MutationObserver(schedule).observe(document, { childList: true, subtree: true, characterData: true });
  addEventListener('popstate', schedule);
  for (const type of ['popstate', 'pointerdown', 'keydown']) addEventListener(type, onAction, true);
  addEventListener('resize', schedule);
  addEventListener('click', onClick, true);
  addEventListener('scroll', (event) => {
    placeMenu();
    if (tree && event.target.querySelector?.('.gitlayer-tree') && event.target !== document) tree.top = event.target.scrollTop;
  }, { passive: true, capture: true });
  addEventListener('keydown', (event) => { if (event.key === 'Escape' && menu) { event.stopPropagation(); closeMenu(true); } }, true);
  addEventListener('pointerdown', (event) => {
    if (menu && !menu.box.contains(event.target) && !menu.button.contains(event.target)) closeMenu();
  }, true);
  draw();
})();
