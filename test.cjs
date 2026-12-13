'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPulse, buildPreview } = require('./relay.cjs');

const RELAY = path.join(__dirname, 'relay.cjs');
const FAKE = path.join(__dirname, 'fake-agent.cjs');
const PULSE = path.join(__dirname, '..', 'acp-pulse', 'pulse.cjs'); // sibling project, integration only
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-relay-'));
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), 'acp-relay-none.gitconfig') };
let hasGit = true; try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, env: ENV, stdio: 'ignore' });

function repo() {
  const d = tmp();
  git(d, 'init', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(d, 'a.txt'), '1\n2\n'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(d, 'a.txt'), '1\nchanged\n3\n');          // modified
  fs.writeFileSync(path.join(d, 'SECRETNAME.txt'), 'x');              // untracked
  fs.writeFileSync(path.join(d, 'b.txt'), 'b\n'); git(d, 'add', 'b.txt'); // staged
  return d;
}
function run(args, { env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [RELAY, ...args], { cwd, env: { ...ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', (c) => (out += c)); p.stderr.on('data', (c) => (err += c));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const pulseNote = (d) => { const f = path.join(d, 'pulse.md'); fs.writeFileSync(f, '# ACP Pulse — a\r\n\r\n- status: busy\r\n- tool_calls: 4\r\n- secret_key: SECRET\r\nSECRET body\r\n- errors: 1 <b>\r\n'); return f; };
const readLog = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('readPulse keeps allowlisted keys only and sanitises values', () => {
  const d = tmp();
  assert.deepEqual(readPulse(pulseNote(d)), { status: 'busy', tool_calls: '4', errors: '1 b' });
  assert.deepEqual(readPulse(path.join(d, 'missing.md')), { error: 'ENOENT' });
});

test('buildPreview without pulse or git', () => {
  const p = buildPreview({ goal: 'G', next: null }, null, null);
  assert.match(p, /## Goal\n\nG/); assert.doesNotMatch(p, /## Next/); assert.match(p, /no pulse note/); assert.match(p, /not a git repository/);
});

test('preview: goal, next, pulse fields and git stats without filenames', { skip: !hasGit && 'git not installed' }, async () => {
  const d = repo();
  const r = await run(['--goal', 'Ship pulse', '--next', 'write README', '--pulse', pulseNote(d), '--cwd', d]);
  assert.equal(r.code, 0, r.err);
  for (const re of [/## Goal\n\nShip pulse/, /## Next\n\nwrite README/, /- status: busy/, /- tool_calls: 4/, /- branch: feat\/x/,
    /- staged files: 1/, /- modified files: 1/, /- untracked files: 2/, /- unstaged diff: 1 file changed, 2 insertions\(\+\), 1 deletion\(-\)/,
    /- staged diff: 1 file changed, 1 insertion\(\+\)/]) assert.match(r.out, re);
  assert.doesNotMatch(r.out, /SECRET|a\.txt|^changed$/m);
});

test('preview outside git and with missing pulse note', async () => {
  const d = tmp();
  const r = await run(['--goal', 'g', '--pulse', path.join(d, 'nope.md'), '--cwd', d]);
  assert.equal(r.code, 0); assert.match(r.out, /pulse note unavailable \(ENOENT\)/); assert.match(r.out, /not a git repository/);
});

test('usage errors exit 2', async () => {
  for (const a of [[], ['--goal'], ['--goal', 'g', '--send'], ['--goal', 'g', '--', 'x'], ['--goal', 'g', '--timeout', '0'], ['--nope']]) {
    assert.equal((await run(a)).code, 2, a.join(' '));
  }
});

test('send: handshake, streams text, denies permission, clean exit', async () => {
  const d = tmp(); const log = path.join(d, 'log.ndjson');
  const r = await run(['--goal', 'Fix bug', '--cwd', d, '--send', '--', process.execPath, FAKE, 'normal'], { env: { FAKE_LOG: log } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /SECRET-hello world/); assert.match(r.out, /stop reason: end_turn/); assert.match(r.err, /permission request denied/);
  const L = readLog(log);
  assert.deepEqual(L.filter((x) => x.got).map((x) => x.got), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(L.find((x) => x.permission).permission, { outcome: 'selected', optionId: 'no' });
  assert.ok(L.find((x) => x.hasGoal)); assert.ok(L.find((x) => x.stdinEnd), 'agent saw stdin close');
});

test('send: timeout cancels, kills and exits 124', async () => {
  const d = tmp(); const log = path.join(d, 'log.ndjson');
  const t0 = Date.now();
  const r = await run(['--goal', 'g', '--cwd', d, '--timeout', '500', '--send', '--', process.execPath, FAKE, 'hang'], { env: { FAKE_LOG: log } });
  assert.equal(r.code, 124); assert.match(r.err, /timeout/); assert.ok(Date.now() - t0 < 5000);
  assert.ok(readLog(log).find((x) => x.cancelled), 'session/cancel sent');
});

test('send: agent crash exits 1, agent error exits 1, missing exe exits 127', async () => {
  const d = tmp();
  const c = await run(['--goal', 'g', '--cwd', d, '--send', '--', process.execPath, FAKE, 'crash']);
  assert.equal(c.code, 1); assert.match(c.out, /partial/); assert.match(c.err, /exited early \(code 3\)/);
  const e = await run(['--goal', 'g', '--cwd', d, '--send', '--', process.execPath, FAKE, 'error']);
  assert.equal(e.code, 1); assert.match(e.err, /agent error -32000/); assert.doesNotMatch(e.err, /SECRET/);
  const m = await run(['--goal', 'g', '--cwd', d, '--send', '--', 'definitely-not-a-real-exe-xyz']);
  assert.equal(m.code, 127);
});

test('integration: relay --send through acp-pulse, then relay reads the new note', { skip: (!fs.existsSync(PULSE) || !hasGit) && 'needs ../acp-pulse and git' }, async () => {
  const d = repo(); const note = path.join(d, 'notes', 'agent.md');
  const r1 = await run(['--goal', 'Round one', '--cwd', d, '--send', '--', process.execPath, PULSE, '--out', note, '--name', 'fake', '--', process.execPath, FAKE, 'garbage']);
  assert.equal(r1.code, 0, r1.err); assert.match(r1.out, /SECRET-hello world/); assert.match(r1.err, /ignored non-JSON/);
  const n = fs.readFileSync(note, 'utf8');
  for (const re of [/- status: exited/, /- prompts_completed: 1/, /- tool_calls: 1/, /- tool_status: failed=1, pending=1/, /- permission_requests: 1/, /- parse_errors: 1/, /- exit_code: 0/])
    assert.match(n, re);
  assert.doesNotMatch(n, /SECRET|Round one/);
  const r2 = await run(['--goal', 'Round two', '--pulse', note, '--cwd', d]);
  assert.equal(r2.code, 0); assert.match(r2.out, /- status: exited/); assert.match(r2.out, /- tool_status: failed=1, pending=1/); assert.match(r2.out, /- untracked files: 2/);
});
