// Nexus Mods helper for .github/workflows/nexus.yml.
//   plan  looks up the mod page and decides what has to be uploaded (read only)
//   text  syncs nexus/description.bbcode to the mod page
// With PUBLISH other than "true", nothing is written to Nexus Mods.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const API = "https://api.nexusmods.com/v3";
const KEY = process.env.NEXUSMODS_API_KEY;
const PUBLISH = process.env.PUBLISH === "true";
const DESCRIPTION = "nexus/description.bbcode";
const config = JSON.parse(readFileSync("nexus/config.json", "utf8"));

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: { apikey: KEY, "Content-Type": "application/json", "User-Agent": "mod-release-workflow" },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path}: ${response.status} ${body}`);
  return body ? JSON.parse(body).data : null;
}

function output(name, value) {
  const mark = `END_${name}_${Date.now()}`;
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${mark}\n${value}\n${mark}\n`);
}

function report(line) {
  console.log(line);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
}

// The site returns BBCode in the encoding of its editor: "<br />" and HTML entities.
function normalize(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text
    .replace(/\r/g, "")
    .replace(/<br\s*\/?>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => named[n])
    .replace(/[ \t]+$/gm, "")
    .replace(/\[\/list\]\n+/g, "[/list]") // the website editor drops line breaks after lists
    .trim();
}

const hash = (text) => createHash("sha256").update(normalize(text)).digest("hex");

// Texts this repository has seen: the one found on the site at setup, and every committed version.
function knownTexts() {
  const known = new Set();
  if (existsSync("nexus/baseline.sha256")) known.add(readFileSync("nexus/baseline.sha256", "utf8").trim());
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  for (const commit of git("log", "--format=%H", "--", DESCRIPTION).split("\n").filter(Boolean)) {
    try {
      known.add(hash(git("show", `${commit}:${DESCRIPTION}`)));
    } catch {
      // the file did not exist in this commit
    }
  }
  return known;
}

const getMod = () => api(`/games/${config.game}/mods/${config.mod}`);

function textState(mod) {
  if (!existsSync(DESCRIPTION)) return "none";
  const wanted = readFileSync(DESCRIPTION, "utf8");
  if (hash(wanted) === hash(mod.description ?? "")) return "same";
  return knownTexts().has(hash(mod.description ?? "")) ? "update" : "edited-on-site";
}

const TEXT_REPORT = {
  none: "no description file in this repository",
  same: "already up to date",
  update: "differs and will be updated",
  "edited-on-site": "was edited on the website: it will NOT be overwritten. Copy the change into " + DESCRIPTION,
};

// The CHANGELOG.md section of one version as plain lines.
function changelog(version) {
  const lines = readFileSync("CHANGELOG.md", "utf8").replace(/\r/g, "").split("\n");
  const escaped = version.replaceAll(".", "\\.");
  const start = lines.findIndex((l) => new RegExp(`^## \\[?${escaped}[\\] (]`).test(l + " "));
  if (start < 0) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const entries = [];
  let prefix = "";
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (line.startsWith("### ")) {
      prefix = { "### Features": "New: ", "### Bug Fixes": "Fixed: " }[line.trim()] ?? "";
    } else if (line.startsWith("* ")) {
      const entry = line
        .slice(2)
        .replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, "") // issue and commit links
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\*\*|`/g, "")
        .trim();
      entries.push(prefix + entry);
    }
  }
  if (!entries.length) throw new Error(`CHANGELOG.md section ${version} is empty`);
  return entries.join("\n");
}

async function plan() {
  const version = process.env.TAG.replace(/^v/, "");
  const mod = await getMod();
  const { mod_files: files } = await api(`/mods/${mod.id}/files`);

  report(`## ${mod.name} (${PUBLISH ? "publish" : "check only, nothing is written"})`);
  report(`Version on the page: ${mod.version}, release: ${version}`);
  let uploaded = false;
  for (const file of files) {
    const { versions } = await api(`/mod-files/${file.id}/versions`);
    uploaded ||= versions.some((v) => v.version === version);
    report(`- file ${file.id} "${file.name}" (${file.is_active ? "active" : "inactive"}): ` +
      versions.map((v) => `${v.version} [${v.category}]`).join(", "));
  }

  const candidates = config.file ? files.filter((f) => f.id === config.file) : files.filter((f) => f.is_active);
  if (!uploaded && candidates.length !== 1) {
    throw new Error(`Cannot tell which file to update (${candidates.length} candidates): set "file" in nexus/config.json`);
  }
  const file = candidates[0];

  const logs = await api(`/mods/${mod.id}/changelogs?page_size=100`);
  const logged = (Array.isArray(logs) ? logs : logs?.changelogs ?? []).some((l) => l.version === version);
  const notes = changelog(version);

  report(`Upload of ${version}: ${uploaded ? "already on Nexus Mods, skipped" : `new version of file ${file.id}`}`);
  report(`Changelog${logged || uploaded ? " (not added)" : ""}:\n\n${notes.replace(/^/gm, "> ")}\n`);
  report(`Description: ${TEXT_REPORT[textState(mod)]}`);

  const name = (file?.name ?? config.name).replace(/[^a-zA-Z0-9 _'().-]/g, "").slice(0, 50) || config.name;
  output("upload", String(!uploaded));
  output("version", version);
  output("mod_id", mod.id);
  output("file_id", file?.id ?? "");
  output("name", name);
  output("summary", notes.replace(/\n/g, " ").slice(0, 255));
  output("changelog", logged ? "" : notes);
}

async function text() {
  const mod = await getMod();
  writeFileSync("nexus-description-before.bbcode", normalize(mod.description ?? "") + "\n");
  const state = textState(mod);
  if (state === "edited-on-site") console.log(`::warning::The description ${TEXT_REPORT[state]}`);
  if (state !== "update") return report(`Description: ${TEXT_REPORT[state]}`);
  if (!PUBLISH) return report("Description: differs, not written in check mode");
  const description = readFileSync(DESCRIPTION, "utf8").replace(/\r/g, "").trim();
  await api(`/mods/${mod.id}`, { method: "PATCH", body: JSON.stringify({ description }) });
  const after = await getMod();
  report("Description: updated");
  if (hash(after.description ?? "") !== hash(description)) {
    console.log("::warning::The page now shows a slightly different text than the file. Compare them before the next change.");
  }
}

if (!KEY) throw new Error("The secret NEXUSMODS_API_KEY is missing");
await { plan, text }[process.argv[2]]();
