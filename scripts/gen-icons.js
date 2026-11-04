// Generates the combined gutter icons: left bar = review priority, right bar = change type.
// VS Code shows only one gutter icon per line, so every combination needs its own SVG.
// Usage: node scripts/gen-icons.js
const fs = require("fs");
const path = require("path");

const PRIORITY = {
    focus: { color: "#f85149" },
    check: { color: "#d29922" },
    skim: { color: "#afb8c1" },
    unmapped: { color: "#8b949e", dashed: true },
    none: null,
};
const CHANGE = {
    added: "#2ea043",
    modified: "#1f6feb",
    deleted: "#da3633",
    none: null,
};

function priorityBar(p) {
    if (!p) return "";
    if (p.dashed) {
        return [0, 6, 12, 18].map((y) => `<rect x="0" y="${y}" width="3" height="3" fill="${p.color}"/>`).join("");
    }
    return `<rect x="0" y="0" width="3" height="20" fill="${p.color}"/>`;
}

function changeMark(kind) {
    const color = CHANGE[kind];
    if (!color) return "";
    if (kind === "deleted") {
        return `<path d="M5 11 L12 20 L5 20 Z" fill="${color}"/>`;
    }
    return `<rect x="6" y="0" width="4" height="20" fill="${color}"/>`;
}

const outDir = path.join(__dirname, "..", "media", "gutter");
fs.mkdirSync(outDir, { recursive: true });
let count = 0;
for (const change of Object.keys(CHANGE)) {
    for (const priority of Object.keys(PRIORITY)) {
        if (change === "none" && priority === "none") continue;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="20" viewBox="0 0 12 20">${priorityBar(PRIORITY[priority])}${changeMark(change)}</svg>`;
        fs.writeFileSync(path.join(outDir, `${change}-${priority}.svg`), svg);
        count++;
    }
}
console.log(`wrote ${count} icons to ${outDir}`);
