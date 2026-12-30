#!/usr/bin/env node
// Version-bump-driven releases. No dependencies: copy this file and .github/releases.json into any
// Achery repo. See docs/releasing.md.
//
//   node scripts/release.mjs check                 every target with an untagged version is ready to release
//   node scripts/release.mjs status [--github-output]  which targets have an untagged version
//   node scripts/release.mjs notes <target>        the changelog section for the target's current version
//   node scripts/release.mjs prepare [target...] [--date=YYYY-MM-DD]
//                                                  move [Unreleased] under the current version, dated today
//
// A target is "pending" when the version in its versionFile has no `<tagPrefix><version>` tag. CI releases
// every pending target on main. `check` fails a pending target that has no `## [<version>] - <date>`
// changelog section, or whose version is lower than its latest tag.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const config = JSON.parse(readFileSync(resolve(ROOT, '.github/releases.json'), 'utf8'));

// ── versions ────────────────────────────────────────────────────────────────

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function compare(a, b) {
  const [, ...pa] = a.match(SEMVER);
  const [, ...pb] = b.match(SEMVER);
  for (let i = 0; i < 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d;
  }
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1; // 1.0.0 > 1.0.0-rc.1
  if (!pb[3]) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

/** Reads `version` from package.json / app.json (`versionKey`, dotted) or pyproject.toml. */
function readVersion(target) {
  const text = readFileSync(resolve(ROOT, target.versionFile), 'utf8');
  if (target.versionFile.endsWith('.toml')) {
    const m = text.match(/^version\s*=\s*"([^"]+)"/m);
    if (!m) throw new Error(`${target.versionFile}: no version = "…" line`);
    return m[1];
  }
  let v = JSON.parse(text);
  for (const key of (target.versionKey ?? 'version').split('.')) v = v?.[key];
  if (typeof v !== 'string') throw new Error(`${target.versionFile}: no ${target.versionKey ?? 'version'}`);
  return v;
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function tagExists(tag) {
  try {
    git('rev-parse', '-q', '--verify', `refs/tags/${tag}`);
    return true;
  } catch {
    return false;
  }
}

function latestTagged(prefix) {
  return git('tag', '-l', `${prefix}*`)
    .split('\n')
    .map((t) => t.slice(prefix.length))
    .filter((v) => SEMVER.test(v))
    .sort(compare)
    .at(-1);
}

// ── changelog ───────────────────────────────────────────────────────────────

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isHeading = (line) => /^## \[/.test(line);
const isLinkDef = (line) => /^\[[^\]]+\]: /.test(line);

/** The body under `## [<version>] - <date>`, without the trailing `---`; null when there's no such heading. */
function section(text, version) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^## \\[${esc(version)}\\] - \\d{4}-\\d{2}-\\d{2}`).test(l));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (isHeading(line) || isLinkDef(line)) break;
    body.push(line);
  }
  while (body.length && /^(---|\s*)$/.test(body.at(-1))) body.pop();
  while (body.length && !body[0].trim()) body.shift();
  return body.join('\n');
}

function unreleasedBody(lines, at) {
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (isHeading(line) || isLinkDef(line)) break;
    body.push(line);
  }
  return body.filter((l) => l.trim() && l.trim() !== '---');
}

function prepare(target, date) {
  const version = readVersion(target);
  const path = resolve(ROOT, target.changelog);
  const text = readFileSync(path, 'utf8');
  if (section(text, version) !== null) return `${target.name}: ${target.changelog} already has [${version}]`;

  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === '## [Unreleased]');
  if (at < 0) throw new Error(`${target.changelog}: no "## [Unreleased]" heading`);
  if (!unreleasedBody(lines, at).length) throw new Error(`${target.changelog}: [Unreleased] is empty; nothing to put under ${version}`);

  // The version this one follows: the first dated heading below Unreleased.
  const prev = lines
    .slice(at + 1)
    .map((l) => l.match(/^## \[([^\]]+)\] - /)?.[1])
    .find((v) => v && SEMVER.test(v));

  lines.splice(at, 1, '## [Unreleased]', '', '---', '', `## [${version}] - ${date}`);

  // Comparison links, when the changelog keeps them.
  const p = target.tagPrefix;
  const base = `https://github.com/${config.repo}`;
  const link = lines.findIndex((l) => l.startsWith('[Unreleased]: '));
  if (link >= 0) {
    const mine = prev ? `${base}/compare/${p}${prev}...${p}${version}` : `${base}/releases/tag/${p}${version}`;
    lines.splice(link, 1, `[Unreleased]: ${base}/compare/${p}${version}...HEAD`, `[${version}]: ${mine}`);
  }

  writeFileSync(path, lines.join('\n'));
  return `${target.name}: moved [Unreleased] to [${version}] - ${date} in ${target.changelog}`;
}

// ── status / check ──────────────────────────────────────────────────────────

function status(target) {
  const version = readVersion(target);
  const tag = `${target.tagPrefix}${version}`;
  return { target, version, tag, pending: !tagExists(tag) };
}

function problems({ target, version, tag, pending }) {
  if (!SEMVER.test(version)) return [`${target.versionFile}: "${version}" isn't a semver version`];
  const out = [];
  const latest = latestTagged(target.tagPrefix);
  if (latest && compare(version, latest) < 0) out.push(`${version} is lower than the latest tag, ${target.tagPrefix}${latest}`);
  if (!pending) return out.map((p) => `${target.name} ${tag}: ${p}`);
  const text = readFileSync(resolve(ROOT, target.changelog), 'utf8');
  const body = section(text, version);
  if (body === null)
    out.push(`${target.changelog} has no "## [${version}] - YYYY-MM-DD" section. Run: node scripts/release.mjs prepare ${target.name}`);
  else if (!body.trim()) out.push(`${target.changelog}: the [${version}] section is empty`);
  return out.map((p) => `${target.name} ${tag}: ${p}`);
}

// ── cli ─────────────────────────────────────────────────────────────────────

const [cmd, ...args] = process.argv.slice(2);
const pick = (names) => {
  if (!names.length) return config.targets;
  return names.map((n) => config.targets.find((t) => t.name === n) ?? die(`no target "${n}" in .github/releases.json`));
};
function die(msg) {
  console.error(msg);
  process.exit(1);
}

try {
  switch (cmd) {
    case 'status': {
      const rows = config.targets.map(status);
      for (const r of rows) console.log(`${r.target.name.padEnd(10)} ${r.tag.padEnd(16)} ${r.pending ? 'to release' : 'released'}`);
      if (args.includes('--github-output')) {
        const out = rows.flatMap((r) => [`${r.target.name}=${r.pending}`, `${r.target.name}_version=${r.version}`, `${r.target.name}_tag=${r.tag}`]);
        appendFileSync(process.env.GITHUB_OUTPUT, out.join('\n') + '\n');
      }
      break;
    }
    case 'check': {
      const found = config.targets.map(status).flatMap(problems);
      if (found.length) die(found.map((p) => `✗ ${p}`).join('\n'));
      console.log('✓ every untagged version has a changelog section');
      break;
    }
    case 'notes': {
      const [target] = pick(args.slice(0, 1));
      if (!args.length) die('usage: release.mjs notes <target>');
      const body = section(readFileSync(resolve(ROOT, target.changelog), 'utf8'), readVersion(target));
      if (body === null) die(`${target.changelog} has no section for ${readVersion(target)}`);
      process.stdout.write(body + '\n');
      break;
    }
    case 'prepare': {
      const flag = args.find((a) => a.startsWith('--date='));
      const date = flag ? flag.slice(7) : new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die(`--date wants YYYY-MM-DD, not "${date}"`);
      for (const t of pick(args.filter((a) => !a.startsWith('--')))) console.log(prepare(t, date));
      break;
    }
    default:
      die('usage: release.mjs check | status [--github-output] | notes <target> | prepare [target...] [--date=YYYY-MM-DD]');
  }
} catch (e) {
  die(e.message);
}
