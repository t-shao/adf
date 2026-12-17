const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) {
  sessionStorage.setItem('adfNativeToken', token);
  history.replaceState(null, '', '/');
}
const session = sessionStorage.getItem('adfNativeToken');
const headers = { 'x-adf-session-token': session ?? '' };
const status = document.querySelector('#status');
const score = document.querySelector('#score');
const list = document.querySelector('#outputs');
const outputs = document.querySelector('#artifacts');
const refresh = document.querySelector('#refresh');
const titles = { 'bug-triage': 'Bug triage', 'compiler-opt': 'Compiler optimization' };
const labels = {
  waiting_approval: 'Awaiting approval in the CLI.',
  verified: 'Fix verified.',
  rejected: 'Diagnosis rejected.',
  pending: 'Waiting to continue.',
  target_met: 'Optimization target met.',
  budget_exhausted: 'Iteration budget reached.',
  no_valid_candidate: 'No candidate passed verification.',
};
async function load() {
  refresh.disabled = true;
  try {
    const response = await fetch('/api/native/status', { headers });
    if (!response.ok) throw new Error('Run unavailable');
    const run = await response.json();
    document.querySelector('#workflow').textContent = titles[run.workflow] ?? 'Workflow';
    status.textContent = labels[run.status] ?? 'Run status unavailable.';
    score.hidden = typeof run.score !== 'number';
    score.textContent = score.hidden ? '' : `Best score: ${run.score}`;
    outputs.hidden = run.outputs.length === 0;
    list.replaceChildren();
    for (const item of run.outputs) {
      const entry = document.createElement('li');
      const download = document.createElement('button');
      download.className = 'secondary';
      download.textContent = `Download ${item.label.toLowerCase()}`;
      download.addEventListener('click', async () => {
        download.disabled = true;
        try {
          const file = await fetch(`/api/native/artifact/${encodeURIComponent(item.digest)}`, { headers });
          if (!file.ok) throw new Error('Output unavailable');
          const href = URL.createObjectURL(await file.blob());
          const link = document.createElement('a');
          link.href = href;
          link.download = item.label === 'Evaluation report' ? 'evaluation.json' : 'candidate';
          link.click();
          setTimeout(() => URL.revokeObjectURL(href), 1000);
        } catch {
          status.textContent = 'Could not download this output. Try again or use the CLI.';
        } finally { download.disabled = false; }
      });
      entry.append(download);
      list.append(entry);
    }
  } catch {
    status.textContent = session ? 'Run unavailable. Refresh to try again.' : 'Open the local viewer link from the CLI.';
    outputs.hidden = true;
    score.hidden = true;
  } finally { refresh.disabled = false; }
}
refresh.addEventListener('click', load);
void load();
