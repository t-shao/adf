const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) sessionStorage.setItem('adfToken', token);
history.replaceState(null, '', location.pathname);
const element = id => document.getElementById(id);
const value = id => element(id).value;
let cursor = 0;
let currentRun = '';
let state;
let lastEnvelope;
let reference;
let refreshing = false;
const incumbentChanges = new Map();
const incumbentStates = new Map();
const headers = {
  'X-ADF-Session-Token': sessionStorage.getItem('adfToken') || '',
  'Content-Type': 'application/json',
};
async function rpc(method, params = {}) {
  const response = await fetch('/api/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(JSON.stringify(payload.error));
  return payload.result;
}
function show(id, data) {
  element(id).textContent = JSON.stringify(data, null, 2);
}
function append(parent, tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}
function detail(parent, title, data) {
  const node = append(parent, 'details', '');
  node.dataset.title = title;
  append(node, 'summary', title);
  append(node, 'pre', JSON.stringify(data, null, 2));
  return node;
}
function button(parent, title, callback) {
  const node = append(parent, 'button', title);
  node.addEventListener('click', () => guarded(callback));
  return node;
}
async function guarded(callback) {
  try {
    await callback();
  } catch (error) {
    element('action').textContent = error.message;
    element('status').textContent = error.message;
  }
}
async function mutate(method, params) {
  show(
    'action',
    await rpc(method, {
      runId: currentRun,
      actorId: 'web',
      idempotencyKey: crypto.randomUUID(),
      ...params,
    }),
  );
  await inspect();
}
async function download(digest) {
  const response = await fetch('/api/blobs/' + digest, { headers });
  if (!response.ok) throw new Error('Blob unavailable');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = digest + '.blob';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function addCandidate(panel, loop, candidate) {
  const label = candidate.hardGatePassed ? 'hard gate passed' : 'candidate hard gate failed';
  const current =
    loop.incumbent?.recordedSourceRunId === candidate.recordedSourceRunId &&
    loop.incumbent?.recordedEventSeq === candidate.recordedEventSeq;
  const changes = incumbentChanges.get(loop.loopActivationId) ?? [];
  const replaced = changes.some(change => change.recordedEventSeq === candidate.recordedEventSeq && change.recordedSourceRunId === candidate.recordedSourceRunId);
  append(
    panel,
    'p',
    'Iteration ' +
      candidate.iteration +
      ' · ' +
      label +
      ' · score ' +
      (candidate.objectiveScore ?? '—') +
      (current ? ' · Current incumbent' : replaced ? ' · Became incumbent' : ''),
    candidate.hardGatePassed ? 'good' : 'bad',
  );
  button(panel, 'Candidate', () => download(candidate.candidateRef.digest));
  button(panel, 'Report', () => download(candidate.reportRef.digest));
  if (candidate.reportRef.evalReport?.diagnosticsRef) {
    button(panel, 'Diagnostics', () =>
      download(candidate.reportRef.evalReport.diagnosticsRef.digest),
    );
  }
}
function renderLoop(parent, loop, openTitles) {
  const title = loop.nodeId + ' · ' + loop.loopActivationId;
  const panel = detail(parent, title, loop);
  panel.open = openTitles.has(title);
  append(
    panel,
    'p',
    loop.status +
      ' · used ' +
      loop.startedIterations +
      '/' +
      loop.maxIterations +
      ' · remaining ' +
      (loop.maxIterations - loop.startedIterations),
  );
  for (const iteration of loop.iterations) {
    if (iteration.endReason === 'aborted_by_control') {
      append(panel, 'p', 'Iteration ' + iteration.iteration + ' · Interrupted by operator', 'bad');
    }
  }
  for (const candidate of loop.candidates) {
    addCandidate(panel, loop, candidate);
  }
}
function renderAttempt(parent, attempt) {
  const panel = detail(parent, attempt.nodeId + ' · ' + attempt.status, attempt);
  button(panel, 'Recorded envelope', () => {
    element('mode').value = 'recorded';
    element('target').value = attempt.attemptId;
    return preview();
  });
  if (['failed', 'compile_failed'].includes(attempt.status)) {
    const activation = Object.values(state.factsSummary.activations).find(
      item => item.currentAttemptId === attempt.attemptId,
    );
    if (activation) {
      button(panel, 'Retry infrastructure failure', () =>
        mutate('retry_step', {
          targetActivationId: activation.activationId,
          failedAttemptId: attempt.attemptId,
        }),
      );
    }
  }
}
function renderTrajectory() {
  const parent = element('trajectory');
  const openTitles = new Set(
    Array.from(parent.querySelectorAll('details[open]'), node => node.dataset.title),
  );
  parent.replaceChildren();
  detail(parent, 'Run overview', state.run).open = true;
  detail(parent, 'Frame stack', state.frames).open = openTitles.has('Frame stack');
  for (const loop of state.trajectory.loops) {
    renderLoop(parent, loop, openTitles);
  }
  for (const execution of state.executionsSummary) {
    const panel = detail(parent, execution.attemptId + ' · ' + execution.phase, execution);
    if (execution.phase === 'needs_recovery') {
      panel.open = true;
      append(panel, 'p', 'Process recovery required', 'bad');
      button(panel, 'Recheck recovery', () =>
        mutate('recheck_recovery', { attemptId: execution.attemptId }),
      );
    }
  }
  for (const attempt of state.trajectory.attempts) {
    renderAttempt(parent, attempt);
  }
}
function renderControls() {
  const parent = element('controls');
  parent.replaceChildren();
  for (const gate of state.openGates) {
    const panel = detail(parent, 'Gate ' + gate.gateInstanceId, gate);
    panel.open = true;
    for (const outcome of ['pass', 'reject'])
      button(panel, outcome, () =>
        mutate('decide_gate', {
          decisionId: crypto.randomUUID(),
          gateInstanceId: gate.gateInstanceId,
          bindingDigest: gate.bindingDigest,
          outcome,
        }),
      );
  }
  for (const frame of Object.values(state.frames)) {
    if (frame.status === 'active' && frame.iteration !== undefined)
      button(parent, 'Abort iteration ' + frame.iteration, () =>
        mutate('abort_iteration', { expectedIterationFrameId: frame.frameInstanceId }),
      );
  }
  for (const activation of Object.values(state.factsSummary.activations)) {
    if (activation.status === 'awaiting_submit')
      button(parent, 'Preview ' + activation.nodeId, () => {
        element('mode').value = 'activation';
        element('target').value = activation.activationId;
        return preview();
      });
  }
}
async function inspect() {
  if (!currentRun) return;
  const runId = currentRun;
  const next = await rpc('inspect', { runId });
  if (runId !== currentRun) return;
  state = next;
  renderTrajectory();
  renderControls();
  const selected = value('checkpoint');
  element('checkpoint').replaceChildren();
  for (const checkpoint of Object.values(state.checkpoints).filter(item => item.resumable)) {
    const option = append(
      element('checkpoint'),
      'option',
      checkpoint.completedNodeId + ' · ' + checkpoint.checkpointId,
    );
    option.value = checkpoint.checkpointId;
    option.selected = checkpoint.checkpointId === selected;
  }
  element('fork').disabled = !value('checkpoint');
}
async function refresh() {
  const results = await rpc('inspect');
  const runs = element('runs');
  runs.replaceChildren();
  for (const run of results.runs) {
    const option = append(runs, 'option', run.runId + ' · ' + run.status);
    option.value = run.runId;
    option.selected = currentRun === run.runId;
  }
  if (currentRun !== value('runs')) {
    selectRun(value('runs'));
  }
  await inspect();
}
function recordIncumbentChange(event) {
  if (event.kind === 'RunInitialized') {
    for (const loop of Object.values(event.forkRestored?.loopActivations ?? {})) {
      incumbentStates.set(loop.loopActivationId, {
        index: loop.incumbentIndex,
        count: loop.candidates.length,
      });
    }
  }
  if (event.kind !== 'LoopCandidateRecorded') return;
  const previous = incumbentStates.get(event.loopActivationId) ?? { index: null, count: 0 };
  const index = event.nextIncumbentIndex;
  if (index !== null && index === previous.count && index !== previous.index) {
    const changes = incumbentChanges.get(event.loopActivationId) ?? [];
    changes.push({ index, recordedEventSeq: event.candidate.recordedEventSeq,
      recordedSourceRunId: event.candidate.recordedSourceRunId });
    incumbentChanges.set(event.loopActivationId, changes);
  }
  incumbentStates.set(event.loopActivationId, { index, count: previous.count + 1 });
}
async function events() {
  if (!currentRun || refreshing) return;
  refreshing = true;
  const runId = currentRun;
  try {
    const result = await rpc('events', { runId, afterEventSeq: cursor });
    if (runId !== currentRun) return;
    cursor = result.nextCursor;
    if (result.events.length) {
      for (const event of result.events) {
        recordIncumbentChange(event);
      }
      element('events').textContent = (
        element('events').textContent +
        '\n' +
        JSON.stringify(result.events, null, 2)
      ).slice(-90000);
      await inspect();
    }
  } finally {
    refreshing = false;
  }
}
function fieldDiff(before, after, path, changes) {
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return;
  }
  if (
    before &&
    after &&
    typeof before === 'object' &&
    typeof after === 'object' &&
    Array.isArray(before) === Array.isArray(after)
  ) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      fieldDiff(before[key], after[key], path ? path + '.' + key : key, changes);
    }
    return;
  }
  changes.push({ path, before, after });
}
function renderDiff() {
  const parent = element('diff');
  parent.replaceChildren();
  if (!reference || !lastEnvelope) {
    return;
  }
  const changes = [];
  fieldDiff(reference, lastEnvelope, '', changes);
  for (const change of changes) {
    const panel = append(parent, 'details', '');
    append(panel, 'summary', change.path);
    const columns = append(panel, 'div', '', 'diff-columns');
    append(columns, 'pre', JSON.stringify(change.before, null, 2) ?? 'Absent');
    append(columns, 'pre', JSON.stringify(change.after, null, 2) ?? 'Absent');
    panel.open = true;
  }
  if (changes.length === 0) {
    append(parent, 'p', 'Envelopes match exactly', 'good');
  }
}
async function preview() {
  const mode = value('mode');
  const params = { mode, runId: currentRun };
  if (mode === 'recorded') params.attemptId = value('target');
  if (mode === 'activation') params.targetActivationId = value('target');
  if (mode === 'draft')
    Object.assign(params, {
      sourceRunId: currentRun,
      checkpointId: value('checkpoint'),
      draftBundle: JSON.parse(value('draft')),
      targetNodeId: value('target') || undefined,
    });
  const result = await rpc('preview', params);
  if (currentRun !== params.runId) {
    return;
  }
  lastEnvelope = result.envelope;
  show('envelope', result);
  renderDiff();
  if (result.pendingBindings)
    append(
      element('diff'),
      'p',
      'Pending bindings: ' + result.pendingBindings.join(', '),
      'pending',
    );
  if (mode === 'activation' && lastEnvelope)
    button(element('diff'), 'Submit confirmed envelope', () =>
      mutate('submit', {
        runId: params.runId,
        targetActivationId: params.targetActivationId,
        expectedEnvelopeDigest: result.envelopeDigest,
      }),
    );
}
element('refresh').onclick = () => guarded(refresh);
function selectRun(runId) {
  currentRun = runId;
  cursor = 0;
  incumbentChanges.clear();
  incumbentStates.clear();
  lastEnvelope = undefined;
  element('events').textContent = '';
  element('envelope').textContent = '';
  element('diff').replaceChildren();
}
element('runs').onchange = () => {
  selectRun(value('runs'));
  guarded(inspect);
};
element('preview').onclick = () => guarded(preview);
element('reference').onclick = () => {
  reference = lastEnvelope;
  renderDiff();
};
element('fork').onclick = () =>
  guarded(() =>
    mutate('fork', {
      newRunId: value('newRun'),
      sourceRunId: currentRun,
      checkpointId: value('checkpoint'),
      draftBundle: JSON.parse(value('draft')),
      experimentSpecDigest: value('experiment') || undefined,
      runMode: 'debug',
    }).then(refresh),
  );
element('freeze').onclick = () =>
  guarded(async () => {
    const text = JSON.stringify(JSON.parse(value('spec')));
    const bytes = new TextEncoder().encode(text);
    element('experiment').value = (
      await rpc('blob.put', {
        contentBase64: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')),
      })
    ).digest;
  });
element('compare').onclick = () =>
  guarded(async () => {
    const result = await rpc('compare', {
      experimentSpecDigest: value('experiment'),
      baselineRunId: value('baseline'),
      proposedRunId: value('proposed'),
    });
    show('comparison', result);
    element('status').textContent = result.comparable ? result.verdict.decision : '不可作受控对照';
  });
element('cancel').onclick = () =>
  guarded(async () => {
    if (confirm('Cancel the entire run ' + currentRun + '?')) await mutate('cancel', {});
  });
guarded(refresh);
setInterval(() => guarded(events), 1000);
setInterval(() => guarded(inspect), 5000);
