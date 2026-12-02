#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function listJsFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listJsFiles(full));
        else if (entry.name.endsWith(".js") && !entry.name.endsWith(".min.js")) out.push(full);
    }
    return out;
}

const jsFiles = listJsFiles(ROOT);
for (const jf of jsFiles) {
    execFileSync(process.execPath, ["--check", jf], { stdio: "pipe" });
}
console.log(`[PASS] JS syntax verified across ${jsFiles.length} files.`);

for (const jp of ["package.json", "vercel.json", "public/manifest.json"]) {
    const full = path.join(ROOT, jp);
    assert(fs.existsSync(full), `Missing JSON file: ${jp}`);
    JSON.parse(fs.readFileSync(full, "utf8"));
}
console.log("[PASS] JSON configuration files verified.");

const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
assert(html.includes("AGM Online Owner Dashboard"), "Missing AGM Online Owner Dashboard title");
assert(html.includes("Powered by"), "Missing Powered by attribution");
assert(html.includes("Alif Growth Media"), "Missing Alif Growth Media brand attribution");
assert(html.includes("https://alif-growth-media.vercel.app/"), "Missing AGM URL");
assert(html.includes("/assets/alif-growth-media-logo.png"), "Missing AGM brand logo in footer");
assert(fs.existsSync(path.join(ROOT, "public", "assets", "alif-growth-media-logo.png")), "Missing logo asset file");
console.log("[PASS] Owner Dashboard UI & Alif Growth Media branded footer verified.");

for (const jf of jsFiles) {
    const txt = fs.readFileSync(jf, "utf8");
    assert(!/gh[pou]_[A-Za-z0-9]{20,}/.test(txt), `Potential token found in ${jf}`);
}
console.log("[PASS] Zero leaked secrets or tokens.");
