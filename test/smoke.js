// Runs extension.js against a minimal fake `vscode` module.
// Usage: node test/smoke.js <repoPath> <baseRef> [fileToDecorate]
const Module = require("module");
const path = require("path");

const [repo, base, decorateFile] = process.argv.slice(2);
const registered = {};
const decorationsSet = {};
let treeProvider;
let checkboxHandler;
const workspaceState = new Map();

class EventEmitter {
    constructor() { this.event = () => {}; }
    fire() {}
}
class TreeItem {
    constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; }
}
class Range { constructor(sl, sc, el, ec) { Object.assign(this, { start: { line: sl }, end: { line: el } }); } }
const Uri = {
    file: (p) => ({ scheme: "file", fsPath: p, path: p }),
    from: (o) => o,
};
let plainCounter = 0;
const fakeEditor = decorateFile && {
    document: {
        uri: Uri.file(path.join(repo, decorateFile)),
        lineCount: 10000,
    },
    setDecorations: (type, ranges) => { decorationsSet[type.name] = ranges; },
};

const vscode = {
    EventEmitter, TreeItem, Range, Uri,
    MarkdownString: class { constructor(v) { this.value = v; } },
    ThemeIcon: Object.assign(class { constructor(id) { this.id = id; } }, { File: { id: "file" } }),
    ThemeColor: class { constructor(id) { this.id = id; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    OverviewRulerLane: { Left: 1, Right: 4 },
    StatusBarAlignment: { Left: 1 },
    TextEditorRevealType: { AtTop: 3, InCenterIfOutsideViewport: 2 },
    RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
    window: {
        activeTextEditor: fakeEditor,
        visibleTextEditors: fakeEditor ? [fakeEditor] : [],
        createTextEditorDecorationType: (o) => ({ name: o.gutterIconPath ? require("path").basename(o.gutterIconPath.fsPath, ".svg") : ["addedLine", "modifiedLine", "deletedLine", "focusArea", "hover"][plainCounter++], o, dispose() {} }),
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createTreeView: (id, o) => { treeProvider = o.treeDataProvider; return { dispose() {}, onDidChangeCheckboxState: (fn) => { checkboxHandler = fn; return { dispose() {} }; } }; },
        onDidChangeVisibleTextEditors: () => ({ dispose() {} }),
        showWarningMessage: console.warn,
    },
    workspace: {
        workspaceFolders: [{ uri: Uri.file(repo) }],
        getWorkspaceFolder: () => ({ uri: Uri.file(repo) }),
        getConfiguration: () => ({ get: (k) => ({ defaultBase: base, includeUntracked: true, lineBackground: true, mapLineThreshold: 100 })[k] }),
        registerTextDocumentContentProvider: (s, p) => { registered.content = p; return { dispose() {} }; },
        onDidSaveTextDocument: () => ({ dispose() {} }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
        createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
    },
    commands: {
        registerCommand: (id, fn) => { registered[id] = fn; return { dispose() {} }; },
        executeCommand: () => {},
    },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === "vscode") return vscode;
    return origLoad.call(this, request, ...rest);
};

const ext = require("../extension");
const ctx = {
    extensionPath: path.join(__dirname, ".."),
    subscriptions: [],
    workspaceState: { get: (k, d) => (workspaceState.has(k) ? workspaceState.get(k) : d), update: async (k, v) => workspaceState.set(k, v) },
};

function dump(items, depth = 0) {
    for (const it of items) {
        console.log(`${"  ".repeat(depth)}- ${it.label}${it.description ? `  [${it.description}]` : ""}`);
        if (it.children) dump(it.children, depth + 1);
    }
}

(async () => {
    ext.activate(ctx);
    await registered["reviewFocus.refresh"]();
    dump(treeProvider.getChildren());
    // Simulate ticking the first changed file's checkbox.
    const filesNode = treeProvider.getChildren().find((n) => String(n.label).startsWith("Changed files"));
    const first = filesNode.children[0];
    console.log(`before: ${filesNode.label}; first checkbox ${first.checkboxState}`);
    await checkboxHandler({ items: [[first, vscode.TreeItemCheckboxState.Checked]] });
    const after = treeProvider.getChildren().find((n) => String(n.label).startsWith("Changed files"));
    console.log(`after:  ${after.label}; first checkbox ${after.children[0].checkboxState}`);
    if (fakeEditor) {
        for (const [k, v] of Object.entries(decorationsSet).filter(([, v]) => v.length)) {
            console.log(`decorations ${k}: ${v.map((r) => (r.range || r)).map((r) => `${r.start.line + 1}-${r.end.line + 1}`).join(", ")}`);
        }
    }
    const base = await registered.content.provideTextDocumentContent({ path: "/routes/web.php", query: (await require("../lib/git").git(repo, ["merge-base", "HEAD", process.argv[3]])).trim() });
    console.log(`base content for routes/web.php: ${base.split("\n").length} lines`);
})().catch((e) => { console.error("SMOKE FAILED", e); process.exit(1); });
