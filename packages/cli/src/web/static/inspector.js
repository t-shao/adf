const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) {
  sessionStorage.setItem('adfInspectorToken', token);
  history.replaceState(null, '', '/');
}
const session = sessionStorage.getItem('adfInspectorToken');
const headers = { 'x-adf-session-token': session ?? '' };
const status = document.querySelector('#status');
const score = document.querySelector('#score');
const list = document.querySelector('#outputs');
const outputs = document.querySelector('#artifacts');
const refresh = document.querySelector('#refresh');
const cancelRun = document.querySelector('#cancel-run');
const titles = { 'bug-triage': 'Bug triage', 'compiler-opt': 'Compiler optimization' };
const labels = {
  waiting_approval: 'Awaiting approval in the CLI.',
  verified: 'Fix verified.',
  rejected: 'Diagnosis rejected.',
  pending: 'Waiting to continue.',
  target_met: 'Optimization target met.',
  budget_exhausted: 'Iteration budget reached.',
  no_valid_candidate: 'No candidate passed verification.',
  cancel_requested: 'Stopping this run…',
  cancel_needs_recovery: 'Stop not confirmed. Recheck before using any results.',
  cancelled: 'Run cancelled.',

};
const stageLabels = {
  reproduce: 'Reproduce the problem',
  diagnose: 'Diagnose the problem',
  review: 'Review diagnosis',
  fix: 'Prepare a fix',
  verify: 'Verify the fix',
  prepare: 'Prepare the baseline',
  generate: 'Generate a candidate',
  evaluate: 'Evaluate the candidate',
  select: 'Select the best candidate',
  consume: 'Publish the result',
};
async function load() {
  refresh.disabled = true;
  try {
    const response = await fetch('/api/workflow/status', { headers });
    if (!response.ok) throw new Error('Run unavailable');
    const run = await response.json();
    document.querySelector('#workflow').textContent = titles[run.workflow] ?? 'Workflow';
    status.textContent = labels[run.status] ?? 'Run status unavailable.';
    if (run.status === 'pending' && stageLabels[run.nextStage])
      status.textContent = `Current step: ${stageLabels[run.nextStage]}.`;
    score.hidden = typeof run.score !== 'number';
    score.textContent = score.hidden ? '' : `Best score: ${run.score}`;
    outputs.hidden = run.outputs.length === 0;
    list.replaceChildren();
    for (const item of run.outputs) {
      const entry = document.createElement('li');
      entry.append(downloadButton(item.digest, `Download ${item.label.toLowerCase()}`,
        item.label === 'Evaluation report' ? 'evaluation.json' : 'candidate'));
      list.append(entry);
    }
    cancelRun.hidden = !run.canCancel;
    cancelRun.textContent = run.status.startsWith('cancel_') ? 'Recheck stop' : 'Cancel run';
    renderExecutions(run.executions);
    renderReview(run.review);
  } catch {
    status.textContent = session ? 'Run unavailable. Refresh to try again.' : 'Open the local viewer link from the CLI.';
    outputs.hidden = true;
    score.hidden = true;
    cancelRun.hidden = true;
    renderExecutions();
    renderReview();
  } finally { refresh.disabled = false; }
}
const executionLabels = {
  completed: 'Task result recorded',
  failed: 'Task failed',
  stopped: 'Task stopped',
  needs_recovery: 'Needs recovery',
  not_confirmed: 'Task result not yet confirmed',
};
function renderExecutions(history) {
  const section = document.querySelector('#executions');
  const details = document.querySelector('#execution-list');
  details.replaceChildren();
  section.hidden = !history?.entries.length;
  if (section.hidden) return;
  document.querySelector('#execution-note').textContent = history.truncated
    ? 'Last 20 task executions, newest first.'
    : 'Task results, newest first. Run outcome is shown above.';
  for (const phase of history.entries) {
    const entry = document.createElement('li');
    entry.textContent = executionLabels[phase] ?? 'Task result unavailable';
    details.append(entry);
  }
}
function downloadButton(digest, label, filename) {
  const download = document.createElement('button');
  download.className = 'secondary';
  download.textContent = label;
  download.addEventListener('click', async () => {
    download.disabled = true;
    try {
      const file = await fetch(`/api/workflow/artifact/${encodeURIComponent(digest)}`, { headers });
      if (!file.ok) throw new Error('Output unavailable');
      const href = URL.createObjectURL(await file.blob());
      const link = document.createElement('a');
      link.href = href;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch {
      status.textContent = 'Could not download this output. Try again or use the CLI.';
    } finally {
      download.disabled = false;
    }
  });
  return download;
}
const review = document.querySelector('#review');
const actions = document.querySelector('#review-actions');
const result = document.querySelector('#decision-result');
function renderReview(pending) {
  review.hidden = !pending;
  actions.replaceChildren();
  if (!pending) return;
  const heading = document.querySelector('#review-heading');
  const summary = document.querySelector('#review-summary');
  const preview = document.querySelector('#review-preview');
  preview.replaceChildren();
  const agent = pending.agent;
  const runner = agent && `${agent.runner.id}@${agent.runner.version}`;
  if (agent) {
    const { step, model, permissions, inputs, prompt, memories } = agent;
    heading.textContent = `Review ${runner} task`;
    status.textContent = `${runner} is waiting for your approval.`;
    summary.textContent = `${stageLabels[step] ?? step} · ${model} · ${permissions}`;
    const inputList = document.createElement('p');
    inputList.textContent = inputs.length ? `Inputs: ${inputs.join(', ')}` : 'No task inputs.';
    preview.append(inputList);
    for (const [label, content] of [['Prompt', prompt], ...memories.map((memory, index) => [`Memory ${index + 1}`, memory])]) {
      const title = document.createElement('h3');
      title.textContent = label;
      const body = document.createElement('pre');
      body.textContent = content;
      preview.append(title, body);
    }
  } else {
    heading.textContent = 'Review diagnosis';
    summary.textContent = 'Read the diagnosis before deciding whether to continue to the fix.';
    status.textContent = 'Diagnosis ready for review.';
    actions.append(downloadButton(pending.diagnosis, 'Download diagnosis', 'diagnosis.txt'));
  }
  const buttons = agent ? [['approve', `Approve and run ${runner}`], ['reject', 'Do not run']]
    : [['approve', 'Approve and continue'], ['reject', 'Reject diagnosis']];
  for (const [decision, label] of buttons) {
    const button = document.createElement('button');
    button.textContent = label;
    if (decision === 'reject') button.className = 'secondary';
    button.addEventListener('click', async () => {
      for (const control of actions.children) control.disabled = true;
      refresh.disabled = true;
      result.textContent = 'Recording decision…';
      let confirmed = false;
      try {
        const reply = await fetch('/api/workflow/decide', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ approval: pending.approval, decision }),
        });
        confirmed = reply.ok;
      } catch {
        // A lost reply does not imply the decision failed.
      }
      await load();
      if (!confirmed) {
        status.textContent += ' Decision not confirmed. Check the current status before retrying.';
      }
      result.textContent = '';
    });
    actions.append(button);
  }
}
cancelRun.addEventListener('click', async () => {
  if (cancelRun.textContent === 'Cancel run' && !window.confirm('Stop this run? This cannot undo work already done.'))
    return;
  cancelRun.disabled = true;
  let confirmed = false;
  try {
    confirmed = (await fetch('/api/workflow/cancel', { method: 'POST', headers })).ok;
  } catch {
    // A dropped reply is not proof that cancellation failed.
  } finally {
    await load();
    if (!confirmed) status.textContent += ' Cancellation not confirmed.';
    cancelRun.disabled = false;
  }
});
refresh.addEventListener('click', load);
void load();
