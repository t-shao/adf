import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { resolveHostTool } from '../src/execution/host-tools.js';
import {
  prepareTaskInputs,
  type TaskPort,
  taskArtifact,
  taskMaterializer,
} from '../src/host/task-inputs.js';
import { BlobStore } from '../src/storage/blob-store.js';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-task-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'inputs');
  const workspace = join(root, 'workspace');
  mkdirSync(data);
  mkdirSync(workspace);
  const port: TaskPort = {
    root: data,
    kind: 'file',
    mode: 'reference',
    entry: false,
    roles: ['generate'],
  };
  const blobs = new BlobStore(join(root, 'run'));
  const prepare = (value: unknown, overrides?: Partial<TaskPort>) =>
    prepareTaskInputs({ source: { ...port, ...overrides } }, { source: value });
  async function mount(prepared: ReturnType<typeof prepare>) {
    for (const [digest, bytes] of prepared.snapshots) await blobs.putBytes(bytes, digest);
    const input = prepared.inputs[0]!;
    const materialize = taskMaterializer(prepared.inputs, blobs);
    const ref = taskArtifact(input);
    expect(materialize([], ref.digest, 'task/source', workspace)).toBe(false);
    expect(
      materialize([{ consumerPort: 'task_other', ref }], ref.digest, 'task/source', workspace),
    ).toBe(false);
    expect(
      materialize([{ consumerPort: 'task_source', ref }], ref.digest, 'task/source', workspace),
    ).toBe(true);
    return join(workspace, 'task/source');
  }
  return { data, root, prepare, mount, workspace, blobs };
}

it('requires the bound entry port and accepts its normalized agent destination', () => {
  const { prepare, data, workspace, blobs } = fixture();
  writeFileSync(join(data, 'local'), 'approved file');
  const { inputs } = prepare({ path: 'local' }, { entry: true, roles: [] });
  const ref = taskArtifact(inputs[0]!);
  const mount = taskMaterializer(inputs, blobs);
  const bindings = [{ consumerPort: 'doc', ref }];
  expect(mount(bindings, ref.digest, 'in/doc', workspace, { other: 'in/doc' })).toBe(false);
  expect(mount(bindings, ref.digest, 'out/doc', workspace, { doc: 'in/doc' })).toBe(false);
  expect(mount(bindings, ref.digest, 'in/doc', workspace, { doc: './in/doc' })).toBe(true);
  expect(readFileSync(join(workspace, 'in/doc'), 'utf8')).toBe('approved file');
});

it('binds immutable directory snapshots, including nested files without consulting the source on use', async () => {
  const { data, prepare, mount } = fixture();
  mkdirSync(join(data, 'lib'));
  writeFileSync(join(data, 'main'), 'abc');
  writeFileSync(join(data, 'lib/inner'), 'def');
  const prepared = prepare({ path: '.' }, { kind: 'directory', mode: 'snapshot' });
  expect(prepared.inputs[0]).toMatchObject({
    verified: true,
    files: [{ path: 'lib/inner' }, { path: 'main' }],
  });
  rmSync(data, { recursive: true });
  const output = await mount(prepared);
  expect(readFileSync(join(output, 'lib/inner'), 'utf8')).toBe('def');
  expect(readFileSync(join(output, 'main'), 'utf8')).toBe('abc');
});

it('refuses links, traversal, unapproved keys and changed references before executing', async () => {
  const { root, data, prepare, mount, workspace } = fixture();
  writeFileSync(join(root, 'denied'), 'private');
  writeFileSync(join(data, 'local'), 'ok');
  symlinkSync(root, join(data, 'link'));
  linkSync(join(root, 'denied'), join(data, 'hard'));
  for (const path of [
    '../denied',
    'link/denied',
    'hard',
    join(data, 'local'),
    './local',
    'missing',
  ]) {
    expect(() => prepare({ path })).toThrow(/Task input/);
  }
  expect(() => prepare({ path: '.' }, { kind: 'directory' })).toThrow();
  expect(() => prepare({ path: 'local', root })).toThrow();
  expect(() => prepare({ path: 'local', sha256: 'a'.repeat(64) })).toThrow();
  const prepared = prepare({ path: 'local' });
  expect(prepared.inputs[0]?.verified).toBe(false);
  expect(prepared.snapshots.has(prepared.inputs[0]!.sha256)).toBe(false);
  expect(prepared.snapshots.has(taskArtifact(prepared.inputs[0]!).digest)).toBe(true);
  const sha256 = createHash('sha256').update('ok').digest('hex');
  expect(prepare({ path: 'local', sha256 }).inputs[0]?.verified).toBe(true);
  writeFileSync(join(data, 'local'), 'no');
  await expect(mount(prepared)).rejects.toThrow(/changed/);
  expect(existsSync(join(workspace, 'task/source'))).toBe(false);
});

it('reads a pinned local Git commit without using uncommitted changes, symbolic refs or links', async () => {
  const { data, prepare, mount } = fixture();
  const git = (...args: string[]) =>
    execFileSync(resolveHostTool('git'), args, { cwd: data, encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(data, 'src'));
  writeFileSync(join(data, 'src/file'), 'committed');
  symlinkSync('src/file', join(data, 'alias'));
  git('add', 'src/file', 'alias');
  git(
    '-c',
    'user.name=ADF Test',
    '-c',
    'user.email=tests@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'initial',
  );
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(join(data, 'src/file'), 'uncommitted');
  const snapshot = { kind: 'git', mode: 'snapshot' } as const;
  expect(() => prepare({ path: 'src', commit: 'HEAD' }, snapshot)).toThrow();
  expect(() => prepare({ path: 'alias', commit }, snapshot)).toThrow();
  expect(
    prepare({ path: 'src/file', commit }, { ...snapshot, entry: true }).inputs[0]?.commit,
  ).toBe(commit);
  const output = await mount(prepare({ path: 'src', commit }, snapshot));
  expect(readFileSync(join(output, 'file'), 'utf8')).toBe('committed');
  expect(readFileSync(join(data, 'src/file'), 'utf8')).toBe('uncommitted');
});
