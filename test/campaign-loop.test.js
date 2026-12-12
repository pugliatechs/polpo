const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const InstanceManager = require('../src/server/instances');
const { PendingApprovals } = require('../src/server/approvals');
const { CampaignManager } = require('../src/campaign');
const { CampaignStore } = require('../src/campaign/store');
const def = require('../src/campaign/definition');
const gateRunner = require('../src/campaign/gate-runner');

/**
 * Campaigns, phase 2 (docs/campaigns.md, section 9): the loop that keeps
 * the agent working between your decisions, milestone verdicts and
 * budgets.
 */

const DEF = {
  version: 1,
  name: 'storage-engine',
  objective: 'Replace the in-memory index with a crash-safe engine',
  milestones: [
    { id: 'm1-format', goal: 'On-disk format', gate: { run: ['make', 'test-format'] }, accept: 'round-trips every fixture' },
    { id: 'm2-recovery', goal: 'Crash recovery', gate: { run: ['make', 'test-crash'] }, accept: 'no acknowledged write lost' },
  ],
};

/** A stand-in SessionController: real instances, no agent processes. */
function fakeController(im) {
  const calls = { start: [], prompts: [], handOver: [] };
  return {
    calls,
    transcriptPathFor() { return null; },
    agentFor(inst) { return inst && inst._agent ? {} : null; },
    async start(o) {
      calls.start.push(o);
      const inst = im.register({ name: o.name, cwd: o.cwd, project: 'p' });
      inst._agent = true;
      im.setControl(inst.id, { canReceivePrompts: true, heldBy: o.heldBy });
      return { ok: true, instanceId: inst.id };
    },
    sendPrompt(id, text, o) {
      calls.prompts.push({ id, text, source: o.source });
      im.addMessage(id, { role: 'user', content: text, source: o.source });
      return { ok: true, queued: false };
    },
    checkHandback() { return null; },
    release(id) { im.setControl(id, { canReceivePrompts: false, heldBy: null }); },
    handOver(id, heldBy) {
      calls.handOver.push({ id, heldBy });
      im.setControl(id, { canReceivePrompts: true, heldBy });
      return true;
    },
  };
}

/** A gate whose results are scripted run by run; the last one repeats. */
function scriptedGate(results) {
  const queue = results.slice();
  const fn = (o) => {
    fn.started.push(o);
    fs.writeFileSync(o.logPath, 'log\n');
    const r = queue.length > 1 ? queue.shift() : queue[0];
    return {
      done: Promise.resolve(Object.assign({ exit: 0, signal: null, timedOut: false, durationMs: 1000, logSha256: 'abc', tail: 'ok' }, r)),
      cancel() {},
    };
  };
  fn.started = [];
  return fn;
}

const PASS = { exit: 0, tail: 'all fixtures round-trip' };
const FAIL = (n) => ({ exit: 1, tail: 'FAIL fixture_' + n + ' at 0x' + (1000 + n).toString(16) + 'abcdef in ' + n + 'ms\nexpected header v2' });

async function waitFor(check, what) {
  for (let i = 0; i < 200; i++) {
    const v = check();
    if (v) return v;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail('timed out waiting for ' + (what || 'a condition'));
}

async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
}

describe('Campaign loop', () => {
  let tmp, repo, im, approvals, ctl, store, mgr, gate, tree, clock;

  function makeManager(opts) {
    return new CampaignManager(Object.assign({
      instanceManager: im,
      sessionController: ctl,
      approvals,
      store,
      runGate: gate,
      gitState: async () => Object.assign({}, tree),
      commitsSince: async () => ['abc1234 write the header'],
      now: () => clock,
    }, opts || {}));
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polpo-campaign-loop-'));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.polpo'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.polpo', 'campaign.json'), JSON.stringify(DEF, null, 2));
    im = new InstanceManager();
    approvals = new PendingApprovals(im);
    ctl = fakeController(im);
    store = new CampaignStore({ root: path.join(tmp, 'state') });
    gate = scriptedGate([PASS]);
    tree = { commit: 'c0', dirty: false, treeHash: null };
    clock = 1_000_000;
    mgr = makeManager();
  });

  afterEach(() => {
    mgr.destroy();
    approvals.destroy();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function started(budgets) {
    if (budgets) {
      fs.writeFileSync(path.join(repo, '.polpo', 'campaign.json'), JSON.stringify(Object.assign({}, DEF, { budgets }), null, 2));
    }
    const out = mgr.create({ cwd: repo, channel: 'dashboard' });
    assert.equal(out.ok, true, JSON.stringify(out));
    const ans = await mgr.answer(out.campaign.campaignId, out.decision.decisionId, {
      answer: 'approve', hash: out.decision.details.hash, channel: 'dashboard', decidedBy: 'user',
    });
    assert.equal(ans.ok, true, JSON.stringify(ans));
    const c = mgr.get('storage-engine');
    assert.equal(c.status, 'active');
    return c;
  }

  /** One agent turn: busy, the files become `next`, idle. */
  async function turn(c, next, meta) {
    im.updateStatus(c.instanceId, 'busy');
    clock += 60_000;
    if (next) tree = Object.assign({}, tree, next);
    im.updateStatus(c.instanceId, 'idle', Object.assign({ stopReason: 'end_turn' }, meta || {}));
    await settle();
  }

  const prompts = () => ctl.calls.prompts.map((p) => p.text);
  const lastPrompt = () => prompts()[prompts().length - 1];
  const pending = (c, kind) => (c.decisions || []).filter((d) => d.status === 'pending' && d.kind === kind);
  const ledgerKinds = (c) => mgr.ledgerSince(c.id, 0, 1000).entries.map((e) => e.kind);

  it('briefs the agent on the loop and how to ask', async () => {
    const c = await started();
    assert.match(prompts()[0], /polpo runs the gate and sends you its result/);
    assert.match(prompts()[0], /ask with your question tool/);
    assert.equal(c.progress.milestone, 'm1-format');
    assert.equal(c.progress.startCommit, 'c0');
    assert.equal(ctl.calls.start[0].isolateSettings, true, 'never with the desk\'s settings files');
  });

  it('records a desk mode the session did not keep', async () => {
    const start = ctl.start;
    ctl.start = async (o) => Object.assign(await start(o), { droppedMode: 'auto' });
    const c = await started();
    const e = mgr.ledgerSince(c.id, 0, 1000).entries.find((x) => x.kind === 'permission_mode_dropped');
    assert.equal(e.mode, 'auto');
  });

  it('gates a turn that changed the files and sends a failure back', async () => {
    gate = scriptedGate([FAIL(1)]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started();
    await turn(c, { dirty: true, treeHash: 't1' });
    await waitFor(() => gate.started.length === 1, 'the gate');
    await waitFor(() => /It failed: exit code 1/.test(lastPrompt()), 'the failure prompt');
    assert.match(lastPrompt(), /expected header v2/);
    assert.match(lastPrompt(), /`make test-format`/);
    assert.equal(ctl.calls.prompts[ctl.calls.prompts.length - 1].source, 'polpo');
    assert.equal(c.progress.failure.count, 1);
  });

  it('does not gate a turn that only talked, reminds once, then pauses on a budget', async () => {
    const c = await started();
    const before = prompts().length;
    await turn(c, null);
    assert.equal(gate.started.length, 0);
    assert.equal(prompts().length, before + 1);
    assert.match(lastPrompt(), /without changing any file/);
    await turn(c, null);
    const b = pending(c, 'budget');
    assert.equal(b.length, 1);
    assert.equal(b[0].details.reason, 'no_change');
    assert.deepEqual(b[0].options, ['continue', 'redirect', 'pause']);
    assert.equal(prompts().length, before + 1, 'nothing sent once the loop paused');
    assert.ok(ledgerKinds(c).includes('budget_pause'));
  });

  it('leaves a turn in which you denied something to you', async () => {
    const c = await started();
    const before = prompts().length;
    im.updateStatus(c.instanceId, 'busy');
    approvals.emit('settled', { instanceId: c.instanceId, decision: { behavior: 'deny' }, meta: { channel: 'dashboard' } });
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn' });
    await settle();
    assert.equal(prompts().length, before);
    assert.equal(c.progress.noChange, 0);
  });

  it('notices a change to an untracked file by its content', async () => {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'new.txt'), 'one');
    const a = await gateRunner.gitState(repo);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'two');
    const b = await gateRunner.gitState(repo);
    assert.equal(a.commit, b.commit);
    assert.notEqual(a.treeHash, b.treeHash);
    // A large one is compared by size and time, not read every turn.
    fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
    const c1 = await gateRunner.gitState(repo);
    fs.appendFileSync(path.join(repo, 'big.bin'), 'x');
    const c2 = await gateRunner.gitState(repo);
    assert.notEqual(c1.treeHash, c2.treeHash);
    assert.equal((await gateRunner.gitState(repo)).treeHash, c2.treeHash, 'stable when nothing changed');
    const commits = await gateRunner.commitsSince(repo, null);
    assert.equal(commits.length, 1);
    assert.match(commits[0], /^[0-9a-f]{7,} init$/);
  });

  it('asks for a verdict when the gate passes and sends nothing until you answer', async () => {
    const c = await started();
    const before = prompts().length;
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0], 'the verdict');
    assert.deepEqual(v.options, ['accept', 'reject', 'redirect', 'stop']);
    assert.equal(v.details.commit, 'c1');
    assert.deepEqual(v.details.commits, ['abc1234 write the header']);
    assert.match(v.text, /passed its gate/);
    assert.equal(prompts().length, before);
    await turn(c, { commit: 'c2' });
    assert.equal(gate.started.length, 1, 'no gate while a verdict waits');
  });

  it('accepts: write-back, then the next milestone; the last one completes the campaign', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' });
    let v = await waitFor(() => pending(c, 'verdict')[0]);
    let out = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.match(lastPrompt(), /accepted milestone m1-format/);
    assert.match(lastPrompt(), /write the decisions and requirements/);
    assert.equal(c.writeBack, 'm1-format');
    await turn(c, { commit: 'c2' });
    await waitFor(() => c.activeMilestone === 'm2-recovery', 'the next milestone');
    assert.equal(c.writeBack, null);
    assert.equal(c.progress.startCommit, 'c2');
    assert.match(lastPrompt(), /previous milestone .* was accepted/);
    assert.match(lastPrompt(), /Crash recovery/);
    assert.equal(gate.started.length, 2, 'the write-back changed the tree, so it is gated again');

    await turn(c, { commit: 'c3' });
    v = await waitFor(() => pending(c, 'verdict')[0]);
    out = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    assert.match(lastPrompt(), /ends the campaign/);
    await turn(c, { commit: 'c4' });
    await waitFor(() => c.status === 'completed', 'the end of the campaign');
    assert.deepEqual(ctl.calls.handOver.map((h) => h.heldBy), ['dashboard']);
    assert.ok(ledgerKinds(c).includes('milestone_started'));
    assert.ok(ledgerKinds(c).includes('completed'));
    assert.equal(mgr.prompt(c.id, 'more').error, 'not_active');
    assert.equal(mgr.runGate(c.id).error, 'campaign_stopped');
  });

  it('withdraws the acceptance when the write-back breaks the gate, and asks again once it passes', async () => {
    gate = scriptedGate([PASS, FAIL(7), PASS]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started();
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    await turn(c, { commit: 'c2' });
    await waitFor(() => ledgerKinds(c).includes('write_back_failed'), 'the withdrawn acceptance');
    assert.equal(c.writeBack, null);
    assert.equal(c.activeMilestone, 'm1-format');
    assert.match(lastPrompt(), /write-back broke the gate, so milestone m1-format is not accepted yet/);
    assert.match(lastPrompt(), /FAIL fixture_7/);
    assert.equal(pending(c, 'verdict').length, 0);
    await turn(c, { commit: 'c3' });
    const again = await waitFor(() => pending(c, 'verdict')[0], 'a new verdict');
    assert.notEqual(again.decisionId, v.decisionId);
    assert.equal(again.details.commit, 'c3');
  });

  it('advances without a gate when the write-back changed nothing', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    await turn(c, null);
    await waitFor(() => c.activeMilestone === 'm2-recovery', 'the next milestone');
    assert.equal(gate.started.length, 1);
  });

  it('refuses a verdict while the agent is working', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    im.updateStatus(c.instanceId, 'busy');
    const out = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(out.error, 'session_busy');
    assert.equal(v.status, 'pending');
    assert.equal(c.writeBack || null, null);
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn' });
    await settle();
    const ok = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  });

  it('rejects with a reason and redirects', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' });
    let v = await waitFor(() => pending(c, 'verdict')[0]);
    const noText = await mgr.answer(c.id, v.decisionId, { answer: 'reject', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(noText.error, 'text_required');
    await mgr.answer(c.id, v.decisionId, { answer: 'reject', text: 'a torn header is replayed twice', channel: 'dashboard', decidedBy: 'user' });
    assert.match(lastPrompt(), /rejected milestone m1-format/);
    assert.match(lastPrompt(), /a torn header is replayed twice/);
    assert.match(lastPrompt(), /Add a check that fails on it/);
    const verdicts = mgr.ledgerSince(c.id, 0, 1000).entries.filter((e) => e.kind === 'verdict');
    assert.equal(verdicts[0].verdict, 'reject');

    await turn(c, { commit: 'c2' });
    v = await waitFor(() => pending(c, 'verdict')[0]);
    await mgr.answer(c.id, v.decisionId, { answer: 'redirect', text: 'use a write-ahead log', channel: 'dashboard', decidedBy: 'user' });
    assert.match(lastPrompt(), /redirects milestone m1-format:\nuse a write-ahead log/);
    assert.equal(c.activeMilestone, 'm1-format');
  });

  it('refuses a verdict on files that changed since, and gates them again', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    tree = Object.assign({}, tree, { dirty: true, treeHash: 'desk-edit' });
    const out = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(out.error, 'decision_superseded');
    assert.equal(out.reason, 'tree_changed');
    assert.equal(c.writeBack || null, null);
    const again = await waitFor(() => pending(c, 'verdict')[0], 'a new verdict');
    assert.notEqual(again.decisionId, v.decisionId);
    assert.equal(again.details.treeHash, 'desk-edit');
    assert.equal(gate.started.length, 2);
  });

  it('a verdict is always yours, and stop ends the campaign', async () => {
    mgr.destroy();
    mgr = makeManager({ agentMay: new Set(['question', 'budget', 'resume']) });
    const c = await started();
    await turn(c, { commit: 'c1' });
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    const byAgent = await mgr.answer(c.id, v.decisionId, { answer: 'accept', channel: 'gateway:pa', decidedBy: 'agent' });
    assert.equal(byAgent.error, 'agent_may_not_decide');
    const out = await mgr.answer(c.id, v.decisionId, { answer: 'stop', channel: 'dashboard', decidedBy: 'user', text: 'enough' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(c.status, 'stopped');
  });

  it('pauses on the same failure repeated, and continue sends the failure again', async () => {
    gate = scriptedGate([FAIL(1), FAIL(2), FAIL(3)]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started({ same_failure_limit: 3 });
    await turn(c, { dirty: true, treeHash: 't1' });
    await waitFor(() => c.progress.failure && c.progress.failure.count === 1);
    await turn(c, { dirty: true, treeHash: 't2' });
    await waitFor(() => c.progress.failure.count === 2, 'numbers and hex ids do not make it new');
    const sent = prompts().length;
    await turn(c, { dirty: true, treeHash: 't3' });
    const b = await waitFor(() => pending(c, 'budget')[0], 'the budget decision');
    assert.equal(b.details.reason, 'same_failure');
    assert.match(b.text, /failed its gate the same way 3 times/);
    assert.equal(prompts().length, sent);
    const out = await mgr.answer(c.id, b.decisionId, { answer: 'continue', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.match(lastPrompt(), /It failed: exit code 1/);
    assert.equal(c.progress.failure.count, 0);
  });

  it('a different failure starts counting again', async () => {
    gate = scriptedGate([FAIL(1), { exit: 2, tail: 'segfault in recovery' }, FAIL(1)]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started({ same_failure_limit: 2 });
    await turn(c, { dirty: true, treeHash: 't1' });
    await waitFor(() => c.progress.failure && c.progress.failure.count === 1);
    await turn(c, { dirty: true, treeHash: 't2' });
    await waitFor(() => c.progress.failure.count === 1 && /segfault/.test(lastPrompt()));
    assert.equal(pending(c, 'budget').length, 0);
  });

  it('pauses when the turns budget is spent; redirect restarts the counters', async () => {
    gate = scriptedGate([FAIL(1), { exit: 2, tail: 'other' }]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started({ turns_per_milestone: 2 });
    await turn(c, { dirty: true, treeHash: 't1' });
    await waitFor(() => /It failed/.test(lastPrompt()));
    await turn(c, { dirty: true, treeHash: 't2' });
    const b = await waitFor(() => pending(c, 'budget')[0]);
    assert.equal(b.details.reason, 'turns');
    assert.equal(mgr.describe(c).loop.turns, 2);
    await mgr.answer(c.id, b.decisionId, { answer: 'redirect', text: 'start from the header', channel: 'dashboard', decidedBy: 'user' });
    assert.match(lastPrompt(), /start from the header/);
    assert.equal(mgr.describe(c).loop.turns, 0);
  });

  it('counts working hours without the time an approval waited', async () => {
    gate = scriptedGate([FAIL(1)]);
    mgr.destroy();
    mgr = makeManager();
    const c = await started({ hours_per_milestone: 1, turns_per_milestone: 100, same_failure_limit: 100 });
    im.updateStatus(c.instanceId, 'busy');
    clock += 20 * 60_000;
    im.setPendingApproval(c.instanceId, { toolUseId: 'toolu_1' });
    clock += 5 * 60 * 60_000; // five hours waiting for you
    im.clearPendingApproval(c.instanceId);
    clock += 20 * 60_000;
    tree = Object.assign({}, tree, { dirty: true, treeHash: 't1' });
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn' });
    await waitFor(() => /It failed/.test(lastPrompt()), 'under budget: feedback');
    // 20 + 20 minutes of work and a 1 second gate; the five hours waiting do not count.
    assert.equal(Math.round(c.progress.workMs / 60000), 40);
    im.updateStatus(c.instanceId, 'busy');
    clock += 30 * 60_000;
    tree = Object.assign({}, tree, { treeHash: 't2' });
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn' });
    const b = await waitFor(() => pending(c, 'budget')[0], 'the hours budget');
    assert.equal(b.details.reason, 'hours');
  });

  it('ignores an idle with background work still running', async () => {
    const c = await started();
    const before = prompts().length;
    im.updateStatus(c.instanceId, 'busy');
    tree = Object.assign({}, tree, { commit: 'c1' });
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn', backgroundTasks: 1 });
    await settle();
    assert.equal(gate.started.length, 0);
    assert.equal(prompts().length, before);
    im.updateStatus(c.instanceId, 'idle', { stopReason: 'end_turn' });
    await waitFor(() => gate.started.length === 1, 'gated once the background work ended');
  });

  it('pauses on a refusal instead of pushing the agent', async () => {
    const c = await started();
    await turn(c, { commit: 'c1' }, { stopReason: 'refusal' });
    const b = pending(c, 'budget')[0];
    assert.equal(b.details.reason, 'refusal');
    assert.equal(gate.started.length, 0);
    const out = await mgr.answer(c.id, b.decisionId, { answer: 'pause', channel: 'dashboard', decidedBy: 'user' });
    assert.equal(out.ok, true);
    assert.equal(c.status, 'paused');
  });

  it('does nothing while paused, and refuses prompts while its gate runs', async () => {
    let release;
    const slow = (o) => {
      fs.writeFileSync(o.logPath, '');
      return { done: new Promise((r) => { release = () => r({ exit: 1, signal: null, timedOut: false, durationMs: 1, logSha256: 'x', tail: 'no' }); }), cancel() {} };
    };
    mgr.destroy();
    mgr = makeManager({ runGate: slow });
    const c = await started();
    await turn(c, { commit: 'c1' });
    await waitFor(() => c.gateRunning, 'the gate to start');
    assert.equal(mgr.prompt(c.id, 'look at this').error, 'gate_running');
    release();
    await waitFor(() => !c.gateRunning);
    await settle();
    mgr.pause(c.id, { channel: 'dashboard' });
    const before = prompts().length;
    await turn(c, { commit: 'c2' });
    assert.equal(prompts().length, before);
  });

  it('a passing gate you run yourself asks for the verdict too', async () => {
    const c = await started();
    const out = mgr.runGate(c.id, {}, { channel: 'dashboard' });
    assert.equal(out.ok, true);
    const v = await waitFor(() => pending(c, 'verdict')[0]);
    assert.equal(v.milestone, 'm1-format');
  });

  it('keeps its counters across a restart', async () => {
    const c = await started();
    await turn(c, null);
    assert.equal(c.progress.noChange, 1);
    mgr.destroy();
    mgr = makeManager();
    mgr.load();
    const back = mgr.get('storage-engine');
    assert.equal(back.status, 'paused');
    assert.equal(back.progress.noChange, 1);
    assert.equal(back.progress.turns, 1);
  });
});

describe('Campaign budgets', () => {
  it('defaults so an unattended loop always stops, overridable per host and per file', () => {
    assert.deepEqual(def.defaultBudgets({}), { turns_per_milestone: 60, same_failure_limit: 4 });
    assert.deepEqual(def.defaultBudgets({ POLPO_CAMPAIGN_TURNS_PER_MILESTONE: '10', POLPO_CAMPAIGN_SAME_FAILURE_LIMIT: '2' }),
      { turns_per_milestone: 10, same_failure_limit: 2 });
    assert.throws(() => def.defaultBudgets({ POLPO_CAMPAIGN_TURNS_PER_MILESTONE: '0' }), /positive integer/);
    assert.throws(() => def.defaultBudgets({ POLPO_CAMPAIGN_SAME_FAILURE_LIMIT: 'many' }), /positive integer/);
    const eff = def.effectiveBudgets({ budgets: { turns_per_milestone: 5, hours_per_milestone: 2 } }, def.defaultBudgets({}));
    assert.deepEqual(eff, { turns_per_milestone: 5, hours_per_milestone: 2, same_failure_limit: 4 });
  });
});
