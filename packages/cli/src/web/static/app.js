const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) sessionStorage.setItem('adfToken', token);
history.replaceState(null, '', location.pathname);

const element = (id) => document.getElementById(id);
const value = (id) => element(id).value;
const headers = {
  'X-ADF-Session-Token': sessionStorage.getItem('adfToken') || '',
  'Content-Type': 'application/json',
};
let currentRun = '';
let cursor = 0;
let inspectedHead = -1;
let lastInspectAt = 0;
const runSummaries = new Map();
let state;
let runs = [];
let refreshing = false;
let refreshingRuns = false;
let lastEnvelope;
let reference;
let previewRevision = 0;
let selectionRevision = 0;
const incumbentChanges = new Map();
const incumbentStates = new Map();

async function api(path, body) {
  const response = await fetch(path, {
    headers,
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const policySynced = response.headers.get('X-ADF-Policy-Synced');
  const statuses = [];
  if (response.headers.get('X-ADF-Deployment') === 'trusted-only') {
    statuses.push('Trusted-only · approved host tools (no Attempt OS isolation)');
  }
  if (response.headers.get('X-ADF-Deployment') === 'unisolated') {
    statuses.push('Unisolated · host consent');
  }
  if (policySynced === 'false') {
    statuses.push('External Driver · policy redaction not synchronized');
  }
  element('policyStatus').textContent = statuses.join(' · ');
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error?.message ?? 'HTTP ' + response.status);
  return payload;
}
async function rpc(method, params = {}) {
  const payload = await api('/api/rpc', {
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method,
    params,
  });
  if (payload.error) throw new Error(payload.error.message + ' · ' + payload.error.data?.code);
  return payload.result;
}
function append(parent, tag, text = '', className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}
function button(parent, title, callback, className) {
  const node = append(parent, 'button', title, className);
  node.type = 'button';
  node.addEventListener('click', () => guarded(callback));
  return node;
}
async function guarded(callback) {
  try {
    await callback();
  } catch (error) {
    element('status').textContent = error.message;
  }
}
function format(value) {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([key, child]) => key + ': ' + format(child))
      .join('\n');
  return String(value);
}
function table(parent, headings, rows, className) {
  const node = append(parent, 'table', '', className);
  const head = append(append(node, 'thead'), 'tr');
  for (const heading of headings) append(head, 'th', heading);
  const body = append(node, 'tbody');
  for (const row of rows) {
    const entry = append(body, 'tr');
    for (const cell of row) append(entry, 'td', format(cell));
  }
  return body;
}
function facts(parent, data) {
  return table(parent, ['Field', 'Value'], Object.entries(data));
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
async function diagnostics(digest) {
  const revision = selectionRevision;
  const result = await api('/api/blobs/' + digest + '/preview');
  if (revision !== selectionRevision) return;
  const parent = element('diagnostic');
  parent.hidden = false;
  parent.replaceChildren();
  append(parent, 'h3', 'Diagnostic preview');
  append(parent, 'p', result.truncated ? 'Limited redacted preview' : 'Redacted preview', 'quiet');
  append(parent, 'pre', result.text);
  button(parent, 'Download original', () => download(digest), 'secondary');
  button(
    parent,
    'Close',
    () => {
      parent.hidden = true;
    },
    'secondary',
  );
}
function sameCandidate(left, right) {
  return (
    left?.recordedSourceRunId === right.recordedSourceRunId &&
    left?.recordedEventSeq === right.recordedEventSeq
  );
}

function addCandidate(body, loop, candidate) {
  const current = sameCandidate(loop.incumbent, candidate);
  const changes = incumbentChanges.get(loop.loopActivationId) ?? [];
  const replaced = changes.some((change) => sameCandidate(change, candidate));
  const report = candidate.reportRef.evalReport;
  const row = append(body, 'tr', '', current ? 'incumbent' : '');
  const cells = [
    candidate.iteration,
    candidate.hardGatePassed ? 'Passed' : 'Failed',
    candidate.objectiveScore,
    report?.metrics,
    current ? 'Current incumbent' : replaced ? 'Became incumbent' : undefined,
  ];
  for (const cell of cells) append(row, 'td', format(cell));
  const artifacts = append(row, 'td');
  button(artifacts, 'Candidate', () => download(candidate.candidateRef.digest), 'secondary');
  button(artifacts, 'Report', () => download(candidate.reportRef.digest), 'secondary');
  if (report?.diagnosticsRef) {
    button(artifacts, 'Diagnostics', () => diagnostics(report.diagnosticsRef.digest), 'secondary');
  }
}

function renderLoop(parent, loop) {
  const panel = append(parent, 'div', '', 'card');
  append(panel, 'h3', loop.nodeId + ' · ' + loop.status);
  append(panel, 'p', 'Rounds ' + loop.startedIterations + '/' + loop.maxIterations);
  if (loop.iterations.length) {
    table(
      panel,
      ['Iteration', 'Status', 'Outcome'],
      loop.iterations.map((iteration) => [
        iteration.iteration,
        iteration.status,
        iteration.endReason === 'aborted_by_control'
          ? 'Interrupted by operator'
          : (iteration.endReason ?? iteration.bodyOutcome),
      ]),
    );
  }
  if (!loop.candidates.length) {
    append(panel, 'p', 'No evaluated candidates yet.', 'quiet');
    return;
  }
  const rows = table(
    panel,
    ['Iteration', 'Hard gate', 'Score', 'Metrics', 'Incumbent', 'Artifacts'],
    [],
  );
  for (const candidate of loop.candidates) addCandidate(rows, loop, candidate);
}

function renderTrajectory() {
  const parent = element('trajectory');
  const openSections = new Set(
    Array.from(parent.children ?? [])
      .filter((node) => node.open && node.dataset?.section)
      .map((node) => node.dataset.section),
  );
  parent.replaceChildren();
  parent.className = '';
  append(parent, 'h3', runLabel(state.run));
  for (const reason of state.waitingReasons) {
    append(parent, 'p', reason.nodeId + ' · ' + reason.message, 'quiet');
  }
  for (const loop of state.trajectory.loops) renderLoop(parent, loop);
  const frames = append(parent, 'details');
  if (frames.dataset) frames.dataset.section = 'frames';
  frames.open = openSections.has('frames');
  append(frames, 'summary', 'Frame stack');
  table(
    frames,
    ['Frame', 'Status', 'Round'],
    Object.values(state.frames).map((frame) => [
      frame.frameInstanceId,
      frame.status,
      frame.iteration,
    ]),
  );
  const attempts = append(parent, 'details');
  if (attempts.dataset) attempts.dataset.section = 'attempts';
  attempts.open = openSections.has('attempts');
  append(attempts, 'summary', 'Attempts · ' + state.trajectory.attempts.length);
  for (const attempt of state.trajectory.attempts) {
    const card = append(attempts, 'div', '', 'card');
    append(card, 'strong', attempt.nodeId + ' · ' + attempt.status);
    button(
      card,
      'Recorded envelope',
      () => {
        element('mode').value = 'recorded';
        element('target').value = attempt.attemptId;
        return preview();
      },
      'secondary',
    );
    for (const diagnostic of [attempt.diagnosticsRef, attempt.errorRef]) {
      if (diagnostic?.digest) button(card, 'Diagnostics', () => diagnostics(diagnostic.digest));
    }
    const activation = Object.values(state.factsSummary.activations).find(
      (item) => item.currentAttemptId === attempt.attemptId,
    );
    if (
      state.run.status === 'running' &&
      activation &&
      ['failed', 'compile_failed'].includes(attempt.status)
    ) {
      button(card, 'Retry infrastructure failure', () =>
        mutate('retry_step', {
          targetActivationId: activation.activationId,
          failedAttemptId: attempt.attemptId,
        }),
      );
    }
  }
  for (const execution of state.executionsSummary) {
    if (execution.phase !== 'needs_recovery') continue;
    const card = append(parent, 'div', '', 'card');
    append(card, 'h3', 'Recovery required · ' + execution.attemptId, 'bad');
    facts(card, {
      Attempt: execution.attemptId,
      Kind: execution.executionKind ?? '—',
      Phase: execution.phase,
      'External effect': execution.externalEffectState ?? '—',
      'Recovery note': execution.recoveryNote ?? '—',
    });
    button(card, 'Recheck recovery: ' + execution.attemptId, () =>
      mutate('recheck_recovery', { attemptId: execution.attemptId }),
    );
  }
}
async function mutate(method, params, runId = currentRun) {
  await rpc(method, { runId, actorId: 'web', idempotencyKey: crypto.randomUUID(), ...params });
  element('action').textContent = method + ' submitted for ' + runId;
  await events();
}
function renderControls() {
  const parent = element('controls');
  parent.replaceChildren();
  const runId = currentRun;
  element('cancel').disabled = state.run.status !== 'running';
  if (element('cancel').disabled) {
    append(parent, 'p', 'No pending controls.', 'quiet');
    return;
  }
  for (const gate of state.openGates) {
    const panel = append(parent, 'div', '', 'card');
    append(panel, 'h3', 'Human review · ' + gate.gateInstanceId);
    facts(panel, { Binding: gate.bindingDigest });
    for (const binding of gate.bindings) {
      const card = append(panel, 'div', '', 'card');
      facts(card, {
        Port: binding.consumerPort,
        Artifact: binding.ref.id,
        Kind: binding.ref.kind,
        Digest: binding.ref.digest,
      });
      button(card, 'Preview', () => diagnostics(binding.ref.digest), 'secondary');
      button(card, 'Download', () => download(binding.ref.digest), 'secondary');
    }
    const feedback = append(append(panel, 'label', 'Optional reason'), 'textarea');
    for (const outcome of ['pass', 'reject']) {
      button(
        panel,
        'Gate ' + (outcome === 'pass' ? 'Pass' : 'Reject'),
        () =>
          mutate(
            'decide_gate',
            {
              decisionId: crypto.randomUUID(),
              gateInstanceId: gate.gateInstanceId,
              bindingDigest: gate.bindingDigest,
              outcome,
              ...(feedback.value ? { reason: feedback.value } : {}),
            },
            runId,
          ),
        outcome === 'reject' ? 'danger' : '',
      );
    }
  }
  for (const frame of Object.values(state.frames)) {
    if (frame.status === 'active' && frame.iteration !== undefined) {
      button(
        parent,
        'Abort iteration ' + frame.iteration,
        () => mutate('abort_iteration', { expectedIterationFrameId: frame.frameInstanceId }, runId),
        'danger',
      );
    }
  }
  for (const activation of Object.values(state.factsSummary.activations)) {
    if (activation.status === 'awaiting_submit')
      button(parent, 'Review and submit ' + activation.nodeId, () => {
        element('mode').value = 'activation';
        element('target').value = activation.activationId;
        return preview();
      });
  }
  if (!parent.childElementCount) append(parent, 'p', 'No pending controls.', 'quiet');
}
function cacheRunSummary(next) {
  const runId = next.run.runId;
  const cached = runSummaries.get(runId);
  if (cached && cached.headEventSeq > next.headEventSeq) return;
  runSummaries.set(runId, {
    headEventSeq: next.headEventSeq,
    waiting: [...new Set(next.waitingReasons.map((reason) => reason.code))],
    experimentSpecDigest: next.experimentSpecDigest,
    proposalId: next.trajectory.forkOrigin?.proposalId,

    rounds: next.trajectory.loops.map(
      (loop) => loop.nodeId + ': ' + loop.startedIterations + '/' + loop.maxIterations,
    ),
    incumbent: next.trajectory.loops.map(
      (loop) =>
        loop.nodeId +
        ': ' +
        (loop.incumbent
          ? 'round ' + loop.incumbent.iteration + ' / ' + loop.incumbent.objectiveScore
          : 'none'),
    ),
  });
  runs = runs.map((run) =>
    run.runId === runId && run.headEventSeq <= next.headEventSeq ? next.run : run,
  );
}
async function inspect(runId = currentRun) {
  if (!runId) return;
  const revision = selectionRevision;
  const next = await rpc('inspect', { runId });
  cacheRunSummary(next);
  if (revision !== selectionRevision) return;
  const controlsChanged = !state || next.headEventSeq !== state.headEventSeq;
  state = next;
  element('detail').hidden = false;
  lastInspectAt = Date.now();
  renderRuns();
  inspectedHead = next.headEventSeq;
  renderTrajectory();
  if (controlsChanged) {
    renderControls();
    renderCheckpoints();
  }
  renderExperiment();
}

function renderCheckpoints() {
  const parent = element('checkpoints');
  parent.replaceChildren();
  const origin = state.trajectory.forkOrigin;
  if (origin) {
    facts(parent, {
      'Source run': origin.sourceRunId,
      'Source checkpoint': origin.sourceCheckpointId,
      'Source event': origin.sourceEventSeq,
      Ancestors: origin.ancestorRunIds,
      Proposal: origin.proposalId,
    });
  }
  const checkpoints = Object.values(state.checkpoints);
  if (!checkpoints.length) {
    append(parent, 'p', 'No recorded checkpoints.', 'quiet');
    return;
  }
  table(
    parent,
    ['Checkpoint', 'Node', 'Event', 'Frame', 'Resumable'],
    checkpoints.map((checkpoint) => [
      checkpoint.checkpointId,
      checkpoint.completedNodeId,
      checkpoint.sourceEventSeq,
      checkpoint.frameChain
        .map((frame) =>
          frame.iteration === undefined ? 'Workflow' : 'Iteration ' + frame.iteration,
        )
        .join(' / '),
      checkpoint.resumable ? 'Yes' : 'No',
    ]),
  );
}

function runLabel(run) {
  const parts = [run.runId, run.status, run.runMode, 'seq ' + run.headEventSeq];
  const summary = runSummaries.get(run.runId);
  if (summary?.headEventSeq === run.headEventSeq) {
    if (summary.waiting.length) parts.push('Waiting ' + summary.waiting.join(', '));
    if (summary.rounds.length) parts.push('Rounds ' + summary.rounds.join(', '));
    if (summary.incumbent.length) parts.push('Incumbent ' + summary.incumbent.join(', '));
  }
  return parts.join(' · ');
}
function renderRuns() {
  const select = element('runs');
  select.replaceChildren();
  const matches = runs.filter(
    (run) =>
      run.runId.toLowerCase().includes(value('search').toLowerCase()) &&
      (!value('statusFilter') || run.status === value('statusFilter')),
  );
  for (const run of matches) {
    const option = append(select, 'option', runLabel(run));
    option.value = run.runId;
    option.selected = currentRun === run.runId;
  }
  if (!matches.some((run) => run.runId === currentRun)) select.selectedIndex = -1;
  element('runCount').textContent = matches.length + ' of ' + runs.length + ' runs';
}
async function refresh() {
  if (refreshingRuns) return;
  refreshingRuns = true;
  try {
    runs = (await rpc('inspect')).runs;
    if (!currentRun && runs.length) selectRun(runs[0].runId);
    renderRuns();
    await events();
    for (const run of runs) {
      const cached = runSummaries.get(run.runId);
      if (run.runId !== currentRun && cached?.headEventSeq !== run.headEventSeq) {
        cacheRunSummary(await rpc('inspect', { runId: run.runId }));
      }
    }
    renderRuns();
    if (state) renderExperiment();
  } finally {
    refreshingRuns = false;
  }
}
function selectRun(runId) {
  currentRun = runId;
  cursor = 0;
  inspectedHead = -1;
  lastInspectAt = 0;
  state = undefined;
  incumbentChanges.clear();
  incumbentStates.clear();
  reference = undefined;
  lastEnvelope = undefined;
  selectionRevision++;
  for (const id of [
    'events',
    'envelope',
    'diff',
    'checkpoints',
    'controls',
    'comparison',
    'action',
  ]) {
    element(id).replaceChildren();
  }
  element('detail').hidden = true;
  element('cancel').disabled = true;
  element('reference').disabled = true;
  element('diagnostic').hidden = true;
  element('experiment').hidden = true;
  element('target').value = '';
}

function recordIncumbentChange(event) {
  if (event.kind === 'RunInitialized' || (event.kind === 'RunInitializedLangGraphV1' || (event.kind === 'RunInitializedLangGraphBridgeV1' || (event.kind === 'RunInitializedLangGraphCallV1' || (event.kind === 'RunInitializedLangGraphLoopV1' || (event.kind === 'RunInitializedLangGraphForkV1' || event.kind === 'RunInitializedLangGraphAttributedLoopV1' || event.kind === 'RunInitializedLangGraphScoredForkV1')))))) {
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
    changes.push({
      index,
      recordedEventSeq: event.candidate.recordedEventSeq,
      recordedSourceRunId: event.candidate.recordedSourceRunId,
    });
    incumbentChanges.set(event.loopActivationId, changes);
  }
  incumbentStates.set(event.loopActivationId, { index, count: previous.count + 1 });
}
async function events() {
  if (!currentRun || refreshing) return;
  refreshing = true;
  const runId = currentRun;
  const revision = selectionRevision;
  try {
    let result;
    let receivedEvents = false;
    do {
      result = await rpc('events', { runId, afterEventSeq: cursor, limit: 100 });
      if (revision !== selectionRevision) return;
      if (result.hasMore && result.nextCursor <= cursor) {
        throw new Error('Event cursor failed to advance');
      }
      receivedEvents ||= result.events.length > 0;
      for (const event of result.events) {
        recordIncumbentChange(event);
        const row = append(element('events'), 'div', event.eventSeq + ' · ' + event.kind);
        if (event.error) append(row, 'div', event.error, 'bad');
        if (event.blobDigest) {
          button(row, 'Event preview', () => diagnostics(event.blobDigest), 'secondary');
        }
      }
      while (element('events').childElementCount > 500)
        element('events').firstElementChild.remove();
      cursor = result.nextCursor;
    } while (result.hasMore);
    const active =
      state?.run.status === 'running' ||
      state?.executionsSummary.some(
        (execution) => !['succeeded', 'failed', 'stopped'].includes(execution.phase),
      );
    if (
      !state ||
      result.headEventSeq > inspectedHead ||
      (active && Date.now() - lastInspectAt >= 5000)
    ) {
      await inspect(runId);
    } else if (receivedEvents && state) renderTrajectory();
  } finally {
    refreshing = false;
    if (revision !== selectionRevision) void guarded(events);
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
  if (!lastEnvelope) return;
  const changes = [];
  if (!reference) {
    if (lastEnvelope.diff?.entries.length) {
      table(
        parent,
        ['Field', 'Reference', 'Current'],
        lastEnvelope.diff.entries.map((entry) => [entry.field, entry.left, entry.right]),
        'diff-table',
      );
    }
    return;
  }
  fieldDiff(reference, lastEnvelope.envelope, '', changes);
  if (changes.length)
    table(
      parent,
      ['Field', 'Reference', 'Current'],
      changes.map((change) => [change.path, change.before, change.after]),
      'diff-table',
    );
  else append(parent, 'p', 'Envelopes match exactly', 'good');
}
function renderEnvelope(parent, result) {
  if (result.status !== 'compiled') {
    const message =
      result.status === 'pending_bindings'
        ? 'Pending bindings: ' + result.pendingBindings.join(', ')
        : (result.message ?? result.status);
    append(parent, 'p', message, 'pending');
    return;
  }
  facts(parent, {
    Plugin: result.envelope.plugin.id,
    Digest: result.envelopeDigest,
    Instructions: result.envelope.instructions,
    Inputs: result.envelope.inputs.map(
      (binding) => binding.consumerPort + ' · ' + binding.ref.digest,
    ),
    Memories: result.envelope.memories?.map((memory) => memory.digest),
    'Tool permissions': result.envelope.toolPermissions,
    Payload: result.envelope.payload,
  });
  if (result.dryRun) {
    append(parent, 'h3', result.dryRun.summary);
    for (const step of result.dryRun.steps) append(parent, 'p', step);
    for (const note of result.dryRun.lateBoundNotes ?? []) append(parent, 'p', note, 'quiet');
  }
}
function clearPreview() {
  previewRevision++;
  lastEnvelope = undefined;
  element('reference').disabled = true;
  element('envelope').replaceChildren();
  renderDiff();
}
async function preview() {
  clearPreview();
  const mode = value('mode');
  const runId = currentRun;
  const target = value('target').trim();
  if (!target) throw new Error('Enter an attempt or activation ID');
  const request = previewRevision;
  const revision = selectionRevision;
  const isCurrent = () => revision === selectionRevision && request === previewRevision;
  const result = await rpc('preview', {
    mode,
    runId,
    ...(mode === 'recorded' ? { attemptId: target } : { targetActivationId: target }),
  });
  if (!isCurrent()) return;
  const parent = element('envelope');
  renderEnvelope(parent, result);
  lastEnvelope = result.status === 'compiled' ? result : undefined;
  element('reference').disabled = !lastEnvelope;
  renderDiff();
  const waiting = state.waitingReasons.some(
    (reason) => reason.code === 'awaiting_submit' && reason.activationId === target,
  );
  if (mode === 'activation' && state.run.status === 'running' && waiting) {
    const submit = (params) => {
      if (isCurrent()) return mutate('submit', { targetActivationId: target, ...params }, runId);
    };
    if (result.status === 'compiled') {
      button(parent, 'Submit confirmed envelope', () =>
        submit({ expectedEnvelopeDigest: result.envelopeDigest }),
      );
    } else if (result.status === 'not_exec') {
      button(parent, 'Submit activation', () => submit({}));
    }
  }
}
function renderComparison(parent, result) {
  const verdict = result.verdict;
  const title = result.comparable ? (verdict?.decision ?? 'Comparable') : 'Incomparable';
  append(parent, 'p', title, 'verdict ' + (title === 'accept' ? 'good' : 'bad'));
  if (verdict)
    facts(parent, {
      Baseline: verdict.baselineScore,
      Proposed: verdict.proposedScore,
      Delta: verdict.delta,
      Reason: verdict.message,
    });
  else
    facts(parent, {
      Reasons: result.reasons,
      Baseline: result.baselineSelection?.objectiveScore,
      Proposed: result.proposedSelection?.objectiveScore,
    });
}
let experimentChoices = '';

function renderExperiment() {
  const digest = state.experimentSpecDigest;
  element('experiment').hidden = !digest;
  if (!digest) return;
  const related = runs.filter(
    (run) => runSummaries.get(run.runId)?.experimentSpecDigest === digest,
  );
  const key = JSON.stringify([digest, related.map((run) => run.runId)]);
  if (key === experimentChoices) return;
  experimentChoices = key;
  const proposed = related.filter((run) => runSummaries.get(run.runId).proposalId);
  const baseline = related.filter((run) => !runSummaries.get(run.runId).proposalId);
  for (const [id, side] of [
    ['baseline', baseline],
    ['proposed', proposed],
  ]) {
    const select = element(id);
    const selected = select.value;
    select.replaceChildren();
    append(select, 'option', 'Select a run').value = '';
    for (const run of related) append(select, 'option', run.runId).value = run.runId;
    if (related.some((run) => run.runId === selected)) select.value = selected;
    else if (related.length === 2 && side.length === 1) select.value = side[0].runId;
  }
}

let compareRevision = 0;

async function compare() {
  const baselineRunId = value('baseline');
  const proposedRunId = value('proposed');
  if (!baselineRunId || !proposedRunId || baselineRunId === proposedRunId) {
    throw new Error('Select distinct baseline and proposed runs');
  }
  const revision = selectionRevision;
  const request = ++compareRevision;
  const parent = element('comparison');
  parent.replaceChildren();
  const result = await rpc('compare', {
    experimentSpecDigest: state.experimentSpecDigest,
    baselineRunId,
    proposedRunId,
  });
  if (revision !== selectionRevision || request !== compareRevision) return;
  parent.replaceChildren();
  renderComparison(parent, result);
}

function clearComparison() {
  compareRevision++;
  element('comparison').replaceChildren();
}

element('refresh').onclick = () => {
  element('status').textContent = '';
  guarded(refresh);
};
element('search').oninput = renderRuns;
element('statusFilter').onchange = renderRuns;
element('runs').onchange = () => {
  selectRun(value('runs'));
  guarded(events);
};
element('target').oninput = clearPreview;
element('mode').onchange = clearPreview;
element('preview').onclick = () => guarded(preview);
element('reference').onclick = () => {
  reference = lastEnvelope?.envelope;
  renderDiff();
};
element('baseline').onchange = clearComparison;
element('proposed').onchange = clearComparison;
element('compare').onclick = () => guarded(compare);
element('cancel').onclick = () =>
  guarded(async () => {
    if (currentRun && confirm('Cancel run ' + currentRun + '?')) await mutate('cancel', {});
  });

guarded(refresh);
setInterval(() => guarded(refresh), 1500);
