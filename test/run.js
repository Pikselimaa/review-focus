// Plain-node tests for lib/git.js. Usage: node test/run.js [repoPath baseRef]
const assert = require("assert");
const { parseUnifiedZero, parseNumstat, computeChanges, repoInfo } = require("../lib/git");

const sample = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -0,0 +1,3 @@", // added at top
    "+x",
    "@@ -5 +8 @@", // single-line modification
    "-old",
    "+new",
    "@@ -10,2 +12,0 @@", // deletion after line 12
    "diff --git a/gone.txt b/gone.txt",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1,4 +0,0 @@",
    "diff --git a/top.txt b/top.txt",
    "--- a/top.txt",
    "+++ b/top.txt",
    "@@ -1,2 +0,0 @@", // deletion at very top
].join("\n");

const parsed = parseUnifiedZero(sample);
assert.deepStrictEqual(parsed.get("a.txt"), { added: [[1, 3]], modified: [[8, 8]], deletedAt: [12] });
assert.strictEqual(parsed.has("gone.txt"), false);
assert.deepStrictEqual(parsed.get("top.txt").deletedAt, [1]);

const stats = parseNumstat("3\t1\ta.txt\n-\t-\timg.png\n2\t0\tdir/{old => new}/f.js\n");
assert.deepStrictEqual(stats.get("a.txt"), { added: 3, deleted: 1, binary: false });
assert.strictEqual(stats.get("img.png").binary, true);
assert.ok(stats.has("dir/new/f.js"));
const { subtractRanges, unmappedChanges } = require("../lib/git");
assert.deepStrictEqual(subtractRanges([[1, 10]], [[3, 4], [8, 20]]), [[1, 2], [5, 7]]);
assert.deepStrictEqual(subtractRanges([[5, 6], [1, 2], [3, 3]], []), [[1, 3], [5, 6]]);
assert.deepStrictEqual(subtractRanges([[1, 5]], [[1, 5]]), []);
const gaps = unmappedChanges(
    [
        { path: "a.php", markers: { added: [[30, 40]], modified: [[28, 28]], deletedAt: [15] } },
        { path: "b.php", markers: { added: [[1, 3]], modified: [], deletedAt: [] } },
        { path: "new.md", untracked: true, markers: { added: [[1, 9]], modified: [], deletedAt: [] } },
    ],
    [{ file: "a.php", start: 28, end: 35 }, { file: "b.php", start: 1, end: 3 }],
);
assert.deepStrictEqual(gaps, [{ path: "a.php", ranges: [[15, 15], [36, 40]], lines: 6 }]);
console.log("unit: ok");

(async () => {
    const [repo, base] = process.argv.slice(2);
    if (!repo) return;
    const info = await repoInfo(repo);
    const res = await computeChanges(info.root, base);
    console.log(`repo ${info.root} branch ${info.branch} vs ${base} (merge-base ${res.mergeBase.slice(0, 9)})`);
    console.log(`totals +${res.totals.added} -${res.totals.deleted} in ${res.files.length} files`);
    for (const f of res.files) {
        const m = f.markers;
        console.log(
            `${f.untracked ? "?" : " "} ${f.path}  +${f.added} -${f.deleted}  added=${JSON.stringify(m.added)} modified=${JSON.stringify(m.modified)} deletedAt=${JSON.stringify(m.deletedAt)}`,
        );
    }
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
