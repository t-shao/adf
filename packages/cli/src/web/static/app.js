const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (token) sessionStorage.setItem('adfToken', token);
history.replaceState(null, '', location.pathname);

const element = id => document.getElementById(id);
const value = id => element(id).value;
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
let metadata;
let collectLaunch = null;
let launchRevision = 0;
let editableCheckpoint;
let editReaders = [];
let experiment;
let compareEpoch = 0;
let compareRequestSeq = 0;
const pollingEpochs = new Set();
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
  if (policySynced === 'false') {
    statuses.push('External Driver · policy redaction not synchronized');
  }
  element('policyStatus').textContent = statuses.join(' · ');
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error?.message ?? 'HTTP ' + response.status);
  return payload;
}
async function rpc(method, params = {}) {
  const payload = await api('/api/rpc', { jsonrpc: '2.0', id: crypto.randomUUID(), method, params });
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
  if (typeof value === 'object') return Object.entries(value).map(([key, child]) => key + ': ' + format(child)).join('\n');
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
  return node;
}
function facts(parent, data) {
  return table(parent, ['Field', 'Value'], Object.entries(data));
}
function field(parent, title, initial, type = 'text', options = []) {
  const label = append(parent, 'label', title);
  const control = append(label, options.length ? 'select' : type === 'textarea' ? 'textarea' : 'input');
  if (options.length) {
    for (const option of options) {
      const item = append(control, 'option', option);
      item.value = option;
    }
  } else if (type === 'numeric') {
    control.type = 'text';
    control.inputMode = 'numeric';
  } else if (type !== 'textarea') {
    control.type = type;
    if (type === 'number') control.step = 'any';
  }
  control.value = initial ?? '';
  return control;
}
function group(parent, title) {
  const container = append(parent, 'fieldset');
  append(container, 'legend', title);
  return container;
}
function preservedText(control, initialRaw = '') {
  // HTML controls normalize CRLF or strip newlines; keep imported bytes only until edited.
  let edited = false;
  control.addEventListener('input', () => {
    edited = true;
  });
  control.addEventListener('change', () => {
    edited = true;
  });
  const displayed = control.value;
  return () => (!edited && control.value === displayed ? initialRaw : control.value);
}
function listField(parent, title, initial = []) {
  const container = group(parent, title);
  const items = append(container, 'div');
  const controls = [];
  function add(text = '') {
    const row = append(items, 'div', '', 'row');
    const control = field(row, 'Item', text, 'textarea');
    const entry = { row, read: preservedText(control, text) };
    controls.push(entry);
    button(row, 'Remove', () => {
      controls.splice(controls.indexOf(entry), 1);
      row.remove();
    }, 'secondary');
  }
  for (const text of initial) add(text);
  button(container, 'Add item', () => add(), 'secondary');
  return () => controls.map(entry => entry.read());
}
function assetField(parent, title, initial) {
  const container = group(parent, title);
  const initialKind = Object.hasOwn(initial, 'path') ? 'path' : 'text';
  const initialRaw = initial.text ?? initial.path ?? '';
  const kind = field(container, 'Source', initialKind, 'text', ['text', 'path']);
  const contents = field(container, 'Content / absolute allowlisted path', initialRaw, 'textarea');
  const readContents = preservedText(contents, initialRaw);
  append(container, 'p', 'Path imports require host allowReadRoots. Inline text is stored in CAS.', 'quiet');
  return () => ({ [kind.value]: kind.value === initialKind ? readContents() : contents.value });
}
function readOptionalTimeout(control, draft = false) {
  // A runner switch snapshots form text without validating unfinished edits.
  if (draft) return { timeoutMs: control.value };
  const value = optionalLaunchNumber(control, 'timeoutMs', undefined);
  return value === undefined ? {} : { timeoutMs: value };
}
function commandFields(parent, initial) {
  const executable = field(parent, 'Executable', initial.executable);
  const readExecutable = preservedText(executable, initial.executable ?? '');
  const args = listField(parent, 'Arguments (one item per argument)', initial.args);
  const timeout = field(parent, 'Timeout milliseconds (optional)', initial.timeoutMs, 'numeric');
  return (draft = false) => ({ executable: readExecutable(), args: args(), ...readOptionalTimeout(timeout, draft) });
}
function agentFields(parent, initial, runner) {
  const initialPrompt = initial.prompt ?? '';
  const prompt = field(parent, 'Prompt / instructions', initialPrompt, 'textarea');
  const readPrompt = preservedText(prompt, initialPrompt);
  const memories = listField(parent, 'Memories', initial.memories);
  const model = field(parent, 'Model (optional)', initial.model);
  const readModel = preservedText(model, initial.model ?? '');
  const executable = field(parent, 'Trusted executable (optional)', initial.executable);
  const readExecutable = preservedText(executable, initial.executable ?? '');
  const choices = runner === 'agy' ? ['workspace-write'] : ['workspace-write', 'read-only'];
  const permissions = field(parent, 'Requested sandbox', choices.includes(initial.permissions) ? initial.permissions : choices[0], 'text', choices);
  const timeout = field(parent, 'Timeout milliseconds (optional)', initial.timeoutMs, 'numeric');
  return (draft = false) => {
    const modelValue = readModel();
    const executableValue = readExecutable();
    return {
      prompt: readPrompt(),
      memories: memories(),
      permissions: permissions.value,
      ...(modelValue ? { model: modelValue } : {}),
      ...(executableValue ? { executable: executableValue } : {}),
      ...readOptionalTimeout(timeout, draft),
    };
  };
}
function generatorFields(parent, title, initial, fallbackCommand) {
  const container = group(parent, title);
  const runner = field(container, 'Runner', initial.runner, 'text', ['codex', 'agy', 'shell-exec']);
  const body = append(container, 'div');
  let currentRunner;
  let agentState = initial;
  let commandState = initial.command ?? fallbackCommand;
  let read;
  function render() {
    if (currentRunner === 'shell-exec') {
      commandState = read(true);
    } else if (currentRunner !== undefined) {
      const snapshot = read(true);
      // AGY's only supported permission must not overwrite the Codex preference.
      agentState = {
        ...snapshot,
        permissions: currentRunner === 'agy' ? agentState.permissions : snapshot.permissions,
      };
    }
    currentRunner = runner.value;
    body.replaceChildren();
    read = currentRunner === 'shell-exec'
      ? commandFields(body, commandState)
      : agentFields(body, agentState, currentRunner);
  }
  runner.onchange = render;
  render();
  return () => ({
    runner: currentRunner,
    ...(currentRunner === 'shell-exec' ? { command: read() } : read()),
  });
}
function launchObject(value, path, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ': expected an object');
  if (keys) {
    for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(path + '.' + key + ': unknown field');
  }
}
function launchText(value, path) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(path + ': expected a nonempty string');
}
function launchList(value, path) {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && !item.includes('\0'))) throw new Error(path + ': expected a list of strings');
}
function launchPositiveInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(path + ': expected a positive integer');
}
function launchFiniteNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ': expected a finite number');
}
function validateLaunchAsset(asset, path) {
  launchObject(asset, path, ['text', 'path']);
  const keys = Object.keys(asset);
  if (keys.length !== 1 || typeof asset[keys[0]] !== 'string') {
    throw new Error(path + ': specify exactly one of text or path');
  }
  if (keys[0] === 'path') launchText(asset.path, path + '.path');
}
function launchExecutable(value, path, names) {
  launchText(value, path);
  if (!value.startsWith('/') && !names.includes(value)) {
    throw new Error(path + ': expected an absolute path or one of ' + names.join(', '));
  }
}
function launchShellExecutable(value, path) {
  launchExecutable(value, path, ['clang++', 'clang', 'cc', 'c++', 'python3', 'node', 'git']);
}
function validateLaunchCommand(command, path) {
  launchObject(command, path, ['executable', 'args', 'timeoutMs']);
  launchShellExecutable(command.executable, path + '.executable');
  launchList(command.args, path + '.args');
  if (command.timeoutMs !== undefined) launchPositiveInteger(command.timeoutMs, path + '.timeoutMs');
}
function validateLaunchGenerator(generator, path) {
  launchObject(generator, path);
  if (!['codex', 'agy', 'shell-exec'].includes(generator.runner)) throw new Error(path + '.runner: unknown runner');
  if (generator.runner === 'shell-exec') {
    launchObject(generator, path, ['runner', 'command']);
    validateLaunchCommand(generator.command, path + '.command');
    return;
  }
  launchObject(generator, path, ['runner', 'prompt', 'memories', 'permissions', 'executable', 'model', 'timeoutMs']);
  launchText(generator.prompt, path + '.prompt');
  if (generator.memories !== undefined) launchList(generator.memories, path + '.memories');
  if (generator.permissions !== undefined) {
    const permissions = generator.runner === 'agy' ? ['workspace-write'] : ['workspace-write', 'read-only'];
    if (!permissions.includes(generator.permissions)) throw new Error(path + '.permissions: expected one of ' + permissions.join(', '));
  }
  if (generator.executable !== undefined) launchExecutable(generator.executable, path + '.executable', [generator.runner]);
  if (generator.model !== undefined) {
    launchText(generator.model, path + '.model');
    if (generator.model.startsWith('-')) throw new Error(path + '.model: must not start with a dash');
  }
  if (generator.timeoutMs !== undefined) {
    if (generator.runner === 'agy') {
      if (!Number.isSafeInteger(generator.timeoutMs) || generator.timeoutMs < 1000 || generator.timeoutMs > 900000) {
        throw new Error(path + '.timeoutMs: expected an integer between 1000 and 900000');
      }
    } else {
      launchPositiveInteger(generator.timeoutMs, path + '.timeoutMs');
    }
  }
}
function validateCompilerLaunch(config) {
  validateLaunchGenerator(config.generator, 'generator');
  const spec = config.evalSpec;
  launchObject(spec, 'evalSpec', ['metric', 'direction', 'aggregation', 'verifierExecutable', 'toolchainVersion', 'compilerArgs', 'verifier', 'testSet', 'referenceOutput']);
  for (const key of ['metric', 'aggregation', 'toolchainVersion']) launchText(spec[key], 'evalSpec.' + key);
  launchText(spec.verifierExecutable, 'evalSpec.verifierExecutable');
  if (!['maximize', 'minimize'].includes(spec.direction)) throw new Error('evalSpec.direction: expected maximize or minimize');
  launchList(spec.compilerArgs, 'evalSpec.compilerArgs');
  for (const key of ['verifier', 'testSet', 'referenceOutput']) validateLaunchAsset(spec[key], 'evalSpec.' + key);
  if (config.routerThreshold !== undefined) launchFiniteNumber(config.routerThreshold, 'routerThreshold');
}
function validateLaunchConfig(config) {
  launchObject(config, 'config');
  if (!['compiler-opt', 'bug-triage'].includes(config.template)) throw new Error('Unknown template');
  const compiler = config.template === 'compiler-opt';
  launchObject(config, 'config', ['template', 'runMode', 'parameters', 'input', 'budget',
    ...(compiler ? ['generator', 'evalSpec', 'routerThreshold'] : ['reproduce', 'diagnose', 'fix', 'verify'])]);
  if (config.runMode !== undefined && config.runMode !== 'debug') throw new Error('runMode: expected debug');
  // Keep the missing-budget error consistent with the compiler's nested field.
  if (config.budget === undefined) throw new Error('budget: expected an object');
  launchObject(config.budget, 'budget', ['maxIterations']);
  launchPositiveInteger(config.budget.maxIterations, 'budget.maxIterations');
  validateLaunchAsset(config.input, 'input');
  if (config.parameters !== undefined) launchObject(config.parameters, 'parameters');
  if (compiler) {
    validateCompilerLaunch(config);
  } else {
    validateLaunchCommand(config.reproduce, 'reproduce');
    validateLaunchGenerator(config.diagnose, 'diagnose');
    validateLaunchGenerator(config.fix, 'fix');
    validateLaunchCommand(config.verify, 'verify');
  }
}
function optionalLaunchNumber(control, path) {
  const raw = String(control.value ?? '');
  if (control.validity?.badInput || (raw.trim() === '' && raw !== '')) {
    throw new Error(path + ': expected a finite number');
  }
  if (raw === '') return undefined;
  const number = Number(raw);
  launchFiniteNumber(number, path);
  return number;
}
function disableLaunch(message) {
  collectLaunch = null;
  element('start').disabled = true;
  element('exportTemplate').disabled = true;
  if (message) element('launchResult').textContent = message;
}
function renderLaunch(config) {
  validateLaunchConfig(config);
  const parent = document.createDocumentFragment();
  let reader;
  const input = assetField(parent, 'Entry artifact', config.input);
  const rounds = field(parent, 'Maximum iterations', config.budget.maxIterations, 'number');
  const read = () => ({ template: config.template, runMode: 'debug', input: input(), budget: { maxIterations: Number(rounds.value) }, parameters: config.parameters ?? {} });
  if (config.template === 'compiler-opt') {
    const generator = generatorFields(parent, 'Generator', config.generator, { executable: '/bin/cp', args: ['{{input.baseline}}', '{{output.candidate}}'] });
    const evaluation = group(parent, 'Evaluation (frozen at launch)');
    const spec = config.evalSpec;
    const metric = field(evaluation, 'Objective metric', spec.metric);
    const readMetric = preservedText(metric, spec.metric ?? '');
    const direction = field(evaluation, 'Direction', spec.direction, 'text', ['maximize', 'minimize']);
    const aggregation = field(evaluation, 'Aggregation', spec.aggregation);
    const readAggregation = preservedText(aggregation, spec.aggregation ?? '');
    const executable = field(evaluation, 'Verifier executable', spec.verifierExecutable);
    const readExecutable = preservedText(executable, spec.verifierExecutable ?? '');
    const toolchain = field(evaluation, 'Toolchain version', spec.toolchainVersion);
    const readToolchain = preservedText(toolchain, spec.toolchainVersion ?? '');
    const args = listField(evaluation, 'Compiler arguments', spec.compilerArgs);
    const verifier = assetField(evaluation, 'Verifier', spec.verifier);
    const tests = assetField(evaluation, 'Test set', spec.testSet);
    const referenceOutput = assetField(evaluation, 'Reference output', spec.referenceOutput);
    const threshold = field(parent, 'Future router threshold (optional)', config.routerThreshold, 'numeric');
    reader = () => {
      const routerThreshold = optionalLaunchNumber(threshold, 'routerThreshold');
      return {
        ...read(), generator: generator(),
        evalSpec: { metric: readMetric(), direction: direction.value, aggregation: readAggregation(), verifierExecutable: readExecutable(), toolchainVersion: readToolchain(), compilerArgs: args(), verifier: verifier(), testSet: tests(), referenceOutput: referenceOutput() },
        ...(routerThreshold === undefined ? {} : { routerThreshold }),
      };
    };
  } else {
    const reproduce = commandFields(group(parent, 'Reproduce'), config.reproduce);
    const diagnose = generatorFields(parent, 'Diagnose', config.diagnose, { executable: '/bin/cp', args: ['{{input.reproduction}}', '{{output.diagnosis}}'] });
    const fix = generatorFields(parent, 'Fix', config.fix, { executable: '/bin/cp', args: ['{{input.diagnosis}}', '{{output.candidate}}'] });
    const verify = commandFields(group(parent, 'Verify'), config.verify);
    reader = () => ({ ...read(), reproduce: reproduce(), diagnose: diagnose(), fix: fix(), verify: verify() });
  }
  element('launchFields').replaceChildren(parent);
  element('template').value = config.template;
  collectLaunch = reader;
  element('start').disabled = false;
  element('exportTemplate').disabled = false;
  element('launchResult').textContent = '';
}
async function initializeLaunch() {
  const revision = launchRevision;
  metadata = await api('/api/templates');
  for (const template of metadata.templates) {
    const option = append(element('template'), 'option', template.id + ' — ' + template.description);
    option.value = template.id;
  }
  append(element('repo'), 'option', 'None').value = '';
  for (const repo of metadata.repositories) append(element('repo'), 'option', repo).value = repo;
  element('runId').value = 'studio-' + crypto.randomUUID().slice(0, 8);
  if (revision === launchRevision) renderLaunch(metadata.templates[0].defaults);
}
function readLaunchConfig() {
  try {
    const config = collectLaunch();
    validateLaunchConfig(config);
    element('launchResult').textContent = '';
    return config;
  } catch (error) {
    // Manual edits can be corrected without rebuilding the active form.
    element('launchResult').textContent = error.message;
    return undefined;
  }
}
async function startRun() {
  if (!collectLaunch) return;
  const runId = value('runId');
  const config = readLaunchConfig();
  if (!config) return;
  element('launchResult').textContent = 'Launching…';
  try {
    await api('/api/templates/run', {
      templateId: config.template, runId, config,
      ...(value('repo') ? { repo: { repoId: value('repo'), baseCommit: value('baseCommit') } } : {}),
    });
    element('launchResult').textContent = 'Started ' + runId;
    selectRun(runId);
    element('runId').value = 'studio-' + crypto.randomUUID().slice(0, 8);
    await refresh();
  } catch (error) {
    element('launchResult').textContent = error.message;
    throw error;
  }
}
const MAX_TEMPLATE_YAML_BYTES = 2 * 1024 * 1024;
const MAX_STUDIO_REQUEST_BYTES = 4 * 1024 * 1024;
function validateTemplateYamlSize(yaml) {
  const encoder = new TextEncoder();
  if (encoder.encode(yaml).byteLength > MAX_TEMPLATE_YAML_BYTES) throw new Error('Template YAML exceeds 2 MiB');
  if (encoder.encode(JSON.stringify({ yaml })).byteLength > MAX_STUDIO_REQUEST_BYTES) throw new Error('Template YAML import payload exceeds 4 MiB');
}
function saveFile(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  const result = await api('/api/blobs/' + digest + '/preview');
  const parent = element('diagnostic');
  parent.hidden = false;
  parent.replaceChildren();
  append(parent, 'h3', 'Diagnostic preview');
  append(parent, 'p', result.truncated ? 'Limited redacted preview' : 'Redacted preview', 'quiet');
  append(parent, 'pre', result.text);
  button(parent, 'Download original', () => download(digest), 'secondary');
  button(parent, 'Close', () => { parent.hidden = true; }, 'secondary');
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
      diagnostics(candidate.reportRef.evalReport.diagnosticsRef.digest),
    );
  }
}
function svgElement(parent, tag, attributes, content) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  if (content !== undefined) node.textContent = content;
  parent.append(node);
  return node;
}
function chart(parent, loop) {
  if (!loop.candidates.length) return;
  const scores = loop.candidates.map(candidate => candidate.objectiveScore).filter(Number.isFinite);
  const min = Math.min(...scores, 0);
  const max = Math.max(...scores, min + 1);
  const width = Math.max(420, loop.candidates.length * 38 + 90);
  const height = 180;
  const svg = svgElement(parent, 'svg', { viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': 'Objective score by iteration; red crosses are failed gates and green line tracks incumbent' });
  const x = index => 42 + index * (width - 78) / Math.max(1, loop.candidates.length - 1);
  const y = score => 124 - (score - min) / (max - min) * 100;
  svgElement(svg, 'line', { x1: 35, y1: 132, x2: width - 25, y2: 132, stroke: '#aabdc0' });
  svgElement(svg, 'text', { x: 8, y: 20, fill: '#5c707c', 'font-size': 10 }, max.toPrecision(4));
  svgElement(svg, 'text', { x: 8, y: 124, fill: '#5c707c', 'font-size': 10 }, min.toPrecision(4));
  const changes = incumbentChanges.get(loop.loopActivationId) ?? [];
  let previous;
  for (const [index, candidate] of loop.candidates.entries()) {
    const point = x(index);
    const score = candidate.objectiveScore;
    const updated = changes.some(change => change.recordedSourceRunId === candidate.recordedSourceRunId && change.recordedEventSeq === candidate.recordedEventSeq);
    if (previous !== undefined) svgElement(svg, 'line', { x1: x(index - 1), y1: y(previous), x2: point, y2: y(previous), stroke: '#167449', 'stroke-width': 2 });
    if (updated && Number.isFinite(score)) {
      if (previous !== undefined) svgElement(svg, 'line', { x1: point, y1: y(previous), x2: point, y2: y(score), stroke: '#167449', 'stroke-width': 2 });
      previous = score;
    }
    if (candidate.hardGatePassed && Number.isFinite(score)) {
      svgElement(svg, 'circle', { cx: point, cy: y(score), r: updated ? 5 : 3.5, fill: updated ? '#167449' : '#528d9e' });
    } else {
      svgElement(svg, 'text', { x: point, y: 128, fill: '#a43738', 'font-size': 18, 'text-anchor': 'middle' }, '×');
    }
    svgElement(svg, 'text', { x: point, y: 148, fill: '#5c707c', 'font-size': 10, 'text-anchor': 'middle' }, candidate.iteration);
  }
  svgElement(svg, 'text', { x: 35, y: 169, fill: '#167449', 'font-size': 11 }, '● Incumbent step-up     × Failed gate     • Round score');
}
function renderLoop(parent, loop) {
  const panel = append(parent, 'div', '', 'card');
  append(panel, 'h3', loop.nodeId + ' · ' + loop.status);
  append(panel, 'p', 'Rounds ' + loop.startedIterations + '/' + loop.maxIterations + ' · Incumbent: ' + (loop.incumbent ? 'round ' + loop.incumbent.iteration + ' / ' + loop.incumbent.objectiveScore : 'none'));
  chart(panel, loop);
  for (const iteration of loop.iterations) {
    if (iteration.endReason === 'aborted_by_control') append(panel, 'p', 'Iteration ' + iteration.iteration + ' · Interrupted by operator', 'bad');
  }
  for (const candidate of loop.candidates) addCandidate(append(panel, 'div', '', 'card candidate'), loop, candidate);
  if (!loop.candidates.length) append(panel, 'p', 'No evaluated candidates yet.', 'quiet');
}
function renderTrajectory() {
  const parent = element('trajectory');
  const openSections = new Set(
    Array.from(parent.children ?? [])
      .filter(node => node.open && node.dataset?.section)
      .map(node => node.dataset.section),
  );
  parent.replaceChildren();
  parent.className = '';
  append(parent, 'h3', runLabel(state.run));
  for (const loop of state.trajectory.loops) renderLoop(parent, loop);
  const frames = append(parent, 'details');
  if (frames.dataset) frames.dataset.section = 'frames';
  frames.open = openSections.has('frames');
  append(frames, 'summary', 'Frame stack');
  table(frames, ['Frame', 'Status', 'Round'], Object.values(state.frames).map(frame => [frame.frameInstanceId, frame.status, frame.iteration]));
  for (const reason of state.waitingReasons) {
    if (['compile_failed', 'attempt_failed', 'missing_required_input', 'lineage_mismatch'].includes(reason.code)) append(parent, 'p', reason.nodeId + ' · ' + reason.message, 'bad');
  }
  const attempts = append(parent, 'details');
  if (attempts.dataset) attempts.dataset.section = 'attempts';
  attempts.open = openSections.has('attempts');
  append(attempts, 'summary', 'Attempts · ' + state.trajectory.attempts.length);
  for (const attempt of state.trajectory.attempts) {
    const card = append(attempts, 'div', '', 'card');
    append(card, 'strong', attempt.nodeId + ' · ' + attempt.status);
    button(card, 'Recorded envelope', () => {
      element('mode').value = 'recorded';
      element('target').value = attempt.attemptId;
      return preview();
    }, 'secondary');
    for (const diagnostic of [attempt.diagnosticsRef, attempt.errorRef]) {
      if (diagnostic?.digest) button(card, 'Diagnostics', () => diagnostics(diagnostic.digest));
    }
    const activation = Object.values(state.factsSummary.activations).find(item => item.currentAttemptId === attempt.attemptId);
    if (activation && ['failed', 'compile_failed'].includes(attempt.status)) {
      button(card, 'Retry infrastructure failure', () => mutate('retry_step', { targetActivationId: activation.activationId, failedAttemptId: attempt.attemptId }));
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
    button(card, 'Recheck recovery: ' + execution.attemptId, () => mutate('recheck_recovery', { attemptId: execution.attemptId }));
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
    const feedback = field(panel, 'Optional feedback', '', 'textarea');
    for (const outcome of ['pass', 'reject']) {
      button(panel, 'Gate ' + (outcome === 'pass' ? 'Pass' : 'Reject'), () => mutate('decide_gate', {
        decisionId: crypto.randomUUID(), gateInstanceId: gate.gateInstanceId, bindingDigest: gate.bindingDigest, outcome,
        ...(feedback.value ? { reason: feedback.value } : {}),
      }, runId), outcome === 'reject' ? 'danger' : '');
    }
  }
  for (const frame of Object.values(state.frames)) {
    if (frame.status === 'active' && frame.iteration !== undefined) {
      button(parent, 'Abort iteration ' + frame.iteration, () => mutate('abort_iteration', { expectedIterationFrameId: frame.frameInstanceId }, runId), 'danger');
    }
  }
  for (const activation of Object.values(state.factsSummary.activations)) {
    if (activation.status === 'awaiting_submit') button(parent, 'Review and submit ' + activation.nodeId, () => {
      element('mode').value = 'activation';
      element('target').value = activation.activationId;
      return preview();
    });
  }
  if (!parent.childElementCount) append(parent, 'p', 'No pending controls.', 'quiet');
  element('cancel').disabled = state.run.status !== 'running';
}
function cacheRunSummary(next) {
  const runId = next.run.runId;
  const cached = runSummaries.get(runId);
  if (cached && cached.headEventSeq > next.headEventSeq) return;
  runSummaries.set(runId, {
    headEventSeq: next.headEventSeq,
    rounds: next.trajectory.loops.map(loop => loop.nodeId + ': ' + loop.startedIterations + '/' + loop.maxIterations),
    incumbent: next.trajectory.loops.map(loop => loop.nodeId + ': ' +
      (loop.incumbent ? 'round ' + loop.incumbent.iteration + ' / ' + loop.incumbent.objectiveScore : 'none')),
  });
  runs = runs.map(run => run.runId === runId && run.headEventSeq <= next.headEventSeq ? next.run : run);
}
async function inspect(runId = currentRun) {
  if (!runId) return;
  const next = await rpc('inspect', { runId });
  cacheRunSummary(next);
  if (runId !== currentRun) return;
  const controlsChanged = !state || next.headEventSeq !== state.headEventSeq;
  state = next;
  lastInspectAt = Date.now();
  renderRuns();
  inspectedHead = next.headEventSeq;
  renderTrajectory();
  if (controlsChanged) renderControls();
  const selected = value('checkpoint');
  const select = element('checkpoint');
  select.replaceChildren();
  for (const checkpoint of Object.values(state.checkpoints).filter(item => item.resumable)) {
    const inner = checkpoint.frameChain.some(frame => frame.iteration !== undefined);
    const option = append(select, 'option', (inner ? '② Inside loop' : '① Outside loop') + ' · ' + checkpoint.completedNodeId + ' · event ' + checkpoint.sourceEventSeq);
    option.value = checkpoint.checkpointId;
    option.selected = checkpoint.checkpointId === selected;
  }
  if (editableCheckpoint !== select.value && select.value) await loadEditable();
}
function runLabel(run) {
  const parts = [run.runId, run.status, run.runMode, 'seq ' + run.headEventSeq];
  const summary = runSummaries.get(run.runId);
  if (summary?.headEventSeq === run.headEventSeq) {
    if (summary.rounds.length) parts.push('Rounds ' + summary.rounds.join(', '));
    if (summary.incumbent.length) parts.push('Incumbent ' + summary.incumbent.join(', '));
  }
  return parts.join(' · ');
}
function renderRuns() {
  const select = element('runs');
  select.replaceChildren();
  const matches = runs.filter(run => run.runId.toLowerCase().includes(value('search').toLowerCase()) && (!value('statusFilter') || run.status === value('statusFilter')));
  for (const run of matches) {
    const option = append(select, 'option', runLabel(run));
    option.value = run.runId;
    option.selected = currentRun === run.runId;
  }
  if (!matches.some(run => run.runId === currentRun)) select.selectedIndex = -1;
  element('runCount').textContent = matches.length + ' of ' + runs.length + ' runs';
}
async function refresh() {
  if (refreshingRuns) return;
  refreshingRuns = true;
  try {
    runs = (await rpc('inspect')).runs;
    if (!currentRun && runs.length) selectRun(runs[0].runId);
    renderRuns();
    for (const run of runs) {
      const cached = runSummaries.get(run.runId);
      if (cached?.headEventSeq !== run.headEventSeq) {
        cacheRunSummary(await rpc('inspect', { runId: run.runId }));
      }
    }
    renderRuns();
    await events();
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
  editableCheckpoint = undefined;
  editReaders = [];
  for (const id of ['events', 'envelope', 'diff', 'checkpoint', 'frozen', 'draft', 'proposalResult', 'controls']) element(id).replaceChildren();
  element('proposalPreview').disabled = true;
  element('proposalCompare').disabled = true;
  element('proposalFork').disabled = true;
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
    let result;
    let receivedEvents = false;
    do {
      const before = cursor;
      result = await rpc('events', { runId, afterEventSeq: cursor, limit: 100 });
      if (runId !== currentRun) return;
      if (result.hasMore && result.nextCursor <= before) throw new Error('Event cursor failed to advance');
      receivedEvents ||= result.events.length > 0;
      for (const event of result.events) {
        recordIncumbentChange(event);
        append(element('events'), 'div', event.eventSeq + ' · ' + event.kind);
      }
      while (element('events').childElementCount > 500) element('events').firstElementChild.remove();
      cursor = result.nextCursor;
    } while (result.hasMore);
    const active = state?.run.status === 'running' || state?.executionsSummary.some(
      execution => !['succeeded', 'failed', 'stopped'].includes(execution.phase),
    );
    if (!state || result.headEventSeq > inspectedHead || (active && Date.now() - lastInspectAt >= 5000)) {
      await inspect(runId);
    }
    else if (receivedEvents && state) renderTrajectory();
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
  if (!reference || !lastEnvelope) return;
  const changes = [];
  fieldDiff(reference, lastEnvelope, '', changes);
  if (changes.length) table(parent, ['Field', 'Reference', 'Current'], changes.map(change => [change.path, change.before, change.after]), 'diff-table');
  else append(parent, 'p', 'Envelopes match exactly', 'good');
}
function renderEnvelope(parent, result) {
  if (result.status !== 'compiled') {
    append(parent, 'p', result.status === 'pending_bindings' ? 'Pending bindings: ' + result.pendingBindings.join(', ') : result.status, 'pending');
    return;
  }
  facts(parent, {
    Plugin: result.envelope.plugin.id,
    Digest: result.envelopeDigest,
    Instructions: result.envelope.instructions,
    Inputs: result.envelope.inputs.map(binding => binding.consumerPort + ' · ' + binding.ref.digest),
    Memories: result.envelope.memories?.map(memory => memory.digest),
  });
  if (result.dryRun) {
    append(parent, 'h3', result.dryRun.summary);
    for (const step of result.dryRun.steps) append(parent, 'p', step);
    for (const note of result.dryRun.lateBoundNotes ?? []) append(parent, 'p', note, 'quiet');
  }
}
async function preview() {
  const mode = value('mode');
  const runId = currentRun;
  const target = value('target');
  const result = await rpc('preview', { mode, runId, ...(mode === 'recorded' ? { attemptId: target } : { targetActivationId: target }) });
  if (currentRun !== runId) return;
  lastEnvelope = result.envelope;
  const parent = element('envelope');
  parent.replaceChildren();
  renderEnvelope(parent, result);
  renderDiff();
  if (mode === 'activation' && result.status === 'compiled') {
    button(parent, 'Submit confirmed envelope', () => mutate('submit', { targetActivationId: target, expectedEnvelopeDigest: result.envelopeDigest }, runId));
  }
}
function runPath(action, runId = currentRun) {
  return '/api/runs/' + encodeURIComponent(runId) + '/' + action;
}
function thresholdEdit(control, original) {
  if (control.validity?.badInput) throw new Error('Future router threshold: expected a finite number');
  if (control.value === String(original)) return null;
  const value = Number(control.value);
  if (control.value.trim() === '' || !Number.isFinite(value)) throw new Error('Future router threshold: expected a finite number');
  return ['routerThreshold', value];
}
async function loadEditable() {
  const runId = currentRun;
  const checkpointId = value('checkpoint');
  const parent = element('draft');
  editReaders = [];
  for (const id of ['frozen', 'draft', 'proposalResult']) element(id).replaceChildren();
  element('proposalPreview').disabled = true;
  element('proposalCompare').disabled = true;
  element('proposalFork').disabled = true;
  if (!checkpointId) return;
  const result = await api(runPath('editable') + '?checkpointId=' + encodeURIComponent(checkpointId));
  if (runId !== currentRun || checkpointId !== value('checkpoint')) return;
  editableCheckpoint = checkpointId;
  if (result.frozenEvalSpec) {
    append(element('frozen'), 'h3', 'Frozen evaluation — read-only');
    facts(element('frozen'), result.frozenEvalSpec);
    append(element('frozen'), 'p', 'Routing thresholds affect future flow only; they do not change the evaluation manifest or acceptance rule.', 'quiet');
  }
  for (const node of result.nodes) {
    const container = group(parent, node.graphId + ' / ' + node.nodeId + ' · ' + node.runner);
    const fields = [];
    if ('prompt' in node.values) {
      const prompt = field(container, 'Current prompt (redacted for display)', node.values.prompt, 'textarea');
      prompt.readOnly = true;
      const replacement = field(container, 'Replacement prompt (leave blank to retain original)', '', 'textarea');
      fields.push(() => replacement.value ? ['prompt', replacement.value] : null);
      const memoryToggle = field(container, 'Replace the complete memory list?', 'Keep original', 'text', ['Keep original', 'Replace']);
      const memoryPanel = append(container, 'div');
      facts(memoryPanel, { 'Current memories (redacted)': node.values.memories });
      const replacementPanel = append(container, 'div');
      replacementPanel.hidden = true;
      const memories = listField(replacementPanel, 'Replacement memories', []);
      memoryToggle.onchange = () => { replacementPanel.hidden = memoryToggle.value !== 'Replace'; };
      fields.push(() => memoryToggle.value === 'Replace' ? ['memories', memories()] : null);
    }
    if ('routerThreshold' in node.values) {
      const control = field(container, 'Future router threshold', node.values.routerThreshold, 'number');
      fields.push(() => thresholdEdit(control, node.values.routerThreshold));
    }
    editReaders.push(() => [node.key, Object.fromEntries(fields.map(read => read()).filter(Boolean))]);
  }
  if (!result.nodes.length) append(parent, 'p', 'No unexecuted editable nodes at this checkpoint.', 'quiet');
  element('proposalPreview').disabled = !result.nodes.length;
  element('proposalCompare').disabled = !result.nodes.length || !result.frozenEvalSpec;
  element('proposalFork').disabled = !result.nodes.length;
}
function proposalInput() {
  const edits = Object.fromEntries(editReaders.map(read => read()).filter(([, edit]) => Object.keys(edit).length));
  return { checkpointId: value('checkpoint'), edits };
}
function proposalTrace(parent, proposal, digest) {
  if (!proposal) return;
  append(parent, 'h3', 'EvolutionProposal');
  facts(parent, { ...proposal, ...(digest ? { CAS: digest } : {}) });
  button(parent, 'Export JSON', () => saveFile(proposal.proposalId + '.json', JSON.stringify(proposal, null, 2), 'application/json'), 'secondary');
  if (digest) button(parent, 'Download canonical CAS proposal', () => download(digest), 'secondary');
  button(parent, 'Export YAML', async () => {
    const result = await api('/api/templates/export', proposal);
    saveFile(proposal.proposalId + '.yaml', result.yaml, 'text/yaml');
  }, 'secondary');
}
async function previewProposal() {
  const runId = currentRun;
  const input = proposalInput();
  const result = await api(runPath('proposal-preview', runId), input);
  if (runId !== currentRun || input.checkpointId !== value('checkpoint')) return;
  const parent = element('proposalResult');
  parent.replaceChildren();
  for (const item of result.previews) {
    append(parent, 'h3', item.nodeId + ' · ' + item.fields.join(', '));
    if (item.diff.length) table(parent, ['Field', 'Baseline envelope', 'Proposed envelope'], item.diff.map(change => [change.path, change.before, change.after]), 'diff-table');
    if (item.before.status === 'pending_bindings' || item.after.status === 'pending_bindings') append(parent, 'p', 'Pending bindings — no fabricated compiled envelope. Available after upstream work.', 'pending');
    renderEnvelope(parent, item.after);
  }
  proposalTrace(parent, result.proposal);
}
function renderComparison(parent, result) {
  const verdict = result.verdict;
  const title = result.comparable ? verdict.decision : 'incomparable';
  append(parent, 'p', title, 'verdict ' + (title === 'accept' ? 'good' : 'bad'));
  if (verdict) facts(parent, { Baseline: verdict.baselineScore, Proposed: verdict.proposedScore, Delta: verdict.delta, Reason: verdict.message });
  else facts(parent, { Reasons: result.reasons, Baseline: result.baselineSelection?.objectiveScore, Proposed: result.proposedSelection?.objectiveScore });
}
async function startFork() {
  const result = await api(runPath('proposal-fork'), proposalInput());
  selectRun(result.runId);
  await refresh();
  proposalTrace(element('proposalResult'), result.proposal);
}
function currentExperiment(active) {
  return experiment === active && experiment.epoch === compareEpoch;
}
async function startCompare() {
  const runId = currentRun;
  const input = proposalInput();
  const requestSeq = ++compareRequestSeq;
  try {
    const result = await api(runPath('proposal-compare', runId), input);
    if (requestSeq !== compareRequestSeq) return;
    if (result.status === 'fork_blocked' && experiment?.result.status === 'running') {
      throw new Error('Fork blocked: ' + format(result.diagnostic));
    }
    // A failed or pending launch must not invalidate the active poll.
    const epoch = ++compareEpoch;
    experiment = { epoch, runId, input, result };
    await pollExperiment();
  } catch (error) {
    if (requestSeq === compareRequestSeq) throw error;
  }
}
async function retryExperiment(active) {
  if (!currentExperiment(active)) return;
  try {
    const result = await api(runPath('proposal-compare', active.runId), active.input);
    if (!currentExperiment(active)) return;
    active.result = result;
    await pollExperiment();
  } catch (error) {
    if (currentExperiment(active)) throw error;
  }
}
function renderExperimentRuns(parent, result, sides) {
  parent.replaceChildren();
  for (const side of sides) {
    const card = append(parent, 'div', '', 'card');
    append(card, 'h3', (side.runId === result.baselineRunId ? 'Baseline' : 'Proposed') + ' · ' + side.status);
    append(card, 'p', side.runId, 'quiet');
    button(card, 'Open run / confirm pending envelopes', async () => {
      selectRun(side.runId);
      await refresh();
    }, 'secondary');
  }
  append(parent, 'p', 'Waiting for both forks. Explicit agent activations require envelope confirmation.', 'pending');
}
async function pollExperiment() {
  const active = experiment;
  if (!active || !currentExperiment(active) || pollingEpochs.has(active.epoch)) return;
  pollingEpochs.add(active.epoch);
  try {
    const { result } = active;
    const parent = element('comparison');
    if (result.status === 'fork_blocked') {
      parent.replaceChildren();
      append(parent, 'p', 'Fork blocked: ' + format(result.diagnostic), 'bad');
      if (result.diagnostic?.data?.code === 'debug_isolation_refused') {
        append(parent, 'p', 'The host policy has not authorized this exact node configuration. Review the policy outside Studio before creating a new experiment.', 'quiet');
      } else {
        button(parent, 'Retry same experiment', () => retryExperiment(active));
      }
    } else if (result.status === 'complete') {
      parent.replaceChildren();
      renderComparison(parent, result.comparison);
    } else {
      const list = await rpc('inspect');
      if (!currentExperiment(active)) return;
      const sides = list.runs.filter(run => [result.baselineRunId, result.proposedRunId].includes(run.runId));
      if (sides.length === 2 && sides.every(side => side.status !== 'running')) {
        const comparison = await rpc('compare', { baselineRunId: result.baselineRunId, proposedRunId: result.proposedRunId, experimentSpecDigest: result.experimentSpecDigest });
        if (!currentExperiment(active)) return;
        active.result = { ...result, status: 'complete', comparison };
        parent.replaceChildren();
        renderComparison(parent, comparison);
      } else {
        renderExperimentRuns(parent, result, sides);
      }
    }
    proposalTrace(parent, result.proposal, result.proposalDigest);
    facts(parent, { 'Experiment CAS': result.experimentSpecDigest, 'Baseline run': result.baselineRunId, 'Proposed run': result.proposedRunId });
  } catch (error) {
    if (currentExperiment(active)) throw error;
  } finally {
    pollingEpochs.delete(active.epoch);
    if (experiment && experiment.epoch !== active.epoch && currentExperiment(experiment) &&
        experiment.result.status === 'running' && !pollingEpochs.has(experiment.epoch)) {
      void guarded(pollExperiment);
    }
  }
}
element('template').onchange = () => guarded(async () => {
  launchRevision++;
  try {
    renderLaunch(metadata.templates.find(template => template.id === value('template')).defaults);
  } catch (error) {
    disableLaunch(error.message);
  }
});
element('repo').onchange = () => { element('baseCommit').disabled = !value('repo'); };
element('start').onclick = () => guarded(startRun);
element('exportTemplate').onclick = () => guarded(async () => {
  if (!collectLaunch) throw new Error('Choose or import a valid template before exporting');
  const config = readLaunchConfig();
  if (!config) return;
  const result = await api('/api/templates/export', config);
  saveFile(config.template + '.yaml', result.yaml, 'text/yaml');
});
element('importTemplate').onchange = () => guarded(async () => {
  const revision = ++launchRevision;
  const file = element('importTemplate').files[0];
  element('importTemplate').value = '';
  disableLaunch('Importing template…');
  try {
    if (!file) throw new Error('Select a YAML file');
    if (file.size > MAX_TEMPLATE_YAML_BYTES) throw new Error('Template YAML exceeds 2 MiB');
    if (!metadata) throw new Error('Wait for the template list to load before importing');
    const yaml = await file.text();
    validateTemplateYamlSize(yaml);
    const config = await api('/api/templates/import', { yaml });
    if (revision !== launchRevision) return;
    renderLaunch(config);
  } catch (error) {
    if (revision !== launchRevision) return;
    disableLaunch(error.message);
  }
});
element('refresh').onclick = () => guarded(refresh);
element('search').oninput = renderRuns;
element('statusFilter').onchange = renderRuns;
element('runs').onchange = () => {
  selectRun(value('runs'));
  guarded(events);
};
element('checkpoint').onchange = () => guarded(loadEditable);
element('preview').onclick = () => guarded(preview);
element('reference').onclick = () => {
  reference = lastEnvelope;
  renderDiff();
};
element('proposalPreview').onclick = () => guarded(previewProposal);
element('proposalFork').onclick = () => guarded(startFork);
element('proposalCompare').onclick = () => guarded(startCompare);
element('cancel').onclick = () => guarded(async () => {
  if (currentRun && confirm('Cancel the entire run ' + currentRun + '?')) await mutate('cancel', {});
});
disableLaunch();
guarded(initializeLaunch);
guarded(refresh);
setInterval(() => guarded(refresh), 1500);
setInterval(() => {
  if (experiment?.result.status === 'running') guarded(pollExperiment);
}, 1500);
