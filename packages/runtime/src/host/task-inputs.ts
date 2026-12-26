import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type ArtifactRef,
  type Binding,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { workspaceFile } from '../execution/capabilities.js';
import { isEvaluator } from '../plugins/evaluators.js';
import { normalizeSafeRelative } from '../plugins/process-envelope.js';
import type { BlobStore } from '../storage/blob-store.js';
import { openedPath } from '../storage/paths.js';
import { gitFiles } from './task-git.js';

/** The owner declares a data boundary. Requests never supply roots, destinations or roles. */
export interface TaskPort {
  readonly kind: 'text' | 'json' | 'file' | 'directory' | 'git';
  readonly entry: boolean;
  readonly roles: readonly string[];
  readonly mode: 'snapshot' | 'reference';
  readonly root?: string;
}

export type TaskPorts = Readonly<Record<string, TaskPort>>;

interface Resource {
  readonly root: string;
  readonly path: string;
}

interface FileEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface TaskInput {
  readonly name: string;
  readonly entry: boolean;
  readonly roles: readonly string[];
  readonly kind: TaskPort['kind'];
  readonly mode: TaskPort['mode'];
  readonly sha256: string;
  readonly verified: boolean;
  readonly commit?: string;
  readonly resource?: Resource;
  readonly files?: readonly FileEntry[];
}

const maxBytes = 64 * 1024 * 1024;
const maxFiles = 4096;

function invalid(): never {
  throw new RpcFault('invalid_params', 'Task input is invalid, unavailable or outside its grant');
}

function checkRelative(path: unknown, rootAllowed = false): asserts path is string {
  if (rootAllowed && path === '.') return;
  if (
    typeof path !== 'string' ||
    path.includes('\\') ||
    Array.from(path).some(char => char.charCodeAt(0) < 32) ||
    path.length > 1024 ||
    path
      .split('/')
      .some(
        part =>
          !part || part === '.' || part === '..' || part === '.git' || part.startsWith('.adf-'),
      )
  )
    invalid();
}

function location(root: string, path: string) {
  checkRelative(path, true);
  const full = join(root, path);
  if (realpathSync(root) !== root || realpathSync(full) !== full) invalid();
  return full;
}

function regularFile(resource: Resource, remaining: number) {
  const file = location(resource.root, resource.path);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (openedPath(fd) !== file || !stat.isFile() || stat.nlink !== 1n || stat.size > remaining)
      invalid();
    const bytes = Buffer.allocUnsafe(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) invalid();
      offset += count;
    }
    if (fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs || openedPath(fd) !== file)
      invalid();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function walk(resource: Resource, visit: (path: string) => void) {
  let count = 0;
  function scan(relative: string) {
    const dir = location(resource.root, join(resource.path, relative));
    if (!lstatSync(dir).isDirectory()) invalid();
    for (const name of readdirSync(dir).sort()) {
      if (++count > maxFiles) invalid();
      const path = join(relative, name);
      checkRelative(path);
      const file = location(resource.root, join(resource.path, path));
      const stat = lstatSync(file);
      if (stat.isDirectory()) scan(path);
      else if (stat.isFile()) visit(path);
      else invalid();
    }
  }
  scan('');
}

function sha(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readSpec(value: unknown, port: TaskPort) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !port.root) invalid();
  const { path, commit, sha256 } = value as Record<string, unknown>;
  const git = port.kind === 'git';
  if (Object.keys(value).some(key => !['path', git ? 'commit' : 'sha256'].includes(key))) invalid();
  checkRelative(path, git || port.kind === 'directory');
  if (git && (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)))
    invalid();
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)))
    invalid();
  return { resource: { root: port.root, path }, commit: commit as string | undefined, sha256 };
}

/** Resolve once, before dispatch. A retry reads the recorded binding without re-opening sources. */
export function prepareTaskInputs(ports: TaskPorts, values: Readonly<Record<string, unknown>>) {
  const snapshots = new Map<string, Uint8Array>();
  let remaining = maxBytes;
  let count = 0;
  if (Object.keys(values).some(name => !Object.hasOwn(ports, name))) invalid();
  function prepare(name: string, port: TaskPort): TaskInput {
    if (!Object.hasOwn(values, name)) invalid();
    const value = values[name];
    const { entry, roles, mode, kind } = port;
    const info = { name, entry, roles, mode, kind };
    function add(bytes: Uint8Array) {
      if (++count > maxFiles || bytes.length > remaining) invalid();
      remaining -= bytes.length;
      const sha256 = sha(bytes);
      if (mode === 'snapshot') snapshots.set(sha256, bytes);
      return sha256;
    }
    if (kind === 'text' || kind === 'json') {
      if (mode !== 'snapshot' || (kind === 'text' && typeof value !== 'string')) invalid();
      const bytes = Buffer.from(kind === 'json' ? canonicalJson(value) : String(value));
      return { ...info, sha256: add(bytes), verified: true };
    }
    const { resource, commit, sha256: expected } = readSpec(value, port);
    const files: FileEntry[] = [];
    let content: string | undefined;
    if (kind === 'git') {
      if (mode !== 'snapshot' || !commit) invalid();
      for (const item of gitFiles(resource.root, commit, resource.path, maxFiles, remaining)) {
        if (item.path === '') content = add(item.bytes);
        else {
          checkRelative(item.path);
          files.push({ path: item.path, sha256: add(item.bytes) });
        }
      }
    } else if (kind === 'directory') {
      walk(resource, path =>
        files.push({
          path,
          sha256: add(
            regularFile({ root: resource.root, path: join(resource.path, path) }, remaining),
          ),
        }),
      );
    } else {
      content = add(regularFile(resource, remaining));
    }
    if (!content && (entry || !files.length)) invalid();
    const sha256 = content ?? digest(files);
    if (expected && sha256 !== expected) invalid();
    return {
      ...info,
      sha256,
      verified: mode === 'snapshot' || !!expected,
      ...(mode === 'reference' ? { resource } : {}),
      ...(commit ? { commit } : {}),
      ...(content ? {} : { files }),
    };
  }
  try {
    const inputs = Object.keys(ports)
      .sort()
      .map(name => prepare(name, ports[name]!));
    // A worker verifies even non-inline ports against CAS. Persist just the content identity
    // for a reference, and the ordered file list for a tree. Host paths stay private.
    for (const input of inputs) {
      const descriptor = taskDescriptor(input);
      if (descriptor) snapshots.set(sha(descriptor), descriptor);
    }
    return { inputs, snapshots };
  } catch {
    return invalid();
  }
}

function taskDescriptor(input: TaskInput) {
  if (input.files) return Buffer.from(canonicalJson(input.files));
  if (input.resource)
    return Buffer.from(canonicalJson({ version: 'adf.input-ref/v1', sha256: input.sha256 }));
}

export function taskArtifact(input: TaskInput): ArtifactRef {
  const descriptor = taskDescriptor(input);
  return {
    id: input.entry ? 'entry-source' : `task-${input.name}`,
    version: 1,
    kind: 'file',
    digest: descriptor ? sha(descriptor) : input.sha256,
    producerAttemptId: null,
    parents: [],
  };
}

export function taskBindings(inputs: readonly TaskInput[], role: string) {
  return Object.fromEntries(
    inputs
      .filter(input => input.roles.includes(role))
      .map(input => [`task_${input.name}`, taskArtifact(input)]),
  );
}

function destination(name: string, evaluator: boolean) {
  return `${evaluator ? 'build/' : ''}task/${name}`;
}

/** Extend the fixed node before it is hashed and admitted. Only the bound bytes may vary. */
export function taskNode(node: ExecStepNode, role: string, ports: TaskPorts): ExecStepNode {
  const entries = Object.entries(ports).filter(([, port]) => port.roles.includes(role));
  if (!entries.length) return node;
  if (node.config.inline === true)
    throw new Error('Inline Agent cannot mount additional task files');
  if (entries.some(([name]) => Object.hasOwn(node.inputs, `task_${name}`)))
    throw new Error('A task input cannot replace an existing worker port');
  const added = Object.fromEntries(
    entries.map(([name]) => [`task_${name}`, { kind: 'file' as const, required: true }]),
  );
  const paths = Object.fromEntries(
    entries.map(([name]) => [`task_${name}`, destination(name, isEvaluator(node.runner))]),
  );
  return {
    ...node,
    inputs: { ...node.inputs, ...added },
    config: { ...node.config, inputFiles: { ...(node.config.inputFiles as object), ...paths } },
  };
}

/** Only the requested binding can materialize a tree or owner reference. No host path is mounted. */
export function taskMaterializer(inputs: readonly TaskInput[], blobs: BlobStore) {
  const sources = new Map(
    inputs.map(input => {
      const ref = taskArtifact(input);
      return [ref.id, { input, ref }];
    }),
  );
  return (
    bindings: readonly Binding[],
    sha256: string,
    dest: string,
    workspace: string,
    inputFiles?: Readonly<Record<string, string>>,
  ) => {
    // The compiled inputFiles map is part of the admitted node. An external
    // graph can bind the entry to another port or to a nested path.
    const binding = bindings.find(({ consumerPort, ref }) => {
      if (ref.digest !== sha256) return false;
      const source = sources.get(ref.id);
      if (!source || source.ref.digest !== sha256) return false;
      const { input } = source;
      const auxiliary = consumerPort === `task_${input.name}` && input.roles.length > 0;
      if (!input.entry && !auxiliary) return false;
      if (inputFiles) {
        if (!Object.hasOwn(inputFiles, consumerPort)) return false;
        const path = inputFiles[consumerPort];
        return path === dest || normalizeSafeRelative(path) === dest;
      }
      return auxiliary
        ? dest === destination(input.name, false)
        : consumerPort === 'source' && dest === 'source';
    });
    if (!binding) return false;
    const { input } = sources.get(binding.ref.id)!;
    function write(path: string, expected: string) {
      const resource = input.resource;
      const bytes = resource
        ? regularFile({ root: resource.root, path: join(resource.path, path) }, maxBytes)
        : blobs.read(expected, maxBytes);
      if (sha(bytes) !== expected) throw new Error('Task input changed since admission');
      writeFileSync(workspaceFile(workspace, join(dest, path), true), bytes, {
        flag: 'wx',
        mode: 0o400,
      });
    }
    if (input.files) {
      if (digest(input.files) !== sha256) throw new Error('Invalid task tree');
      for (const file of input.files) write(file.path, file.sha256);
    } else write('', input.sha256);
    return true;
  };
}
