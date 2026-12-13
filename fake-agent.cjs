'use strict';
// Fake ACP v1 agent for tests. Usage: node fake-agent.cjs [normal|crash|hang|error|garbage]
// Writes each outgoing line in fragments to exercise reassembly. Never contacts anything.
const fs = require('node:fs');
const mode = process.argv[2] || 'normal';
const log = process.env.FAKE_LOG;
const note = (o) => { if (log) fs.appendFileSync(log, JSON.stringify(o) + '\n'); };
let nextId = 1000;
const waiting = new Map();

function send(obj) {
  const s = JSON.stringify(obj) + '\n';
  const cut = Math.max(1, Math.floor(s.length / 3));
  process.stdout.write(s.slice(0, cut));
  process.stdout.write(s.slice(cut));
}
const request = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); send({ jsonrpc: '2.0', id, method, params }); });
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });

async function handle(m) {
  if (m.method === undefined) { const r = waiting.get(m.id); waiting.delete(m.id); if (r) r(m); return; }
  note({ got: m.method });
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (m.method === 'session/new') {
    if (mode === 'error') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'SECRET-ERROR-TEXT' } });
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
  }
  if (m.method === 'session/cancel') return note({ cancelled: true });
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId;
    const text = m.params.prompt.map((b) => b.text).join('');
    note({ promptLen: text.length, hasGoal: /Goal/.test(text) });
    if (mode === 'crash') { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } }); process.exit(3); }
    if (mode === 'hang') return;
    if (mode === 'garbage') process.stdout.write('not json at all\n');
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SECRET-hello ' } });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'SECRET-TOOL', kind: 'edit', status: 'pending' });
    const perm = await request('session/request_permission', {
      sessionId: sid, toolCall: { toolCallId: 't1' },
      options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    });
    note({ permission: perm.result && perm.result.outcome });
    const allowed = perm.result && perm.result.outcome && perm.result.outcome.optionId === 'ok';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed' });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } });
}

let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) handle(JSON.parse(l)); }
});
process.stdin.on('end', () => { note({ stdinEnd: true }); process.exit(0); });
