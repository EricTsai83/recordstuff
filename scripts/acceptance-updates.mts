/** Packaged handler/model integration + optional real capture. Native Tray clicks are explicitly not claimed. */
import fs from 'node:fs';
import { APP_SETTINGS_PATH, runnerArgs, scrubbedEnv } from './lib/runner/runner-env.mts';
import { escapeRegExp, groupAlive, recordStuffPids, stopGroup } from './lib/runner/processes.mts';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { prepareUpdateAcceptance, acceptanceExitCode, safeCaptureShortcut, createAcceptanceOutput, assertLockContract, type CaseResult } from './lib/acceptance/update-acceptance.mts';
import { acceleratorToKeystroke, createMaterialProfile, keystrokeScript, materialOpenArgs, removeMaterialProfile } from './lib/acceptance/acceptance.mts';
import { hasTool, requireMediaTimeout } from './lib/verification/media-tools.mts';
import { DESKTOP_BLOCKED_EXIT, DesktopBlockedError, beginDesktopRound, type DesktopRound } from './lib/runner/desktop-session.mts';
import { roundExit } from './lib/runner/round-exit.mts';
import { readLogPairs, verifyRecording } from './lib/verification/verify-recording.mts';
import { blocksSuccess } from './lib/verification/verify.mts';
import type { AcceptanceSnapshot, AcceptanceConfig, Scenario } from './fixtures/update-acceptance';
import type { TrayMenuItem } from '../src/main/menus/tray-model';
import type { AppAction } from '../src/main/app/ui-model';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DAY = 86_400_000;
const { values } = (() => {
  try {
    return parseArgs({ args: runnerArgs(), options: {
      full: { type: 'boolean', default: false },
      'logic-only': { type: 'boolean', default: false }, out: { type: 'string' },
      'require-native-ui': { type: 'boolean', default: false },
    } });
  } catch (error) {
    // A mistyped option is a usage error, as in the other runners, not a failed round.
    console.error(`${error instanceof Error ? error.message : String(error)}\nusage: pnpm acceptance:updates [-- --full] [--logic-only] [--require-native-ui] [--out <new directory>]`);
    process.exit(2);
  }
})();
const parent = path.join(ROOT, 'docs/verification/measurements');
fs.mkdirSync(parent, { recursive: true });
const dir = values.out ? path.resolve(values.out) : fs.mkdtempSync(path.join(parent, `${new Date().toISOString().replace(/[:.]/g, '-')}-updates-`));
if (values.out) {
  try { createAcceptanceOutput(dir); } // Never reuse/overwrite evidence from another run.
  catch (error) { console.error(`Cannot create new acceptance output directory ${dir}: ${String(error)}`); process.exit(2); }
}
const workspace = path.join(dir, 'workspace');
const cases: CaseResult[] = [];
const feedScenarios: Scenario[] = values.full
  ? ['older', 'http-fallback', 'malformed', 'prerelease', 'architecture', 'offline', 'timeout', 'current']
  : ['http-fallback', 'offline', 'current'];
const feedCase = values.full ? 'version filters, fallback, failure and recovery' : 'fallback, failure and recovery';
const requiredCases = ['preflight and isolation', 'build, sign, launch and initial check', 'manual checking, overlap and timestamp', feedCase, 'newer version and intercepted download action', 'language and preference survive real process restart', 'launch rate limit and due launch failure', 'launch announces a newer version once', ...(!values['logic-only'] ? ['real recording: deferred check and deferred result'] : []), 'shutdown cancels pending check'];
const protectedFiles = [path.join(ROOT, 'src/main/index.ts'), path.join(ROOT, 'package.json'), APP_SETTINGS_PATH];
let config: AcceptanceConfig = { now: Date.now(), scenario: 'current' };
let sequence = 0, appMayBeRunning = false, cancelled = false;
let materialProfile: string | undefined;
let child: ReturnType<typeof spawn> | undefined;
/** The process group `run` started last; a failed build's cleanup confirms it is gone. */
let lastGroup: number | undefined;
const env: NodeJS.ProcessEnv = { ...scrubbedEnv(), PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` };
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const hash = (p: string): string => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const beforeHashes = protectedFiles.map(file => fs.existsSync(file) ? hash(file) : null);
class Blocked extends Error {}
let desktop: DesktopRound | undefined;
function record(name: string, status: CaseResult['status'], detail: string, required = true): void {
  cases.push({ name, status, detail, required });
  console.log(`${status}: ${name} — ${detail}`);
}
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try { if (cancelled) throw new Blocked('run interrupted'); await fn(); record(name, 'pass', 'Assertions passed; snapshots/events are retained.'); }
  catch (error) { record(name, error instanceof Blocked ? 'blocked' : 'fail', String(error)); throw error; }
}
async function wait<T>(read: () => Promise<T | undefined>, label: string, timeout = 30_000, cleanup = false): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (cancelled && !cleanup) throw new Blocked('run interrupted');
    const result = await read(); if (result !== undefined) return result;
    await pause(75);
  }
  throw new Error(`Timed out waiting for ${label} (${timeout} ms)`);
}
async function command(command: object, cleanup = false): Promise<AcceptanceSnapshot> {
  const name = `${++sequence}.json`, file = path.join(dir, 'requests', name);
  fs.writeFileSync(file + '.tmp', JSON.stringify(command)); fs.renameSync(file + '.tmp', file);
  return wait(async () => {
    const response = path.join(dir, 'responses', name);
    if (!fs.existsSync(response)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(response, 'utf8')) as { ok: boolean; snapshot: AcceptanceSnapshot; error?: string };
    if (!parsed.ok) throw new Error(parsed.error);
    if ((command as { kind?: string }).kind !== 'quit') assert.deepEqual(parsed.snapshot.errors, []);
    return parsed.snapshot;
  }, `fixture command ${JSON.stringify(command)}`, 30_000, cleanup);
}
const snapshot = (): Promise<AcceptanceSnapshot> => command({ kind: 'snapshot' });
async function until(predicate: (s: AcceptanceSnapshot) => boolean, label: string, timeout = 30_000): Promise<AcceptanceSnapshot> {
  return wait(async () => { const s = await snapshot(); return predicate(s) ? s : undefined; }, label, timeout);
}
const action = (action: AppAction): Promise<AcceptanceSnapshot> => command({ kind: 'action', action });
async function scenario(scenario: Scenario, advance = 0): Promise<void> {
  config = { scenario, now: config.now + advance }; await command({ kind: 'configure', config });
}
function settingsChoice(s: AcceptanceSnapshot, group: string): { id: string; label: string } {
  const found = s.settings.groups.find(g => g.id === group);
  const checked = found?.choices.find(c => c.checked);
  assert(found && checked, `Settings group missing or unset: ${group}`);
  return { id: checked.id, label: checked.label };
}
function menuAction(s: AcceptanceSnapshot, action: AppAction): Exclude<TrayMenuItem, { kind: 'separator' }> {
  if (action === 'checkUpdates' || action === 'openUpdate') {
    const group = s.settings.groups.find(g => g.id === 'updates');
    const choice = group?.choices.find(c => c.id === (action === 'checkUpdates' ? 'check' : 'open'));
    assert(group && choice, `Settings update action missing: ${action}`);
    return { kind: 'item', action, label: choice.label, enabled: group.enabled && choice.enabled };
  }
  const item = s.model.menu.find(i => i.kind === 'item' && JSON.stringify(i.action) === JSON.stringify(action));
  assert(item && item.kind === 'item', `Menu action missing: ${JSON.stringify(action)}`);
  return item;
}
async function run(program: string, args: string[], cwd: string, label: string, timeout = 300_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const fd = fs.openSync(path.join(dir, `${label}.log`), 'a');
    const proc = child = spawn(program, args, { cwd, env, stdio: ['ignore', fd, fd], detached: true });
    lastGroup = proc.pid;
    fs.closeSync(fd);
    let timedOut = false;
    // The whole group (pnpm, electron-builder, codesign) is stopped, SIGKILL after 5 s, before the step fails, so
    // cleanup never removes the workspace beneath a build that is still writing it.
    const timer = setTimeout(() => {
      timedOut = true;
      void stopGroup(proc.pid).catch(() => undefined).finally(() => reject(new Error(`${label} timed out after ${timeout} ms; see ${label}.log`)));
    }, timeout);
    proc.on('error', error => { clearTimeout(timer); child = undefined; reject(error); });
    proc.on('exit', code => {
      clearTimeout(timer); child = undefined;
      if (!timedOut) code === 0 ? resolve() : reject(new Error(`${label} exited ${code}; see ${label}.log`));
    });
  });
}
async function start(build: boolean): Promise<void> {
  for (const file of ['ready.json', 'stopped.json']) fs.rmSync(path.join(dir, file), { force: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  appMayBeRunning = true; // Also cover open succeeding just before its parent times out.
  await run('pnpm', [build ? 'start:app' : 'open:app'], workspace, build ? 'build' : `reopen-${sequence}`);
  await wait(async () => fs.existsSync(path.join(dir, 'ready.json')) ? true : undefined, 'fixture ready');
  const s = await snapshot();
  assert.equal(s.recording.type === 'idle' || s.recording.type === 'needsPermission', true);
}
async function stop(cleanup = false): Promise<void> {
  if (!appMayBeRunning) return;
  const bundle = path.join(workspace, 'dist/mac-arm64/RecordStuff.app');
  // Production app.quit waits for Recorder.shutdown and saves a recording before exiting.
  if (fs.existsSync(path.join(dir, 'ready.json'))) {
    // A fixture that already ended (a crash, or a quit an interrupted stop had sent) has no endpoint to answer:
    // asking it to quit would only wait out the deadline and report a live fixture that does not exist.
    const ready = JSON.parse(fs.readFileSync(path.join(dir, 'ready.json'), 'utf8')) as Partial<AcceptanceSnapshot>;
    const alive = (pid: unknown): boolean => {
      if (typeof pid !== 'number') return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    if (!alive(ready.pid) && !recordStuffPids(bundle).length) { appMayBeRunning = false; return; }
    await command({ kind: 'quit' }, cleanup);
    await wait(async () => fs.existsSync(path.join(dir, 'stopped.json')) ? true : undefined, 'saved shutdown', 30_000, cleanup);
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'stopped.json'), 'utf8')) as AcceptanceSnapshot;
    assert(s.recording.type === 'idle' || s.recording.type === 'needsPermission', 'shutdown did not settle');
    await wait(async () => {
      try { process.kill(s.pid, 0); return undefined; } catch { return true; }
    }, 'owned fixture process exit', 30_000, cleanup);
  } else {
    // A failed build can be cleaned only after confirming no fixture executable and no build process remain.
    if (recordStuffPids(bundle).length) throw new Error('Fixture has no control endpoint; left intact for manual cleanup.');
    if (groupAlive(lastGroup)) throw new Error(`The build's process group ${lastGroup} is still running; left intact for manual cleanup.`);
  }
  appMayBeRunning = false;
}
async function restart(): Promise<void> { await stop(); await start(false); }
async function sendShortcut(): Promise<void> {
  const state = await snapshot();
  let running: number[];
  try { running = recordStuffPids(); } catch (error) { throw new Blocked(`Cannot confirm ownership of the running recording shortcut: ${String(error)}`); }
  if (!running.length) throw new Blocked('Cannot confirm ownership of the running recording shortcut.');
  let accelerator: string;
  try { accelerator = safeCaptureShortcut(state.pid, running, state.hotkey); }
  catch (error) { throw new Blocked(String(error)); }
  const key = acceleratorToKeystroke(accelerator);
  if (!key) throw new Blocked(`Cannot type accelerator ${accelerator} through System Events.`);
  const r = spawnSync('osascript', ['-e', keystrokeScript(key)], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) throw new Blocked(`System Events shortcut unavailable: ${r.stderr || r.error}`);
}
async function closeMaterial(): Promise<void> {
  if (!materialProfile) return;
  // Unique profile path generated by this run; never kill the user's browser instances.
  const profile = materialProfile;
  // Escaped, so a `TMPDIR` with regex characters still matches only this profile.
  const pattern = escapeRegExp(profile);
  const result = spawnSync('pkill', ['-f', pattern]);
  if (result.status !== 0 && result.status !== 1) throw new Error('Cannot close the owned material browser');
  await wait(async () => spawnSync('pgrep', ['-f', pattern]).status === 1 ? true : undefined, 'material browser exit', 10_000, true);
  const problem = await removeMaterialProfile(profile);
  if (problem) throw new Error(problem);
  materialProfile = undefined;
}
function report(): void {
  // A lock or a display turned off during capture makes the round blocked even when a case also failed, but never hides a fixture left running,
  // material left open or a changed user setting; an interrupt with none of those exits 130/143; a required case that
  // could not run is blocked only when nothing failed (round-exit.mts).
  // The report says what the exit code says.
  const verdict = acceptanceExitCode(cases);
  const cleanupCases = new Set(['fixture shutdown', 'material cleanup', 'source and user settings unchanged']);
  const exit = roundExit({ cleanupIncomplete: cases.some(c => cleanupCases.has(c.name) && c.status === 'fail'), interrupted: cancelledBy,
    desktopLost: Boolean(desktop?.lostAt), blocked: verdict === DESKTOP_BLOCKED_EXIT, failed: verdict === 1 }).code;
  // Said from the case that compared them, never assumed: a changed hash must not read as "unchanged" here.
  const unchanged = cases.find(c => c.name === 'source and user settings unchanged')?.status;
  const settingsLine = unchanged === 'pass' ? 'No user settings were changed'
    : unchanged === 'fail' ? 'Source or user settings CHANGED during the round (see "source and user settings unchanged")'
    : 'Whether source or user settings changed was not checked';
  const data = { exitCode: exit, mode: values.full ? 'full' : 'smoke', feedScenarios, scope: values['logic-only'] ? 'packaged handler/model integration only' : 'packaged handler/model integration + real shortcut capture', cases, workspaceRetained: appMayBeRunning };
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(data, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'report.md'), ['# Update acceptance', '', `Result: ${exit === 0 ? 'PASS for the stated scope' : exit === 2 ? 'BLOCKED / INCOMPLETE' : exit === 1 ? 'FAIL' : `INTERRUPTED (${cancelledBy}); cleanup complete`}`, '', `Mode: ${data.mode}; feed scenarios: ${feedScenarios.join(", ")}. Scope: ${data.scope}. Actions use the production handler and real tray context; shell.openExternal is intercepted. Saved and update notifications are intercepted in the fixture to keep capture material unobscured. This is not native mouse/Tray, notification or visual-browser acceptance.`, '', ...cases.map(c => `- **${c.status}** ${c.name}${c.required ? '' : ' (outside required scope)'}: ${c.detail}`), '', 'Evidence: report.json, build.log, requests/, responses/, events.jsonl, logs/, and recording-verify.json when capture ran.', '', `Fixture left running: ${appMayBeRunning}. Recordings and logs are retained. ${settingsLine}; no network disconnect, publication or installation was performed.`, ''].join('\n'));
  process.exitCode = exit;
  console.log(`Report: ${path.join(dir, 'report.md')}`);
}
/** The first signal names the exit code once cleanup has run (round-exit.mts). */
let cancelledBy: 'SIGINT' | 'SIGTERM' | undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  cancelled = true;
  cancelledBy ??= signal;
  if (child?.pid) try { process.kill(-child.pid, 'SIGTERM'); } catch {}
});

// A usage error, before the workspace or any report exists.
if (!values['logic-only']) requireMediaTimeout();
try {
  await check('preflight and isolation', async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Blocked('Packaged acceptance currently requires macOS arm64.');
    let running: number[];
    try { running = recordStuffPids(); } catch (error) { throw new Blocked(`Cannot check for a running RecordStuff: ${String(error)}`); }
    if (running.length) throw new Blocked(`Quit RecordStuff before acceptance; never interrupt a user recording. Running: ${running.join(', ')}`);
    if (!values['logic-only'] && (!hasTool('ffmpeg') || !hasTool('ffprobe') || !fs.existsSync('/Applications/Google Chrome.app'))) throw new Blocked('Real capture requires Chrome, ffmpeg and ffprobe.');
    // Real capture records the primary display; keep it awake and refuse a locked session.
    if (!values['logic-only']) desktop = await beginDesktopRound().catch((cause: unknown) => { throw cause instanceof DesktopBlockedError ? new Blocked(cause.message) : cause; });
    fs.mkdirSync(workspace);
    prepareUpdateAcceptance(ROOT, workspace, dir);
    fs.mkdirSync(path.join(dir, 'requests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'responses'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({ head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim(), platform: process.platform, arch: process.arch, os: os.release(), sourceMain: hash(path.join(ROOT, 'src/main/index.ts')), instrumentedMain: hash(path.join(workspace, 'src/main/index.ts')), fixture: hash(path.join(ROOT, 'scripts/fixtures/update-acceptance.ts')) }, null, 2));
  });
  await check('build, sign, launch and initial check', async () => {
    await start(true);
    const s = await until(s => s.update.kind === 'current', 'initial check');
    assert.equal(s.calls.length, 1); assert.equal(s.preference.lastAttempt, config.now);
    const appPath = path.join(workspace, 'dist/mac-arm64/RecordStuff.app');
    fs.writeFileSync(path.join(dir, 'artifact.json'), JSON.stringify({ appPath, asarSha256: hash(path.join(appPath, 'Contents/Resources/app.asar')) }, null, 2));
  });
  await check('manual checking, overlap and timestamp', async () => {
    await scenario('delayed', 1000); const before = (await snapshot()).calls.length;
    await action('checkUpdates'); const busy = await until(s => s.pending === 1, 'pending check');
    // A running check keeps its button focusable and marks it busy (358d3cb); the call count below proves no overlap.
    assert.equal(busy.update.kind, 'checking');
    assert.equal(busy.settings.groups.find(g => g.id === 'updates')?.choices.find(c => c.id === 'check')?.busy, true);
    await action('checkUpdates'); assert.equal((await snapshot()).calls.length, before + 1);
    await command({ kind: 'release' }); await until(s => s.update.kind === 'available', 'newer result');
    await scenario('current', 1000); await action('checkUpdates');
    const current = await until(s => s.update.kind === 'current', 'current version');
    assert.equal(current.update.kind === 'current' && current.update.checkedAt, config.now);
    assert(current.settings.groups.find(g => g.id === 'updates')?.note?.includes(new Date(config.now).toLocaleString('en')));
  });
  await check(feedCase, async () => {
    for (const name of feedScenarios) {
      await scenario(name); const before = await snapshot();
      await action('checkUpdates');
      const s = await until(s => s.update.kind !== 'checking', name, 25_000);
      const ok = ['older', 'http-fallback', 'current'].includes(name);
      assert.equal(s.update.kind, ok ? 'current' : 'failed');
      assert.equal(s.calls.length - before.calls.length, ['older', 'current'].includes(name) ? 1 : 2);
      if (name === 'timeout') assert.equal(s.aborted - before.aborted, 2);
      if (name === 'offline') {
        assert.equal(menuAction(s, 'openUpdate').enabled, true);
        await action('openUpdate');
        assert.deepEqual((await snapshot()).opened.slice(before.opened.length), ['https://github.com/EricTsai83/recordstuff/releases']);
      }
    }
  });
  await check('newer version and intercepted download action', async () => {
    await scenario('newer'); await action('checkUpdates');
    const s = await until(s => s.update.kind === 'available', 'available version');
    assert(menuAction(s, 'openUpdate').label.includes(s.update.kind === 'available' ? s.update.version : 'missing'));
    await action('openUpdate'); assert.deepEqual((await snapshot()).opened.slice(s.opened.length), ['https://record.ericts.com/download?platform=mac']);
    // A manual result is shown in the panel, never announced, and counts as told.
    const shown = s.update.kind === 'available' ? s.update.version : 'missing';
    // The told version is saved after the result is shown; wait for the write instead of racing it.
    const told = await until(t => t.preference.notifiedVersion === shown, 'manual result saved as told');
    assert.deepEqual(told.announced, []);
  });
  await check('language and preference survive real process restart', async () => {
    await action({ setLanguage: 'zh-TW' }); await action({ setUpdateChecks: false });
    await scenario('current', DAY + 1); await restart();
    const s = await snapshot(); assert.equal(s.language, 'zh-TW'); assert.equal(s.preference.enabled, false); assert.equal(s.calls.length, 0);
    assert.equal(menuAction(s, 'checkUpdates').label, '檢查更新…');
    // The settings panel projects the same committed values, in the same language.
    // The panel's title key since b262188; judge the language, not the copy.
    assert.equal(s.settings.title, 'RecordStuff');
    assert.equal(settingsChoice(s, 'language').label, '繁體中文');
    assert.equal(settingsChoice(s, 'updateChecks').id, 'off');
    await action('checkUpdates'); await until(s => s.update.kind === 'current', 'manual while preference off');
    await action({ setLanguage: 'en' }); await action({ setUpdateChecks: true });
    const restored = await snapshot();
    assert.equal(settingsChoice(restored, 'language').id, 'en');
    assert.equal(settingsChoice(restored, 'updateChecks').id, 'on');
  });
  await check('launch rate limit and due launch failure', async () => {
    await restart(); assert.equal((await snapshot()).calls.length, 0);
    await scenario('current', DAY + 1); await restart(); await until(s => s.update.kind === 'current', 'due launch');
    assert.equal((await snapshot()).calls.length, 1);
    await scenario('offline', DAY + 1); await restart();
    const s = await until(s => s.calls.length === 2 && s.update.kind === 'idle', 'silent failed launch');
    assert.equal(menuAction(s, 'checkUpdates').label, 'Check for updates…');
    await restart(); assert.equal((await snapshot()).calls.length, 0); // Failed attempts are rate-limited too.
  });
  await check('launch announces a newer version once', async () => {
    await scenario('next', DAY + 1); await restart();
    // The announcement precedes the asynchronous save of the told version; wait for both.
    const first = await until(s => s.update.kind === 'available' && s.announced.length === 1 && s.preference.notifiedVersion === s.update.version, 'launch announcement saved as told');
    const version = first.update.kind === 'available' ? first.update.version : 'missing';
    assert.deepEqual(first.announced, [version]);
    // The next due launch finds the same version: the panel shows it, the banner does not repeat.
    await scenario('next', DAY + 1); await restart();
    const again = await until(s => s.update.kind === 'available', 'second due launch');
    assert.deepEqual(again.announced, []); assert.equal(again.preference.notifiedVersion, version);
    // Leave a rate-limited, idle check for the recording case, which judges the deferred result from idle.
    await restart(); assert.equal((await snapshot()).update.kind, 'idle');
  });
  if (!values['logic-only']) await check('real recording: deferred check and deferred result', async () => {
    const before = await snapshot();
    if (before.recording.type !== 'idle') throw new Blocked('Screen/system-audio permission unavailable; not reset or bypassed.');
    assertLockContract(before);
    materialProfile = createMaterialProfile('update');
    const material = spawnSync('open', materialOpenArgs(path.join(ROOT, 'scripts/test-material.html'), materialProfile), { timeout: 10_000 });
    assert.equal(material.status, 0); await pause(5000);
    await scenario('delayed'); const count = (await snapshot()).calls.length;
    await sendShortcut(); await until(s => s.recording.type === 'recording', 'real recording started');
    await action('checkUpdates'); const deferred = await snapshot();
    assert.equal(deferred.calls.length, count); assertLockContract(deferred);
    await pause(10_000); await sendShortcut();
    await until(s => s.recording.type === 'idle' && s.pending === 1, 'save then deferred request');
    // A second recording starts with a request already in flight. Release the result while recording.
    await sendShortcut(); await until(s => s.recording.type === 'recording', 'second recording started');
    await command({ kind: 'release' }); await pause(250);
    // The result waits for the save, and the row no longer says a check is running (f9e891e).
    const hidden = await snapshot(); assert.notEqual(hidden.update.kind, 'checking'); assert.notEqual(hidden.update.kind, 'available');
    assert.equal(menuAction(hidden, 'checkUpdates').label, 'Check for updates…'); assertLockContract(hidden);
    await pause(10_000); await sendShortcut();
    const saved = await until(s => s.recording.type === 'idle' && s.update.kind === 'available', 'saved and update published');
    assert.equal(menuAction(saved, 'openUpdate').enabled, true); assertLockContract(saved);
    await closeMaterial();
    const recordings = fs.readdirSync(path.join(dir, 'recordings')).filter(f => f.endsWith('.mp4'));
    assert.equal(recordings.length, 2);
    const results = recordings.map(name => {
      const file = path.join(dir, 'recordings', name);
      const result = verifyRecording(file, readLogPairs(path.join(dir, 'logs/recordstuff.log')), { expectedDurationSeconds: 10, sync: true, required: { energy: true, sync: true } });
      return { file, result };
    });
    fs.writeFileSync(path.join(dir, 'recording-verify.json'), JSON.stringify(results, null, 2));
    for (const r of results) {
      const unmet = r.result.checks.filter(c => blocksSuccess(c.verdict));
      assert.equal(unmet.length, 0, `Media integrity not established: ${r.file}: ${unmet.map(c => `${c.metric} ${c.verdict}${c.note ? ` (${c.note})` : ''}`).join('; ')}`);
      const sync = r.result.measurement.sync;
      assert(sync.status === 'measured' && sync.value.pairs >= 5, `Test material not captured cleanly: ${path.basename(r.file)}, ${sync.status === 'measured' ? `${sync.value.pairs} matched flash/beep pairs of ${sync.value.flashes} flashes / ${sync.value.beeps} beeps` : `sync ${sync.status}: ${sync.reason}`} (at least 5 required).`);
    }
  });
  else record('real recording', 'not-run', 'Explicit --logic-only scope; no capture claim.', false);
  await check('shutdown cancels pending check', async () => {
    await scenario('delayed'); await action('checkUpdates'); await until(s => s.pending === 1, 'request before shutdown');
    // A sticky fixture error must not prevent observing a successful, graceful quit.
    await assert.rejects(command({ kind: 'expected-invalid-command' }), /unknown command/);
    await stop();
    const stopped = JSON.parse(fs.readFileSync(path.join(dir, 'stopped.json'), 'utf8')) as AcceptanceSnapshot;
    assert.deepEqual(stopped.errors, ['Error: unknown command'], 'Unexpected error during shutdown');
    assert(stopped.aborted >= 1); assert.equal(stopped.update.kind, 'checking');
  });
} catch (error) {
  console.error(String(error));
} finally {
  try { await stop(true); record('fixture shutdown', 'pass', 'Owned app exited; no running recording or user app was killed.'); }
  catch (error) { record('fixture shutdown', 'fail', `Left fixture intact: ${String(error)}`); }
  try { await closeMaterial(); } catch (error) { record('material cleanup', 'fail', String(error)); }
  if (desktop) { desktop.end(); record('desktop stayed awake and unlocked', desktop.lostAt ? 'blocked' : 'pass', desktop.summary); }
  if (!appMayBeRunning) fs.rmSync(workspace, { recursive: true, force: true });
  for (const name of requiredCases) if (!cases.some(c => c.name === name)) record(name, 'not-run', 'An earlier failure/blocked prerequisite prevented execution.');
  const afterHashes = protectedFiles.map(file => fs.existsSync(file) ? hash(file) : null);
  record('source and user settings unchanged', JSON.stringify(beforeHashes) === JSON.stringify(afterHashes) ? 'pass' : 'fail', 'Compared source index, package manifest and real user settings before/after.');
  record('native Tray clicks / visible browser / subjective listening', 'blocked', 'Not exercised by the handler/model driver. Computer Use windowless Tray access previously returned -10005; manual/native-driver evidence is separate.', values['require-native-ui']);
  report();
}
