#!/usr/bin/env node
'use strict';
// acp-relay — build a Markdown handoff from a Pulse note + git stats; optionally send it to an ACP v1 agent.
// MIT © CodeBloodedAI. Node 20+, builtins only.
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');

const PULSE_KEYS = ['status', 'sessions', 'prompts', 'prompts_completed', 'stop_reasons', 'tool_calls',
  'tool_status', 'permission_requests', 'errors', 'last_error_code', 'exit_code', 'updated_at'];

function usage(msg) {
  if (msg) process.stderr.write(`relay: ${msg}\n`);
  process.stderr.write('usage: acp-relay --goal TEXT [--next TEXT] [--pulse NOTE.md] [--cwd DIR] [--timeout MS] [--send -- executable args...]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const o = { goal: null, next: null, pulse: null, cwd: process.cwd(), timeout: 120000, send: false, cmd: null, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) usage(`${a} needs a value`); return v; };
    if (a === '--') { o.cmd = argv[i + 1]; o.args = argv.slice(i + 2); break; }
    if (a === '--goal') o.goal = val();
    else if (a === '--next') o.next = val();
    else if (a === '--pulse') o.pulse = val();
    else if (a === '--cwd') o.cwd = val();
    else if (a === '--timeout') { o.timeout = Number(val()); if (!(o.timeout > 0)) usage('--timeout must be > 0'); }
    else if (a === '--send') o.send = true;
    else if (a === '-h' || a === '--help') usage();
    else usage(`unknown option ${a}`);
  }
  if (!o.goal) usage('--goal is required');
  if (o.send && !o.cmd) usage('--send needs -- executable');
  if (!o.send && o.cmd) usage('agent command given without --send');
  return o;
}

// Only allowlisted "- key: value" lines from a Pulse note; anything else is ignored.
function readPulse(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { error: e.code || 'unreadable' }; }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^- ([a-z_]+): (.{0,200})$/.exec(line);
    if (m && PULSE_KEYS.includes(m[1])) out[m[1]] = m[2].replace(/[^\w .:=,+-]/g, '');
  }
  return out;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
}

// Counts and stats only — no file names or diff content.
function gitStats(cwd) {
  try {
    const st = git(cwd, ['status', '--porcelain=v1', '--branch']).split(/\r?\n/).filter(Boolean);
    const head = st[0] && st[0].startsWith('## ') ? st.shift().slice(3) : '';
    const branch = head.replace(/^No commits yet on /, '').split('...')[0].split(' ')[0] || 'unknown';
    const c = { staged: 0, modified: 0, untracked: 0, conflicted: 0 };
    for (const l of st) {
      const x = l[0], y = l[1];
      if (x === '?') c.untracked++;
      else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) c.conflicted++;
      else { if (x !== ' ') c.staged++; if (y !== ' ') c.modified++; }
    }
    const shortstat = (extra) => (git(cwd, ['diff', '--shortstat', ...extra]).trim() || 'no changes');
    let staged = 'no changes';
    try { staged = shortstat(['--cached']); } catch {}
    return { branch: branch.replace(/[^\w./-]/g, '_'), ...c, unstagedDiff: shortstat([]), stagedDiff: staged };
  } catch { return null; }
}

function buildPreview(o, pulse, g) {
  const L = ['# Handoff', '', '## Goal', '', o.goal, ''];
  if (o.next) L.push('## Next', '', o.next, '');
  L.push('## Agent pulse', '');
  if (!pulse) L.push('- (no pulse note given)');
  else if (pulse.error) L.push(`- pulse note unavailable (${pulse.error})`);
  else if (!Object.keys(pulse).length) L.push('- pulse note had no recognised fields');
  else for (const k of PULSE_KEYS) if (k in pulse) L.push(`- ${k}: ${pulse[k]}`);
  L.push('', '## Repository', '');
  if (!g) L.push('- not a git repository (or git unavailable)');
  else {
    L.push(`- branch: ${g.branch}`, `- staged files: ${g.staged}`, `- modified files: ${g.modified}`,
      `- untracked files: ${g.untracked}`, `- conflicted files: ${g.conflicted}`,
      `- unstaged diff: ${g.unstagedDiff}`, `- staged diff: ${g.stagedDiff}`);
  }
  L.push('');
  return L.join('\n');
}

function send(o, preview) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(o.cmd, o.args, { stdio: ['pipe', 'pipe', 'inherit'], shell: false, windowsHide: true }); }
    catch (e) { process.stderr.write(`relay: cannot start agent: ${e.code || e.message}\n`); return resolve(127); }
    let id = 0, done = false, sessionId = null, buf = '';
    const dec = new (require('node:string_decoder').StringDecoder)('utf8');
    const pending = new Map();
    const write = (m) => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); };
    const call = (method, params) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); write({ id: i, method, params }); });
    const finish = (code, msg) => {
      if (done) return; done = true;
      clearTimeout(timer);
      if (msg) process.stderr.write(`relay: ${msg}\n`);
      for (const p of pending.values()) p.rej(new Error('closed'));
      child.stdin.end();
      const kill = setTimeout(() => { try { child.kill(); } catch {} }, 1500);
      const settle = () => { clearTimeout(kill); resolve(code); };
      if (child.exitCode !== null || child.signalCode !== null) settle(); else child.once('close', settle);
    };
    const timer = setTimeout(() => {
      if (sessionId) write({ method: 'session/cancel', params: { sessionId } });
      finish(124, `timeout after ${o.timeout} ms`);
    }, o.timeout);

    function onMessage(m) {
      if (m.method === undefined) {
        const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
        return m.error ? p.rej(Object.assign(new Error(`agent error ${m.error.code}`), { rpc: true })) : p.res(m.result);
      }
      if (m.method === 'session/update') {
        const u = m.params && m.params.update;
        if (u && u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') process.stdout.write(String(u.content.text));
        return;
      }
      if (m.id === undefined) return;
      if (m.method === 'session/request_permission') {
        const opts = (m.params && m.params.options) || [];
        const rej = opts.find((x) => x.kind === 'reject_once') || opts.find((x) => x.kind === 'reject_always');
        process.stderr.write('relay: permission request denied\n');
        return write({ id: m.id, result: { outcome: rej ? { outcome: 'selected', optionId: rej.optionId } : { outcome: 'cancelled' } } });
      }
      write({ id: m.id, error: { code: -32601, message: 'Method not supported by acp-relay' } });
    }

    child.stdout.on('data', (c) => {
      buf += dec.write(c);
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { process.stderr.write('relay: ignored non-JSON line from agent\n'); continue; }
        if (m && typeof m === 'object') onMessage(m);
      }
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish(127, `cannot start agent: ${e.code || e.message}`));
    child.on('close', (code) => finish(1, `agent exited early (code ${code})`));

    (async () => {
      await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const s = await call('session/new', { cwd: require('node:path').resolve(o.cwd), mcpServers: [] });
      sessionId = s && s.sessionId;
      if (!sessionId) throw Object.assign(new Error('session/new returned no sessionId'), { rpc: true });
      const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: preview }] });
      process.stdout.write(`\n\n[relay] stop reason: ${(r && r.stopReason) || 'unknown'}\n`);
      finish(0);
    })().catch((e) => finish(1, e.rpc ? e.message : null));
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const preview = buildPreview(o, o.pulse ? readPulse(o.pulse) : null, gitStats(o.cwd));
  process.stdout.write(preview);
  if (!o.send) return;
  process.stdout.write('\n---\n[relay] sending to agent...\n\n');
  process.exitCode = await send(o, preview);
}

if (require.main === module) main();
module.exports = { parseArgs, readPulse, gitStats, buildPreview };
