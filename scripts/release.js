#!/usr/bin/env node
'use strict';

/**
 * Version and release helper for HERMES TASK OPS.
 *
 *   node scripts/release.js show
 *   node scripts/release.js check
 *   node scripts/release.js patch [--dry-run] [--note "..."]
 *   node scripts/release.js minor --confirm-minor
 *   node scripts/release.js major --confirm-major --breaking
 *   node scripts/release.js tag
 *
 * Version rules and guardrails are documented in docs/VERSIONING.md.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(ROOT, 'VERSION');
const PKG_FILE = path.join(ROOT, 'package.json');
const SKILL_FILE = path.join(ROOT, 'SKILL.md');
const HTML_FILE = path.join(ROOT, 'public', 'index.html');
const CHANGELOG_FILE = path.join(ROOT, 'CHANGELOG.md');
const SEMVER = /^\d+\.\d+\.\d+$/;

const argv = process.argv.slice(2);
const command = argv[0] || 'show';
const args = argv.slice(1);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const noPush = flags.has('--no-push');
const dryRun = flags.has('--dry-run');

function fail(message) {
  console.error('\n[release] ' + message + '\n');
  process.exit(1);
}

function readVersion() {
  const v = fs.readFileSync(VERSION_FILE, 'utf8').trim();
  if (!SEMVER.test(v)) fail('VERSION must be MAJOR.MINOR.PATCH, got ' + JSON.stringify(v));
  return v;
}

function parts(v) {
  return v.split('.').map((n) => parseInt(n, 10));
}

function nextVersion(kind, current) {
  const [major, minor, patch] = parts(current);
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  if (kind === 'major') return `${major + 1}.0.0`;
  fail('unknown release kind: ' + kind);
}

function git(gitArgs, options = {}) {
  const finalArgs = ['-C', ROOT];
  if (process.env.GITHUB_RESOLVE_IP) {
    finalArgs.push('-c', 'http.curloptResolve=github.com:443:' + process.env.GITHUB_RESOLVE_IP);
  }
  const result = spawnSync('git', finalArgs.concat(gitArgs), {
    cwd: ROOT,
    stdio: options.inherit ? 'inherit' : 'pipe',
    encoding: 'utf8',
    env: process.env,
  });
  if (result.status !== 0) {
    fail('git ' + gitArgs.join(' ') + ' failed:\n' + (result.stderr || result.stdout || ''));
  }
  return (result.stdout || '').trim();
}

function run(cmd, cmdArgs, useShell = false) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
    shell: useShell,
  });
  if (result.status !== 0) fail(cmd + ' ' + cmdArgs.join(' ') + ' failed');
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function checkConsistency() {
  const v = readVersion();
  const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
  const skillPath = SKILL_FILE;
  const isRepo = fs.existsSync(path.join(ROOT, '.git'));
  const skillMatch = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8').match(/^version:\s*(\S+)/m) : null;
  const html = fs.readFileSync(HTML_FILE, 'utf8');
  const htmlMatch = html.match(/<span class="ver" id="ver"[^>]*>v(\d+\.\d+\.\d+)<\/span>/);
  const issues = [];
  if (pkg.version !== v) issues.push(`package.json is ${pkg.version}`);
  if (fs.existsSync(skillPath)) {
    if (!skillMatch || skillMatch[1] !== v) issues.push(`SKILL.md is ${skillMatch ? skillMatch[1] : 'missing version'}`);
  }
  if (!htmlMatch || htmlMatch[1] !== v) issues.push(`public/index.html is ${htmlMatch ? htmlMatch[1] : 'missing'}`);
  const apkMetaFile = path.join(ROOT, 'android', 'dist', 'HermesTaskOps.apk.meta.json');
  if (fs.existsSync(apkMetaFile)) {
    try {
      const am = JSON.parse(fs.readFileSync(apkMetaFile, 'utf8'));
      if (am && am.version && am.version !== v) issues.push(`APK metadata is ${am.version} (expected ${v}); rebuild with bash android/build.sh`);
    } catch { issues.push('APK metadata is unreadable; rebuild with bash android/build.sh'); }
  }
  if (issues.length) fail('version mismatch:\n- ' + issues.join('\n- ') + '\nRun the release script instead of editing copies.');
  return v;
}

function writeVersion(v) {
  fs.writeFileSync(VERSION_FILE, v + '\n', 'utf8');
  const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
  pkg.version = v;
  fs.writeFileSync(PKG_FILE, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  if (fs.existsSync(SKILL_FILE)) {
    const skill = fs.readFileSync(SKILL_FILE, 'utf8').replace(/^version:\s*.*$/m, 'version: ' + v);
    fs.writeFileSync(SKILL_FILE, skill, 'utf8');
  }
  const html = fs.readFileSync(HTML_FILE, 'utf8').replace(
    /(<span class="ver" id="ver"[^>]*>)v\d+\.\d+\.\d+(<\/span>)/,
    '$1v' + v + '$2'
  );
  fs.writeFileSync(HTML_FILE, html, 'utf8');
}

function noteValue() {
  const inline = args.find((a) => a.startsWith('--note='));
  if (inline) return inline.slice('--note='.length);
  const i = args.indexOf('--note');
  return i >= 0 ? (args[i + 1] || '') : '';
}

function ensureChangelog(v, note) {
  let text = fs.readFileSync(CHANGELOG_FILE, 'utf8');
  if (text.includes('## [' + v + ']')) return;
  const entry = `\n## [${v}] - ${new Date().toISOString().slice(0, 10)}\n\n- ${note || 'Release ' + v}\n`;
  text = text.replace(/^# Changelog\s*\n/, '# Changelog\n' + entry + '\n');
  fs.writeFileSync(CHANGELOG_FILE, text, 'utf8');
}

function requireClean() {
  const dirty = git(['status', '--porcelain']);
  if (dirty) fail('working tree is not clean. Commit or stash before releasing.\n' + dirty);
}

function requireMain() {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') fail('releases must run from main, current branch is ' + branch);
}

function ensureGuards(kind) {
  if (kind === 'minor' && !flags.has('--confirm-minor')) {
    fail('minor is a medium change. Re-run with --confirm-minor after reviewing docs/VERSIONING.md.');
  }
  if (kind === 'major') {
    if (!flags.has('--confirm-major') || !flags.has('--breaking')) {
      fail('major is for breaking changes only. Re-run with --confirm-major --breaking.');
    }
    const note = noteValue();
    const changelog = fs.readFileSync(CHANGELOG_FILE, 'utf8');
    if (!/BREAKING CHANGE/i.test(note) && !/BREAKING CHANGE/i.test(changelog)) {
      fail('major requires a written BREAKING CHANGE note in CHANGELOG.md or --note.');
    }
  }
}

function runTests() {
  console.log('[release] running tests');
  run(npmCommand(), ['test'], process.platform === 'win32');
  run(process.execPath, ['--no-warnings', 'bin/test-hermes.js']);
}

function tagExists(v) {
  return git(['tag', '--list', 'v' + v]) === 'v' + v;
}

function push(v) {
  if (noPush) {
    fail('本地版本必须同步到 GitHub；请去掉 --no-push 后重试。');
  }
  console.log('[release] pushing main and v' + v);
  git(['push', 'origin', 'main'], { inherit: true });
  git(['push', 'origin', 'v' + v], { inherit: true });
}

function bump(kind) {
  const current = checkConsistency();
  const next = nextVersion(kind, current);
  if (dryRun) {
    console.log(`[release] dry run: ${current} -> ${next} (${kind})`);
    return;
  }
  requireClean();
  requireMain();
  ensureGuards(kind);
  runTests();
  if (tagExists(next)) fail('tag v' + next + ' already exists');
  writeVersion(next);
  ensureChangelog(next, noteValue());
  checkConsistency();
  git(['add', 'VERSION', 'package.json', 'SKILL.md', 'public/index.html', 'CHANGELOG.md']);
  git(['commit', '-m', `chore(release): v${next}`], { inherit: true });
  git(['tag', '-a', 'v' + next, '-m', `HERMES TASK OPS v${next}`], { inherit: true });
  push(next);
  console.log(`[release] released v${next}`);
}

function tagCurrent() {
  const current = checkConsistency();
  requireClean();
  requireMain();
  if (tagExists(current)) fail('tag v' + current + ' already exists');
  runTests();
  git(['tag', '-a', 'v' + current, '-m', `HERMES TASK OPS v${current}`], { inherit: true });
  push(current);
  console.log(`[release] tagged v${current}`);
}

function main() {
  if (command === 'show') {
    const v = readVersion();
    console.log(`current: ${v}`);
    console.log(`patch:   ${nextVersion('patch', v)}`);
    console.log(`minor:   ${nextVersion('minor', v)}`);
    console.log(`major:   ${nextVersion('major', v)}`);
    return;
  }
  if (command === 'check') {
    console.log('version ' + checkConsistency() + ' is consistent');
    return;
  }
  if (command === 'tag') {
    tagCurrent();
    return;
  }
  if (command === 'patch' || command === 'minor' || command === 'major') {
    bump(command);
    return;
  }
  fail('unknown command: ' + command + '\nTry show, check, patch, minor, major or tag.');
}

main();
