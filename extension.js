const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const gitlib = require("./lib/git");

const BASE_SCHEME = "review-focus-base";
const PRIORITY_ORDER = { focus: 0, check: 1, skim: 2 };
const PRIORITY_LABEL = { focus: "🔴 Focus", check: "🟡 Check", skim: "⚪ Skim" };
const PRIORITY_HINT = {
    focus: "Read carefully.",
    check: "Read once.",
    skim: "Safe to skim or skip.",
};

let state = {
    info: null, // { root, gitDir, branch, head }
    base: null,
    result: null, // computeChanges() result
    byPath: new Map(),
    map: null,
    unmapped: [], // [{ path, ranges, lines }] changed lines no map area covers
    error: null,
};
let context;
let decorations;
let treeProvider;
let statusItem;
let refreshTimer;

function config() {
    return vscode.workspace.getConfiguration("reviewFocus");
}

const CHANGE_KINDS = ["added", "modified", "deleted", "none"];
const PRIORITY_KINDS = ["focus", "check", "skim", "unmapped", "none"];
const PRIORITY_RULER = {
    focus: "rgba(248,81,73,0.9)",
    check: "rgba(210,153,34,0.9)",
    skim: "rgba(175,184,193,0.7)",
    unmapped: "rgba(139,148,158,0.9)",
};

/**
 * Decoration types. Everything visual lives in the gutter, background or scrollbar, never
 * on top of the text: one combined gutter icon per (change kind, priority) pair, because
 * VS Code shows a single gutter icon per line.
 */
function makeDecorations() {
    const showBg = config().get("lineBackground");
    const gutter = {};
    for (const change of CHANGE_KINDS) {
        for (const priority of PRIORITY_KINDS) {
            if (change === "none" && priority === "none") continue;
            gutter[`${change}-${priority}`] = vscode.window.createTextEditorDecorationType({
                gutterIconPath: vscode.Uri.file(path.join(context.extensionPath, "media", "gutter", `${change}-${priority}.svg`)),
                gutterIconSize: "contain",
                overviewRulerColor: PRIORITY_RULER[priority],
                overviewRulerLane: PRIORITY_RULER[priority] ? vscode.OverviewRulerLane.Right : undefined,
            });
        }
    }
    return {
        gutter,
        addedLine: vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            backgroundColor: showBg ? "rgba(46,160,67,0.07)" : undefined,
            overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
            overviewRulerLane: vscode.OverviewRulerLane.Left,
        }),
        modifiedLine: vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            backgroundColor: showBg ? "rgba(31,111,235,0.07)" : undefined,
            overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.modifiedForeground"),
            overviewRulerLane: vscode.OverviewRulerLane.Left,
        }),
        deletedLine: vscode.window.createTextEditorDecorationType({
            overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
            overviewRulerLane: vscode.OverviewRulerLane.Left,
        }),
        focusArea: vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            backgroundColor: "rgba(248,81,73,0.06)",
        }),
        // No styling: only carries hover messages for check/skim/unmapped lines.
        hover: vscode.window.createTextEditorDecorationType({}),
    };
}

function disposeDecorations() {
    if (!decorations) return;
    Object.values(decorations.gutter).forEach((d) => d.dispose());
    Object.entries(decorations).forEach(([key, d]) => key !== "gutter" && d.dispose());
}

// ---------- state ----------

function baseKey() {
    return `reviewFocus.base:${state.info ? state.info.root : ""}:${state.info ? state.info.branch : ""}`;
}

async function resolveBase(root) {
    const stored = context.workspaceState.get(baseKey());
    if (stored) return stored;
    const configured = config().get("defaultBase");
    if (configured) return configured;
    try {
        const ref = (await gitlib.git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
        if (ref) return ref;
    } catch (e) {
        // origin/HEAD not set
    }
    return "origin/master";
}

function workspaceRoot() {
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.scheme === "file") {
        const folder = vscode.workspace.getWorkspaceFolder(active.document.uri);
        if (folder) return folder.uri.fsPath;
    }
    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length ? folders[0].uri.fsPath : null;
}

async function refresh() {
    const cwd = workspaceRoot();
    if (!cwd) return;
    try {
        state.info = await gitlib.repoInfo(cwd);
        state.base = await resolveBase(state.info.root);
        state.result = await gitlib.computeChanges(state.info.root, state.base, {
            includeUntracked: config().get("includeUntracked"),
        });
        state.byPath = new Map(state.result.files.map((f) => [f.path, f]));
        state.map = gitlib.readMap(state.info.gitDir);
        state.unmapped = state.map && !state.map.error
            ? gitlib.unmappedChanges(state.result.files, state.map.areas)
            : [];
        state.error = null;
    } catch (e) {
        state.error = e.message;
        state.result = null;
        state.byPath = new Map();
    }
    vscode.window.visibleTextEditors.forEach(decorate);
    treeProvider.refresh();
    updateStatus();
}

function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 400);
}

function relPath(uri) {
    if (!state.info || uri.scheme !== "file") return null;
    const rel = path.relative(state.info.root, uri.fsPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
}

function trackedTotals() {
    if (!state.result) return { added: 0, deleted: 0, files: 0 };
    const tracked = state.result.files.filter((f) => !f.untracked);
    return {
        added: tracked.reduce((s, f) => s + f.added, 0),
        deleted: tracked.reduce((s, f) => s + f.deleted, 0),
        files: tracked.length,
    };
}

function mapIsStale() {
    return !!(state.map && state.map.head && state.info && state.map.head !== state.info.head);
}

// ---------- decorations ----------

function toRanges(doc, ranges) {
    const last = doc.lineCount - 1;
    return ranges
        .map(([s, e]) => [Math.min(Math.max(s - 1, 0), last), Math.min(Math.max(e - 1, 0), last)])
        .map(([s, e]) => new vscode.Range(s, 0, e, 0));
}

/** Groups consecutive line numbers (1-based) into 0-based single-line-spanning ranges. */
function linesToRanges(doc, lines) {
    const sorted = [...lines].sort((x, y) => x - y);
    const ranges = [];
    for (const line of sorted) {
        const last = ranges[ranges.length - 1];
        if (last && line === last[1] + 1) last[1] = line;
        else ranges.push([line, line]);
    }
    return toRanges(doc, ranges);
}

function hoverText(priority, area) {
    if (priority === "unmapped") {
        return new vscode.MarkdownString("**Not in the focus map.** This line changed, but no focus-map area covers it. Review it, or ask for the map to be updated.");
    }
    return new vscode.MarkdownString(
        `**${PRIORITY_LABEL[priority]}**${area.title ? ` — ${area.title}` : ""} · _${PRIORITY_HINT[priority]}_\n\n${area.reason || ""}`,
    );
}

function decorate(editor) {
    if (!decorations || !editor) return;
    const doc = editor.document;
    const rel = relPath(doc.uri);
    const file = rel ? state.byPath.get(rel) : null;
    const m = file ? file.markers : { added: [], modified: [], deletedAt: [] };
    const lastLine = doc.lineCount;

    // Per-line change kind (added/modified win over a deletion marker on the same line).
    const change = new Map();
    m.deletedAt.forEach((l) => change.set(Math.min(Math.max(l, 1), lastLine), "deleted"));
    for (const [kind, ranges] of [["added", m.added], ["modified", m.modified]]) {
        for (const [s, e] of ranges) for (let l = s; l <= Math.min(e, lastLine); l++) change.set(l, kind);
    }

    // Per-line review priority: focus > check > skim, then "unmapped" for changed lines no area covers.
    const order = { focus: 0, check: 1, skim: 2 };
    const priority = new Map();
    const areaOf = new Map();
    const areas = rel && state.map && state.map.areas ? state.map.areas.filter((a) => a.file === rel) : [];
    for (const a of areas) {
        const p = order[a.priority] === undefined ? "check" : a.priority;
        const start = Math.max(a.start || 1, 1);
        const end = Math.min(a.end || a.start || lastLine, lastLine);
        for (let l = start; l <= end; l++) {
            if (!priority.has(l) || order[p] < order[priority.get(l)]) {
                priority.set(l, p);
                areaOf.set(l, a);
            }
        }
    }
    const gap = rel ? state.unmapped.find((g) => g.path === rel) : null;
    if (gap) {
        for (const [s, e] of gap.ranges) for (let l = s; l <= Math.min(e, lastLine); l++) {
            if (!priority.has(l)) priority.set(l, "unmapped");
        }
    }

    // Combined gutter icons.
    const byCombo = new Map();
    const allLines = new Set([...change.keys(), ...priority.keys()]);
    for (const l of allLines) {
        const key = `${change.get(l) || "none"}-${priority.get(l) || "none"}`;
        if (!byCombo.has(key)) byCombo.set(key, []);
        byCombo.get(key).push(l);
    }
    for (const [key, type] of Object.entries(decorations.gutter)) {
        editor.setDecorations(type, byCombo.has(key) ? linesToRanges(doc, byCombo.get(key)) : []);
    }

    // Backgrounds and scrollbar marks for change kinds.
    const linesOf = (kind) => [...change.entries()].filter(([, k]) => k === kind).map(([l]) => l);
    editor.setDecorations(decorations.addedLine, linesToRanges(doc, linesOf("added")));
    editor.setDecorations(decorations.modifiedLine, linesToRanges(doc, linesOf("modified")));
    editor.setDecorations(decorations.deletedLine, linesToRanges(doc, linesOf("deleted")));

    // Focus tint + hovers: one range per area (or unmapped gap), so the hover explains the block.
    const focusRanges = [];
    const hovers = [];
    for (const a of areas) {
        const p = order[a.priority] === undefined ? "check" : a.priority;
        const range = toRanges(doc, [[a.start || 1, a.end || a.start || 1]])[0];
        const option = { range, hoverMessage: hoverText(p, a) };
        if (p === "focus") focusRanges.push(option);
        else hovers.push(option);
    }
    if (gap) {
        for (const range of toRanges(doc, gap.ranges)) hovers.push({ range, hoverMessage: hoverText("unmapped") });
    }
    editor.setDecorations(decorations.focusArea, focusRanges);
    editor.setDecorations(decorations.hover, hovers);
}

// ---------- tree ----------

class Item extends vscode.TreeItem {
    constructor(label, collapsible, extra = {}) {
        super(label, collapsible);
        Object.assign(this, extra);
    }
}

function reviewedSet() {
    return new Set(context.workspaceState.get(`reviewFocus.reviewed:${baseKey()}`, []));
}

class TreeProvider {
    constructor() {
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }

    refresh() {
        this._emitter.fire();
    }

    getTreeItem(item) {
        return item;
    }

    getChildren(item) {
        if (!item) return this.roots();
        return item.children || [];
    }

    roots() {
        if (state.error) {
            return [new Item(`Error: ${state.error}`, vscode.TreeItemCollapsibleState.None, {
                iconPath: new vscode.ThemeIcon("error"),
                tooltip: state.error,
            })];
        }
        if (!state.result) return [new Item("Loading…", vscode.TreeItemCollapsibleState.None)];

        const totals = trackedTotals();
        const roots = [
            new Item(`Base: ${state.base}`, vscode.TreeItemCollapsibleState.None, {
                description: `+${totals.added} −${totals.deleted} · ${totals.files} files`,
                tooltip: `Compared with merge base ${state.result.mergeBase.slice(0, 9)} of HEAD and ${state.base} (same as the MR diff), including uncommitted changes.\nClick to change the base branch.`,
                iconPath: new vscode.ThemeIcon("git-compare"),
                command: { command: "reviewFocus.chooseBase", title: "Choose base" },
            }),
        ];

        roots.push(this.mapRoot(totals));

        const reviewed = reviewedSet();
        const tracked = state.result.files.filter((f) => !f.untracked);
        const untracked = state.result.files.filter((f) => f.untracked);
        const doneCount = tracked.filter((f) => reviewed.has(f.path)).length;
        roots.push(new Item(`Changed files (${doneCount}/${tracked.length} reviewed)`, vscode.TreeItemCollapsibleState.Expanded, {
            children: tracked.map((f) => this.fileItem(f, reviewed)),
        }));
        if (untracked.length) {
            roots.push(new Item(`Untracked, not in the MR (${untracked.length})`, vscode.TreeItemCollapsibleState.Collapsed, {
                children: untracked.map((f) => this.fileItem(f, reviewed)),
            }));
        }
        return roots;
    }

    mapRoot(totals) {
        const threshold = config().get("mapLineThreshold");
        const changed = totals.added + totals.deleted;
        if (!state.map) {
            const big = changed > threshold;
            return new Item(big ? `No focus map (${changed} lines changed)` : `Small change (${changed} lines), no map needed`, vscode.TreeItemCollapsibleState.None, {
                iconPath: new vscode.ThemeIcon(big ? "warning" : "pass"),
                tooltip: big
                    ? `Changes over ${threshold} lines should have a focus map at ${gitlib.mapPath(state.info.gitDir)}. Ask the agent to write one.`
                    : "Review the whole diff.",
            });
        }
        if (state.map.error) {
            return new Item("Focus map unreadable", vscode.TreeItemCollapsibleState.None, {
                iconPath: new vscode.ThemeIcon("error"),
                tooltip: state.map.error,
            });
        }
        const areas = [...state.map.areas].sort(
            (a, b) => (PRIORITY_ORDER[a.priority] ?? 1) - (PRIORITY_ORDER[b.priority] ?? 1),
        );
        const groups = ["focus", "check", "skim"]
            .map((p) => {
                const list = areas.filter((a) => (a.priority || "check") === p);
                if (!list.length) return null;
                return new Item(`${PRIORITY_LABEL[p]} (${list.length})`, p === "skim"
                    ? vscode.TreeItemCollapsibleState.Collapsed
                    : vscode.TreeItemCollapsibleState.Expanded, {
                    children: list.map((a) => this.areaItem(a)),
                });
            })
            .filter(Boolean);
        const children = [];
        if (mapIsStale()) {
            children.push(new Item("Map was made for an older commit; line numbers may have shifted", vscode.TreeItemCollapsibleState.None, {
                iconPath: new vscode.ThemeIcon("warning"),
                tooltip: `Map head ${state.map.head.slice(0, 9)}, current HEAD ${state.info.head.slice(0, 9)}`,
            }));
        }
        const unmappedLines = state.unmapped.reduce((n, g) => n + g.lines, 0);
        if (unmappedLines) {
            children.push(new Item(`${unmappedLines} changed lines not in the map`, vscode.TreeItemCollapsibleState.Expanded, {
                iconPath: new vscode.ThemeIcon("warning"),
                tooltip: "These lines changed but no focus-map area covers them (grey dashed border in the editor).",
                children: state.unmapped.flatMap((g) => g.ranges.map(([s, e]) =>
                    new Item(path.basename(g.path), vscode.TreeItemCollapsibleState.None, {
                        description: `${g.path}:${s}${e !== s ? `–${e}` : ""}`,
                        iconPath: new vscode.ThemeIcon("circle-outline"),
                        command: { command: "reviewFocus.openFile", title: "Open", arguments: [g.path, s] },
                    }))),
            }));
        }
        if (state.map.summary) {
            children.push(new Item(state.map.summary, vscode.TreeItemCollapsibleState.None, {
                iconPath: new vscode.ThemeIcon("info"),
                tooltip: state.map.summary,
            }));
        }
        return new Item("Focus map", vscode.TreeItemCollapsibleState.Expanded, {
            iconPath: new vscode.ThemeIcon("target"),
            description: state.map.createdAt || "",
            children: [...children, ...groups],
        });
    }

    areaItem(a) {
        const lines = a.start ? `:${a.start}${a.end && a.end !== a.start ? `–${a.end}` : ""}` : "";
        return new Item(a.title || a.reason || a.file, vscode.TreeItemCollapsibleState.None, {
            description: `${a.file}${lines}`,
            tooltip: new vscode.MarkdownString(`**${a.title || ""}**\n\n${a.reason || ""}\n\n\`${a.file}${lines}\``),
            command: { command: "reviewFocus.openArea", title: "Open", arguments: [a] },
        });
    }

    fileItem(f, reviewed) {
        const isDone = reviewed.has(f.path);
        const firstLine = [...f.markers.added, ...f.markers.modified].map((r) => r[0])
            .concat(f.markers.deletedAt)
            .sort((x, y) => x - y)[0] || 1;
        return new Item(path.basename(f.path), vscode.TreeItemCollapsibleState.None, {
            description: `${path.dirname(f.path) === "." ? "" : path.dirname(f.path) + " · "}${f.binary ? "binary" : `+${f.added} −${f.deleted}`}`,
            tooltip: `${f.path}\n+${f.added} −${f.deleted}${isDone ? "\nMarked reviewed" : ""}`,
            checkboxState: isDone
                ? vscode.TreeItemCheckboxState.Checked
                : vscode.TreeItemCheckboxState.Unchecked,
            iconPath: f.untracked ? new vscode.ThemeIcon("question") : vscode.ThemeIcon.File,
            resourceUri: vscode.Uri.file(path.join(state.info.root, f.path)),
            contextValue: "reviewFocusFile",
            filePath: f.path,
            command: { command: "reviewFocus.openFile", title: "Open", arguments: [f.path, firstLine] },
        });
    }
}

// ---------- commands ----------

async function openAt(rel, line, endLine) {
    const uri = vscode.Uri.file(path.join(state.info.root, rel));
    if (!fs.existsSync(uri.fsPath)) {
        vscode.window.showWarningMessage(`${rel} does not exist in the working tree.`);
        return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: true });
    const start = Math.max(0, Math.min((line || 1) - 1, doc.lineCount - 1));
    const end = Math.max(start, Math.min((endLine || line || 1) - 1, doc.lineCount - 1));
    const range = new vscode.Range(start, 0, end, 0);
    editor.selection = new vscode.Selection(range.start, range.start);
    editor.revealRange(range, vscode.TextEditorRevealType.AtTop);
}

async function chooseBase() {
    if (!state.info) await refresh();
    if (!state.info) return;
    const candidates = await gitlib.listBaseCandidates(state.info.root);
    const picked = await vscode.window.showQuickPick(candidates, {
        placeHolder: `Base branch for ${state.info.branch} (current: ${state.base})`,
    });
    if (!picked) return;
    await context.workspaceState.update(baseKey(), picked);
    await refresh();
}

async function openDiff(itemOrPath) {
    const rel = typeof itemOrPath === "string" ? itemOrPath : itemOrPath && itemOrPath.filePath;
    if (!rel || !state.result) return;
    const left = vscode.Uri.from({
        scheme: BASE_SCHEME,
        path: "/" + rel,
        query: state.result.mergeBase,
    });
    const right = vscode.Uri.file(path.join(state.info.root, rel));
    await vscode.commands.executeCommand(
        "vscode.diff",
        left,
        right,
        `${path.basename(rel)} (${state.base} ↔ working tree)`,
    );
}

async function setReviewed(changes) {
    const set = reviewedSet();
    for (const [filePath, reviewed] of changes) {
        if (reviewed) set.add(filePath);
        else set.delete(filePath);
    }
    await context.workspaceState.update(`reviewFocus.reviewed:${baseKey()}`, [...set]);
    treeProvider.refresh();
}

async function toggleReviewed(item) {
    if (!item || !item.filePath) return;
    await setReviewed([[item.filePath, !reviewedSet().has(item.filePath)]]);
}

function jumpChange(direction) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const rel = relPath(editor.document.uri);
    const file = rel && state.byPath.get(rel);
    if (!file) return;
    const starts = [...file.markers.added, ...file.markers.modified].map((r) => r[0])
        .concat(file.markers.deletedAt)
        .sort((a, b) => a - b);
    if (!starts.length) return;
    const current = editor.selection.active.line + 1;
    const target = direction > 0
        ? starts.find((l) => l > current) ?? starts[0]
        : [...starts].reverse().find((l) => l < current) ?? starts[starts.length - 1];
    const pos = new vscode.Position(target - 1, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function updateStatus() {
    if (!state.result) {
        statusItem.text = state.error ? "$(error) Review Focus" : "$(sync~spin) Review Focus";
        statusItem.tooltip = state.error || "Loading";
        statusItem.show();
        return;
    }
    const t = trackedTotals();
    const focusCount = state.map && state.map.areas ? state.map.areas.filter((a) => a.priority === "focus").length : 0;
    statusItem.text = `$(git-compare) +${t.added} −${t.deleted} vs ${state.base.replace(/^origin\//, "")}${focusCount ? ` · 🔴${focusCount}` : ""}${state.unmapped.length ? ` · ⚠ ${state.unmapped.reduce((n, g) => n + g.lines, 0)} unmapped` : ""}${mapIsStale() ? " ⚠" : ""}`;
    statusItem.tooltip = "Review Focus: changes vs the base branch. Click to open the panel.";
    statusItem.show();
}

// ---------- activation ----------

function activate(ctx) {
    context = ctx;
    decorations = makeDecorations();
    treeProvider = new TreeProvider();

    // Checkbox state is ours alone: no parent/child propagation.
    const treeView = vscode.window.createTreeView("reviewFocus.changes", {
        treeDataProvider: treeProvider,
        manageCheckboxStateManually: true,
    });

    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    statusItem.command = "reviewFocus.changes.focus";

    ctx.subscriptions.push(
        statusItem,
        treeView,
        treeView.onDidChangeCheckboxState((event) =>
            setReviewed(
                event.items
                    .filter(([item]) => item.filePath)
                    .map(([item, checkboxState]) => [
                        item.filePath,
                        checkboxState === vscode.TreeItemCheckboxState.Checked,
                    ]),
            )),
        vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
            provideTextDocumentContent: (uri) =>
                gitlib.showAtCommit(state.info.root, uri.query, uri.path.replace(/^\//, "")),
        }),
        vscode.commands.registerCommand("reviewFocus.refresh", refresh),
        vscode.commands.registerCommand("reviewFocus.chooseBase", chooseBase),
        vscode.commands.registerCommand("reviewFocus.openDiff", openDiff),
        vscode.commands.registerCommand("reviewFocus.openDiffActive", () => {
            const editor = vscode.window.activeTextEditor;
            const rel = editor && relPath(editor.document.uri);
            if (rel) openDiff(rel);
        }),
        vscode.commands.registerCommand("reviewFocus.toggleReviewed", toggleReviewed),
        vscode.commands.registerCommand("reviewFocus.openFile", (rel, line) => openAt(rel, line)),
        vscode.commands.registerCommand("reviewFocus.openArea", (a) => openAt(a.file, a.start, a.end)),
        vscode.commands.registerCommand("reviewFocus.nextChange", () => jumpChange(1)),
        vscode.commands.registerCommand("reviewFocus.previousChange", () => jumpChange(-1)),
        vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach(decorate)),
        vscode.workspace.onDidSaveTextDocument(scheduleRefresh),
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration("reviewFocus")) return;
            disposeDecorations();
            decorations = makeDecorations();
            scheduleRefresh();
        }),
        { dispose: disposeDecorations },
    );

    refresh().then(() => {
        if (!state.info) return;
        // Watch HEAD, index, refs and the focus map inside the git directory.
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(vscode.Uri.file(state.info.gitDir), "{HEAD,index,refs/**,review-focus/map.json}"),
        );
        watcher.onDidChange(scheduleRefresh);
        watcher.onDidCreate(scheduleRefresh);
        watcher.onDidDelete(scheduleRefresh);
        ctx.subscriptions.push(watcher);
    });
}

function deactivate() {}

module.exports = { activate, deactivate };
