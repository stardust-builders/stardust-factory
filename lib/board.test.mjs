import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateCost, formatCost, modelLabel, parseProof, stationOf, taskLabel, findTaskByReference} from '../public/board.mjs';

test('maps runner statuses and local overrides to stations', () => {
  assert.equal(stationOf({status: 'Ready for AI'}), 'queued');
  assert.equal(stationOf({status: 'In Progress'}), 'building');
  assert.equal(stationOf({status: 'Awaiting Approval'}), 'needs');
  assert.equal(stationOf({status: 'Blocked'}), 'building');
  assert.equal(stationOf({status: 'Blocked', errorStage: 'queued'}), 'queued');
  assert.equal(stationOf({status: 'Awaiting Approval', errorStage: 'needs'}), 'needs');
  assert.equal(stationOf({status: 'In Review'}), 'merging');
  assert.equal(stationOf({status: 'Awaiting Approval', approvalPending: true}), 'merging');
  assert.equal(stationOf({status: 'Awaiting Approval', commentPending: true}), 'building');
  assert.equal(stationOf({status: 'Done', completedAt: '2026-12-01T10:00:00Z'}), 'done');
  assert.equal(stationOf({status: 'Canceled'}), null);
});

test('prices input and output separately and falls back to a blended rate', () => {
  const split = estimateCost([{provider: 'claude', model: 'claude-opus-5-5', tokens: 2e6,
    breakdown: {inputTokens: 1e6, outputTokens: 1e6}}]);
  assert.equal(split, 24);
  const blended = estimateCost([{provider: 'claude', tokens: 1e6}], 'claude-sonnet-5-5');
  assert.equal(blended.toFixed(2), '3.20');
  assert.equal(estimateCost([{provider: 'codex', tokens: null}]), null);
  assert.equal(formatCost(2.4, false), '~$2.40');
  assert.equal(formatCost(4.2, true), '$4.20');
});

test('labels models the way the board shows them', () => {
  assert.equal(modelLabel('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(modelLabel('gpt-6.1-sol'), 'Codex Sol');
});

test('splits proof into before and after blocks and drops the PR footer', () => {
  const media = name => '/api/task-media?path=factory-proof%2F' + name.repeat(64);
  const img = media('a') + '.png';
  const old = media('b') + '.png';
  const body = 'Removed the duplicate button.\n\n## Before\n\n![Old row](' + old + ')\n\n## After\n\n![New row](' + img +
    ')\n\n[Watch flow](' + media('c') + '.mp4)\n\n[PR · abc1234](https://github.com/x/y/pull/1) · Add **approved** to merge.';
  const proof = parseProof(body, 'Removed the duplicate button.');
  assert.equal(proof.summary, 'Removed the duplicate button.');
  assert.deepEqual(proof.before, [{kind: 'image', src: old, caption: 'Old row'}]);
  assert.deepEqual(proof.after.map(block => block.kind), ['image', 'video']);
});

test('treats proof without sections as after-only and ignores external media hosts', () => {
  const proof = parseProof('Summary line.\n\n![Shot](https://evil.example/x.png)\n\n![Old](https://uploads.linear.app/x.png)');
  assert.equal(proof.summary, 'Summary line.');
  assert.deepEqual(proof.before, []);
  assert.deepEqual(proof.after.map(block => block.kind), ['text', 'text']);
});

test('renders private proof in the same before and after blocks', () => {
  const path = '/api/task-media?path=factory-proof%2F' + 'c'.repeat(64);
  const proof = parseProof('Summary\n\n## Before\n\n![Original](' + path + '.png)\n\n## After\n\n[Watch result](' + path + '.mp4)');
  assert.deepEqual(proof.before, [{kind: 'image', src: path + '.png', caption: 'Original'}]);
  assert.deepEqual(proof.after, [{kind: 'video', src: path + '.mp4', caption: 'result'}]);
});

test('task links use short references and still resolve existing task IDs', () => {
  const id = '0a462704-862d-459a-8cc8-f4b1edf6b4c1';
  const pending = {id};
  const native = {id, identifier: 'FACTORY-0A462704'};
  const migrated = {id: '1f937d4f-48dc-4840-9496-690b4cfd4298', identifier: 'SPA-13'};
  const tasks = [native, migrated];
  assert.equal(taskLabel(pending), 'F-0A462704');
  assert.equal(taskLabel(native), taskLabel(pending));
  assert.equal(taskLabel(migrated), 'SPA-13');
  assert.equal(findTaskByReference(tasks, 'f-0a462704'), native);
  assert.equal(findTaskByReference(tasks, 'FACTORY-0A462704'), native);
  assert.equal(findTaskByReference(tasks, id), native);
  assert.equal(findTaskByReference(tasks, 'SPA-13'), migrated);
  const collision = {...native, id: '0a462704-1111-4222-8333-444444444444'};
  assert.equal(findTaskByReference([...tasks, collision], 'F-0A462704'), undefined);
  assert.equal(findTaskByReference([...tasks, collision], id), native);
});

test('numbered Factory tasks keep their original links', () => {
  const task = {id: '0a462704-862d-459a-8cc8-f4b1edf6b4c1', identifier: 'FACTORY-0A462704', shortIdentifier: 'F-1'};
  for (const reference of ['F-1', 'F-0A462704', task.identifier, task.id]) {
    assert.equal(findTaskByReference([task], reference), task);
  }
  assert.equal(taskLabel(task), 'F-1');
});

test('keeps failed checks and older runner errors readable', async () => {
  const {mergeStatus, taskAttention} = await import('../public/board.mjs');
  assert.equal(mergeStatus({mergeWait:'failed'}), 'Checks failed');
  assert.equal(mergeStatus({mergeWait:'checking', runnerRetrying:true}), 'Retrying');
  assert.equal(stationOf({status:'Blocked', reviewQueued:true}), 'merging');
  assert.equal(stationOf({status:'Blocked', pr:'https://github.com/a/b/pull/1'}), 'merging');
  assert.equal(taskAttention({status:'Blocked', attentionReason:'Runner needs attention. Internal path'}), 'Factory stopped this task. Retry to run the step again.');
  assert.equal(taskAttention({status:'Blocked', attentionReason:'Evidence is still missing. Capture the changed UI.'}), 'Review evidence is incomplete. Capture the changed UI.');
});

test('labels and prices GLM models on both endpoints', () => {
  assert.equal(modelLabel('z-ai/glm-5.3'), 'GLM 5.3');
  assert.equal(modelLabel('glm-5.4'), 'GLM 5.4');
  assert.equal(modelLabel('z-ai/glm-5.3-flash'), 'GLM 5.3 Flash');
  // 1M input and 1M output tokens on GLM 5.3 cost $0.07 + $1.40, not Claude rates.
  const cost = estimateCost([{provider: 'glm', model: 'z-ai/glm-5.3', breakdown: {inputTokens: 1e6, outputTokens: 1e6}}]);
  assert.equal(Math.round(cost * 100), 147);
  assert.equal(Math.round(estimateCost([{provider: 'glm', model: 'z-ai/glm-5.3-flash', breakdown: {inputTokens: 1e6, outputTokens: 0}}]) * 100), 15);
});

test('elapsed minutes parse timestamps and advance', async () => {
 const {minutesSince} = await import('../public/board.mjs');
 const at = '2026-12-03T12:00:00Z';
 assert.equal(minutesSince(at, Date.parse(at)+120000), 2);
 assert.equal(minutesSince(at, Date.parse(at)+180000), 3);
 assert.equal(minutesSince('bad'), null);
});
