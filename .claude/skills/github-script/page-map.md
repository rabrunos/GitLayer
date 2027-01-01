# Map of GitHub for the script

What has already been checked on the site, so that nobody has to find it out again. All of this is internal to GitHub and can change without notice. When you learn something new or find a difference, fix it here together with the script.

Checked on 2026-12-29 and 2027-01-01 with public repositories, signed out, in Edge 159. Use `rabrunos/GitLayer`, which has layers of its own. What only appears to the owner was seen in screenshots.

## Widths

| Window width | Branch selector row on the main page | Elsewhere |
| --- | --- | --- |
| 1012 px or more | "4 Branches", "0 Tags" with text | "About" at the right; file tree open at the side from 1280 px |
| 544 to 1011 px | Branches and Tags as icons only (42 px each) | From 768 px the file tree opens over the page and stays open after a click |
| less than 544 px | Branches and Tags are gone; they move to the `⋯` menu, without a count | Table uses the `small-screen` cell |

- Buttons are 32 px high and 8 px apart. An icon-only button is 32 px wide.
- At 768 px or less, the main page shows only 10 rows and the "View all files" button.
- Below 768 px the file tree takes the whole page, and GitHub closes it once a file or folder is chosen.
- A table row is about 41 px high. A tree item is 32 px high, 8 px further in for each level, with a 4 × 24 px blue bar at -8 px on the current one.
- In a folder at 390 px, GitHub itself lets the table and the `⋯` touch the edge of the screen.
- The Branches tables use the grid `minmax(max-content, 1fr) 180px 125px 150px 125px 70px` and scroll sideways when they do not fit.

## Elements

Classes with a suffix, such as `Box_3__YmizrJ` or `prc-Flash-Flash-q6HW0`, change with each version. Use `data-component`, `data-testid`, `id`, `aria-*`, the address of a link or, as a last resort, the stable part of the class (`[class*="SectionContainer"]`).

### Main page, folders and files

| What | How to find it |
| --- | --- |
| Branch selector, main page | `.overview-ref-selector` |
| Branch selector, tree at the side | `.react-repos-tree-pane-ref-selector` |
| Branch selector, tree closed or phone | `#ref-picker-repos-header-ref-selector-wide` |
| Branch selector, Commits page | `#ref-picker-commits` |
| Name inside any of them | `.ref-selector-button-text-container` |
| Open branch | `aria-label` of the selector: `main branch`, `layer/ai branch` |
| "View file on default branch" (`‹`) | Next to the selector, inside a `[data-component="ButtonGroup"]` that only exists outside the default branch. Its last child stretches |
| Items of the branch menu | `li[role="menuitemradio"] [class*="HighlightedText"]`. While searching, the name is split into several nodes |
| Branches and Tags links | `a[href$="/branches"]` and `a[href$="/tags"]` in the selector's row; the icon-only version has an `aria-label` |
| File table | `table[aria-labelledby="folders-and-files"]` |
| Row | `tr.react-directory-row`; a folder has `.icon-directory`; name in `a.Link--primary[title]` |
| "View all files" on phones | Rows with `truncate-for-mobile`; pressing it only removes that class, and no element is created or removed |
| File tree | `nav[aria-label="File Tree Navigation"] ul[role="tree"]`; item `li#<path>-item`. The items are not links: GitHub navigates by itself |
| Open menus, such as the branch menu | In a portal outside `<main>`; items `li[role="menuitemradio"]` |
| Button that closes the tree | `[data-testid="collapse-file-tree-button"]`. Below 1280 px it does not save a preference |
| Title of a file | `h1[id*="file-name-id"]`. A folder has none |
| "Ahead/behind" comparison and "Contribute" | `[class*="BranchInfoBarContainer"]` |
| "Add a README" (owner only) | Link `/new/<branch>?filename=README.md`; the box is a sibling of the one that holds the table |

- The order is Git's: folders first, compared as `name/`; then files, by character code. That is why `geppio-editor` comes before `geppio`.
- Folders that only contain another folder appear joined in one row (`a/b/c`).
- In a folder, the first row is ".." and does not have the `react-directory-row` class.

### "Had recent pushes" notice (signed in only)

Appears on the main page, on the branch's page and in Pull requests. There is one `[data-component="Flash"]` (not a Banner) per branch, with `a.text-bold` to `/<owner>/<repo>/tree/<branch>` and a "Compare & pull request" button. The slashes of the branch name are not encoded in the address. The data comes from `/<owner>/<repo>/recently-touched-branches`, which is always empty when signed out.

### Branches

- Each list is a `[class*="SectionContainer"]` with a title and a table. The default one has `aria-labelledby="default"`, in lower case; the others use `Active` and, when signed in, there is also "Your branches".
- Branch name: `a[class*="prc-BranchName-BranchName"] > div[title]`.
- The Active, Stale, Yours and All pages have a single table, without sections.
- Side menu: `[data-component="Sidebar.Item"] a[href$="/branches/all"]`. The current item has classes that start with `current` and `aria-current="page"`.
- Page title: `h1[data-component="PH_Title"]`.
- The `⋯` menu is placed with CSS anchor positioning: the button has an `anchor-name` in its `style`. A copy of the row keeps it, so the menu opens at the copy while the original row is hidden.
- `data-telemetry-action` tells the buttons of a row apart.

### Signed in as the owner

The main page has "Add file" between "Go to file" and "Code". The side tree has a `+` attached to the magnifying glass. The header has more tabs.

## Addresses to read

All of them are `GET` requests to `github.com`, with `Accept: application/json` and `X-Requested-With: XMLHttpRequest`. The browser sends the session by itself.

| Address | Answer | Note |
| --- | --- | --- |
| `/<owner>/<repo>/refs?type=branch` | `{refs: [names]}` | Every branch |
| `/<owner>/<repo>/latest-commit/<branch>` | `{oid, url, date, shortMessageHtmlLink}` | |
| `/<owner>/<repo>/tree-list/<oid>` | `{paths: [paths]}` | Needs the SHA; answers 400 to a branch name |
| `/<owner>/<repo>/tree-commit-info/<branch>[/folder]` | `{entries: {name: {url, date, shortMessageHtmlLink}}}` | Only the items of that folder |
| `/<owner>/<repo>/branches` | `payload.branches.{default, yours, active}` | With the author and the date of the push |
| `/<owner>/<repo>/branches/all?query=layer/` | `payload.{branches, has_more}` | 20 per page; without the author and with the date of the commit |

`meta[name="octolytics-dimension-repository_nwo"]` says early on which repository the page is about.

## How the page behaves

- **React takes over late.** The HTML arrives ready, but React only takes control 0.2 to 0.8 s later, even after the `load` event, and then draws its part again. Whatever was added before is lost. The script adds its elements right away and puts them back in the same frame, before anything is painted, so nothing flickers.
- **Two kinds of navigation.** Folders and files change without loading the page; opening Branches from the main page loads it again. The address changes before the content does, so the list itself has to say which folder it shows.
- **Opening a page without reloading:** `history.pushState({usr: null, key, idx})` followed by a `popstate` event. It works between branches too, and extra address parameters are kept. The script uses `?gitlayer=main` in the files of a layer to remember which branch is around them.
- **GitHub's own links lose `?gitlayer=`**: its file tree, the Code and Blame tabs of a file, and a link opened in a new tab, where only `document.referrer` still has it. `stayOver()` puts it back, so the branch stays selected.
- **The branch menu keeps the parameters and loads the whole page.** Choosing another branch has to take `?gitlayer=` away, and what the script knows about the click is gone by then: it goes through `sessionStorage`.
- **Do not remove or replace GitHub's elements.** Hide them with an attribute or change only the text: React keeps a reference to each one, and may write the text again.
- **Every change must be repeatable and reversible,** and must do nothing when it is already right. Otherwise the observer enters a loop.
- **CSP:** external scripts and `eval` are blocked; inline styles and `data:` images are accepted. Do not use `innerHTML`.
- **Colors, corners, letters and heights:** use the site's variables, never a fixed number or a copied class. Classes change their names in each version, and the variables do not. The boxes of the branch menu and of the green Code button use `--overlay-bgColor`, `--shadow-floating-small` and `--borderRadius-large`; also useful are `--borderRadius-medium`, `--text-body-size-medium` (14 px), `--text-body-size-small` (12 px), `--control-medium-size` (32 px) and `--control-minTarget-coarse` (44 px).
- **The green Code button's box** is the model for ours: 14 px letters, the line before the last part goes from side to side, and the address is in a 32 px field with the copy button next to it. Measured on 2027-01-01.
- **The color of a layer** is generated from its name, in `oklch()`, with the lightness of `--fgColor-muted` plus a tone, so it follows the theme. `paint()` compares the layers of the repository and gives the next color of its own name to one that comes too close to another. There is no list of colors, and nobody chooses one. In 1,500 random sets of each size, up to 8 layers were always at least 0.08 apart, and with 16 the closest pair had 0.059. A browser without `oklch()` shows the gray of the site.
- **The mark on GitHub's own rows** is an attribute of the `tr` and a `::after` in the style. Nothing is put inside the row, because React draws it again.
- **`.octicon` forces `fill: currentColor`** and fills in the Lucide icon, which is only an outline.
- **Background tabs:** `requestAnimationFrame` does not run until the tab is opened. An automatic test in a hidden tab looks broken because of that.

## Check before publishing

There is no automated test, because the page is GitHub's. Raise `@version`, then check on `rabrunos/GitLayer`:

1. Main page at 1280, 800, 390 and 320 px, in the light and dark themes. On a phone, also "View all files".
2. Check and uncheck layers; turn each setting off and on. Nothing may stay marked when no layer is checked.
3. The four marks, in the list and in the tree: one layer, one layer and the branch, more than one, more than one and the branch. To have them all without changing a repository, add paths to the answer of `tree-list` in the test browser.
4. `docs` and `docs/images`, going in and back without a reload. Layers must stay on screen while the page changes.
5. A file of the branch and a file of a layer, opened from the list and from the tree, at 1280 and 390 px, also in a new tab and through Code and Blame: the branch stays selected. Choosing another branch or layer in the branch menu leaves it. Uncheck the layer of the open file.
6. Import, from a layer and all of them: the command, the copy button and the text selected by hand. Paste it in a terminal once.
7. A layer's own page, the branch menu, Commits, Branches, and Layers in the side menu. The copied `⋯` must open in place.
8. A repository without layers: nothing may change.
9. Signed in as the owner: pull request notice on the main page and in Pull requests, "Add a README", and a private repository.
