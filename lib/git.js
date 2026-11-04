// Git logic with no VS Code dependency, so it can be tested with plain node.
const { execFile } = require("child_process");
const path = require("path");
const fs = require("fs");

function git(cwd, args) {
    return new Promise((resolve, reject) => {
        execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                err.message = `git ${args.join(" ")} failed: ${stderr || err.message}`;
                reject(err);
                return;
            }
            resolve(stdout);
        });
    });
}

async function repoInfo(cwd) {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const gitDir = path.resolve(root, (await git(root, ["rev-parse", "--git-dir"])).trim());
    let branch = "";
    try {
        branch = (await git(root, ["symbolic-ref", "--short", "HEAD"])).trim();
    } catch (e) {
        branch = "(detached)";
    }
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    return { root, gitDir, branch, head };
}

async function listBaseCandidates(root) {
    const out = await git(root, ["for-each-ref", "--format=%(refname:short)", "refs/remotes", "refs/heads"]);
    return out.split("\n").map((s) => s.trim()).filter((s) => s && !s.endsWith("/HEAD"));
}

/**
 * Parses `git diff -U0` output into per-file line markers on the NEW side.
 * Returns Map<relativePath, { added: number[][], modified: number[][], deletedAt: number[] }>
 * where ranges are 1-based inclusive [start, end].
 */
function parseUnifiedZero(diffText) {
    const files = new Map();
    let current = null;
    for (const line of diffText.split("\n")) {
        if (line.startsWith("diff --git ")) {
            current = null;
            continue;
        }
        if (line.startsWith("+++ ")) {
            const target = line.slice(4).trim();
            if (target === "/dev/null") {
                current = null; // deleted file, nothing to mark in the editor
            } else {
                const rel = target.replace(/^b\//, "");
                current = { added: [], modified: [], deletedAt: [] };
                files.set(rel, current);
            }
            continue;
        }
        if (!current || !line.startsWith("@@")) continue;
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!m) continue;
        const oldCount = m[2] === undefined ? 1 : parseInt(m[2], 10);
        const newStart = parseInt(m[3], 10);
        const newCount = m[4] === undefined ? 1 : parseInt(m[4], 10);
        if (newCount === 0) {
            // Pure deletion: git reports the line BEFORE the deletion (0 = top of file).
            current.deletedAt.push(Math.max(1, newStart));
        } else if (oldCount === 0) {
            current.added.push([newStart, newStart + newCount - 1]);
        } else {
            current.modified.push([newStart, newStart + newCount - 1]);
        }
    }
    return files;
}

function parseNumstat(text) {
    const stats = new Map();
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const [a, d, ...rest] = line.split("\t");
        let file = rest.join("\t");
        // Renames: "old => new" or "dir/{old => new}/x"
        if (file.includes(" => ")) {
            file = file.replace(/\{[^}]* => ([^}]*)\}/, "$1").replace(/^.* => /, "");
        }
        stats.set(file, {
            added: a === "-" ? 0 : parseInt(a, 10),
            deleted: d === "-" ? 0 : parseInt(d, 10),
            binary: a === "-",
        });
    }
    return stats;
}

function countLines(file) {
    try {
        const buf = fs.readFileSync(file);
        if (buf.includes(0)) return { lines: 0, binary: true };
        const text = buf.toString("utf8");
        if (!text) return { lines: 0, binary: false };
        return { lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0), binary: false };
    } catch (e) {
        return { lines: 0, binary: false };
    }
}

/**
 * Compares the working tree (incl. uncommitted and, optionally, untracked files)
 * with the merge base of HEAD and `base` — the same comparison a GitLab MR shows.
 */
async function computeChanges(root, base, { includeUntracked = true } = {}) {
    const mergeBase = (await git(root, ["merge-base", "HEAD", base])).trim();
    const common = ["--no-color", "--no-ext-diff", "--find-renames", mergeBase, "--"];
    const [diffText, numstatText] = await Promise.all([
        git(root, ["diff", "-U0", ...common]),
        git(root, ["diff", "--numstat", ...common]),
    ]);
    const markers = parseUnifiedZero(diffText);
    const stats = parseNumstat(numstatText);

    const files = [];
    for (const [rel, s] of stats) {
        files.push({
            path: rel,
            added: s.added,
            deleted: s.deleted,
            binary: s.binary,
            untracked: false,
            markers: markers.get(rel) || { added: [], modified: [], deletedAt: [] },
        });
    }

    if (includeUntracked) {
        const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard"]))
            .split("\n").map((s) => s.trim()).filter(Boolean);
        for (const rel of untracked) {
            const { lines, binary } = countLines(path.join(root, rel));
            files.push({
                path: rel,
                added: lines,
                deleted: 0,
                binary,
                untracked: true,
                markers: { added: lines ? [[1, lines]] : [], modified: [], deletedAt: [] },
            });
        }
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    const totals = files.reduce(
        (t, f) => ({ added: t.added + f.added, deleted: t.deleted + f.deleted }),
        { added: 0, deleted: 0 },
    );
    return { base, mergeBase, files, totals };
}

async function showAtCommit(root, commit, rel) {
    try {
        return await git(root, ["show", `${commit}:${rel}`]);
    } catch (e) {
        return ""; // file did not exist at the base
    }
}

/**
 * Removes the `cover` ranges from `ranges`. Both are lists of 1-based inclusive [start, end].
 * Returns the remaining, merged ranges.
 */
function subtractRanges(ranges, cover) {
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of sorted) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
        else merged.push([s, e]);
    }
    let result = merged;
    for (const [cs, ce] of cover) {
        const next = [];
        for (const [s, e] of result) {
            if (ce < s || cs > e) {
                next.push([s, e]);
                continue;
            }
            if (s < cs) next.push([s, cs - 1]);
            if (e > ce) next.push([ce + 1, e]);
        }
        result = next;
    }
    return result;
}

/**
 * Changed lines (incl. deletion points) of tracked files that no focus-map area covers.
 * Returns [{ path, ranges: [[start, end], ...], lines }] for files with gaps.
 */
function unmappedChanges(files, areas) {
    const gaps = [];
    for (const f of files) {
        if (f.untracked || f.binary) continue;
        const changed = [
            ...f.markers.added,
            ...f.markers.modified,
            ...f.markers.deletedAt.map((l) => [l, l]),
        ];
        if (!changed.length) continue;
        const cover = areas
            .filter((a) => a.file === f.path)
            .map((a) => [a.start || 1, a.end || a.start || Number.MAX_SAFE_INTEGER]);
        const ranges = subtractRanges(changed, cover);
        if (ranges.length) {
            gaps.push({ path: f.path, ranges, lines: ranges.reduce((n, [s, e]) => n + e - s + 1, 0) });
        }
    }
    return gaps;
}

/** Focus map: <gitDir>/review-focus/map.json, written by a reviewer or an agent. */
function mapPath(gitDir) {
    return path.join(gitDir, "review-focus", "map.json");
}

function readMap(gitDir) {
    const file = mapPath(gitDir);
    if (!fs.existsSync(file)) return null;
    try {
        const map = JSON.parse(fs.readFileSync(file, "utf8"));
        map.areas = Array.isArray(map.areas) ? map.areas : [];
        return map;
    } catch (e) {
        return { error: `Could not read ${file}: ${e.message}`, areas: [] };
    }
}

module.exports = {
    git,
    repoInfo,
    listBaseCandidates,
    parseUnifiedZero,
    parseNumstat,
    computeChanges,
    showAtCommit,
    subtractRanges,
    unmappedChanges,
    mapPath,
    readMap,
};
