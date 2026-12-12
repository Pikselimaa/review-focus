# Review Focus

Review agent-written changes faster:

> **Beta.** Questions, bugs and ideas: [open an issue](https://github.com/VesiHiisinen/review-focus/issues).

1. **Highlights every line changed vs a base branch**, right in the normal editor. Gutter, right bar: green = added, blue = modified, red triangle = lines deleted below. Same comparison as a GitLab MR (working tree vs the merge base of `HEAD` and the base branch), including uncommitted and untracked files. Also marked in the scrollbar.
2. **Shows a focus map** of where to spend review effort when a change is big (default: over 100 changed lines). Gutter, left bar: red = focus (the lines also get a faint red background), amber = check, light grey = skim. Hover explains why. Nothing is drawn over the code text.
3. **Flags gaps in the map**: changed lines that no map area covers get a dashed grey bar, and the panel lists them ("N changed lines not in the map"). A complete map has none.

## Where things are

- **Source Control → Review Focus** panel: base branch, totals, focus map, changed files (+/−, a "reviewed" checkbox per file, inline "Open Diff vs Base").
- **Status bar**: `+844 −3 vs feat/new-checkout · 🔴5`. Click to open the panel.
- **Alt+F3 / Shift+Alt+F3**: next / previous change in the current file.
- **Command palette**: `Review Focus: Choose Base Branch`, `Refresh`, `Open Diff vs Base for Current File`.

## Base branch

Chosen per branch (`Choose Base Branch`, remembered per workspace). Fallbacks: setting `reviewFocus.defaultBase`, then `origin/HEAD`, then `origin/master`.

## Focus map format

The map lives inside the git directory, so it is never committed: `<git-dir>/review-focus/map.json` (normally `.git/review-focus/map.json`). The extension reloads it when it changes.

```json
{
  "base": "origin/feat/new-checkout",
  "head": "<full commit sha the map was written for>",
  "createdAt": "2026-11-04",
  "summary": "One or two sentences: how much needs real attention and what can be skimmed.",
  "areas": [
    {
      "file": "app/Http/Controllers/Example.php",
      "start": 96,
      "end": 118,
      "priority": "focus",
      "title": "Short label",
      "reason": "Why a human should look here, and what to check."
    }
  ]
}
```

- `priority`: `focus` (must read carefully: security, access control, personal data, raw SQL, migrations), `check` (read once), `skim` (glance or skip).
- A map should cover **every** changed line (blank lines and imports included), so nothing falls through; gaps are flagged.
- Line numbers refer to the working tree at `head`. If `HEAD` moves, the panel warns that the map may be stale.

## Notes

- Decorations refresh on save and when git state changes (commit, checkout, staging). While typing, markers stay where they were until you save.
- VS Code's own git gutter markers (vs last commit) still show. To see only Review Focus markers: `"scm.diffDecorations": "none"`.

## Development

```
node test/run.js <repo> <baseRef>          # git logic, unit + real repo
node test/smoke.js <repo> <baseRef> [file] # extension against a fake vscode API
node scripts/gen-icons.js                  # regenerate media/gutter/*.svg
npx @vscode/vsce package                   # build .vsix
```

## Install

<!-- Marketplace listing goes live on first publish; link 404s until then. -->
Install from the VS Code Marketplace: <https://marketplace.visualstudio.com/items?itemName=villevettenranta.review-focus>
