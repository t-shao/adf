import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  DEFAULT_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type RpcContext,
  RpcFault,
  type RpcMethodHandler,
  RpcServer,
  StdioRpcTransport,
} from '@adf/protocol';
import { BlobStore, FileLock, NativeReceipts } from '@adf/runtime/native-owner';
import {
  executeNativeOwner,
  nativeExecutableFingerprint,
  nativeOutputs,
} from './native-workflow.js';

type Params = Readonly<Record<string, unknown>>;
type Profile = {
  readonly config: string;
  readonly policyPath: string;
  readonly codexExecutable?: string;
};
const extensions = {
  'native.submit': 'write',
  'native.decide': 'write',
  'native.resume': 'write',
  'native.status': 'read',
  'native.artifact': 'read',
} as const;

function only(body: Params, keys: readonly string[]) {
  if (Object.keys(body).some(key => !keys.includes(key)))
    throw new RpcFault('invalid_params', 'Unsupported native request field');
}
function text(body: Params, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length < 1 || value.length > 160 || value.includes('\0'))
    throw new RpcFault('invalid_params', `Invalid ${key}`);
  return value;
}
function asObject(value: unknown): Params {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new RpcFault('invalid_params');
  return value as Params;
}
function ownerProfiles(file: string): ReadonlyMap<string, Profile> {
  const root = dirname(resolve(file));
  const body = asObject(JSON.parse(readFileSync(file, 'utf8')));
  return new Map(
    Object.entries(body).map(([name, value]) => {
      if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name)) throw new Error('Invalid owner profile name');
      const profile = asObject(value);
      only(profile, ['config', 'policy', 'codexExecutable']);
      return [
        name,
        {
          config: resolve(root, text(profile, 'config')),
          policyPath: resolve(root, text(profile, 'policy')),
          ...(profile.codexExecutable === undefined
            ? {}
            : {
                codexExecutable: resolve(root, text(profile, 'codexExecutable')),
              }),
        },
      ];
    }),
  );
}

class NativeStdioOwner implements RpcMethodHandler {
  readonly extensionMethods = extensions;
  constructor(
    private readonly root: string,
    private readonly profiles: ReadonlyMap<string, Profile>,
    private readonly receipts: NativeReceipts,
  ) {}
  private registered(name: string): Profile {
    const profile = this.profiles.get(name);
    if (!profile) throw new RpcFault('invalid_params', 'Unknown owner profile');
    return profile;
  }
  private directory(runId: string): string {
    if (!/^[0-9a-f]{64}$/.test(runId))
      throw new RpcFault('invalid_params', 'Invalid native run ID');
    return join(this.root, 'runs', runId);
  }
  private recordName(runId: string): string {
    return join(this.root, 'bindings', runId);
  }
  private statusBinding(runId: string) {
    const dataDir = this.directory(runId);
    const ref = this.recordName(runId);
    if (!existsSync(ref)) throw new RpcFault('run_not_found');
    const registered = readFileSync(ref, 'utf8');
    const profile = this.registered(registered);
    const { policyPath, codexExecutable } = profile;
    return { dataDir, policyPath, ...(codexExecutable ? { codexExecutable } : {}) };
  }
  async handle(method: string, params: Params, context: RpcContext) {
    if (method === 'initialize') {
      return {
        protocolVersion: PROTOCOL_VERSION,
        driverVersion: 'native-owner/v1',
        dataDir: this.root,
        maxFrameBytes: Math.min(
          Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
          DEFAULT_MAX_FRAME_BYTES,
        ),
        capabilities: {
          nativeWorkflow: 'adf.native/v1',
          blobStaging: false,
          preview: false,
          durableExecution: true,
          controlledCompare: false,
          productionFork: false,
        },
      };
    }
    if (method === 'native.submit') {
      only(params, ['profile', 'idempotencyKey']);
      const name = text(params, 'profile');
      const key = text(params, 'idempotencyKey');
      const profile = this.registered(name);
      const runId = digest(['native-stdio/run/v1', key]);
      const binding = {
        key: runId,
        inputDigest: digest(name),
        manifestDigest: digest([
          readFileSync(profile.config, 'utf8'),
          readFileSync(profile.policyPath, 'utf8'),
          ...(profile.codexExecutable
            ? [profile.codexExecutable, nativeExecutableFingerprint(profile.codexExecutable)]
            : []),
        ]),
      };
      const claim = this.claim(binding);
      if (claim?.state === 'completed') return claim.result;
      if (claim?.state !== 'new')
        throw new RpcFault(
          'driver_busy',
          'Native submission needs explicit reconciliation; not resubmitted',
        );
      const dataDir = this.directory(runId);
      writeFileSync(this.recordName(runId), name, { flag: 'wx', mode: 0o600, flush: true });
      const status = await executeNativeOwner({ action: 'run', runId, dataDir, ...profile });
      const response = { engine: 'langgraph', runId, status };
      this.receipts.finishTask(binding, response);
      return response;
    }
    if (!Object.hasOwn(extensions, method)) throw new RpcFault('method_not_found');
    const runId = text(params, 'runId');
    const owner = this.statusBinding(runId);
    if (method === 'native.status' || method === 'native.resume') {
      only(params, ['runId']);
      return executeNativeOwner({
        action: method === 'native.status' ? 'status' : 'resume',
        ...owner,
      });
    }
    if (method === 'native.decide') {
      only(params, ['runId', 'approval', 'outcome', 'idempotencyKey']);
      const approval = text(params, 'approval');
      const decision = text(params, 'outcome');
      const key = text(params, 'idempotencyKey');
      if (decision !== 'approve' && decision !== 'reject') throw new RpcFault('invalid_params');
      const binding = {
        key: digest(['native-stdio/decision/v1', runId, key]),
        inputDigest: digest([approval, decision]),
        manifestDigest: digest(runId),
      };
      const previous = this.claim(binding, false);
      if (previous?.state === 'completed') return previous.result;
      if (previous)
        throw new RpcFault('driver_busy', 'Native decision needs reconciliation; not reapplied');
      const current = await executeNativeOwner({ action: 'status', ...owner });
      if (!('approval' in current) || current.approval?.id !== approval)
        throw new RpcFault('stale_conflict', 'Stale native approval');
      if (this.claim(binding)?.state !== 'new') throw new RpcFault('driver_busy');
      const status = await executeNativeOwner({ action: 'decide', approval, decision, ...owner });
      this.receipts.finishTask(binding, status);
      return status;
    }
    only(params, ['runId', 'digest']);
    const sha = text(params, 'digest');
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new RpcFault('invalid_params');
    const status = await executeNativeOwner({ action: 'status', ...owner });
    const diagnosis = 'approval' in status ? status.approval?.diagnosis : undefined;
    if (
      diagnosis?.digest !== sha &&
      !nativeOutputs(status).some(output => output.ref.digest === sha)
    )
      throw new RpcFault('blob_not_found', 'Artifact is not a published output of this native run');
    const blob = new BlobStore(owner.dataDir, [], true).read(sha, 64 * 1024);
    const result = {
      digest: sha,
      byteLength: blob.byteLength,
      contentBase64: blob.toString('base64'),
    };
    if (!context.fits(result))
      throw new RpcFault('invalid_request', 'Native artifact exceeds negotiated frame');
    return result;
  }
  private claim(
    binding: { key: string; inputDigest: string; manifestDigest: string },
    write = true,
  ) {
    try {
      return write ? this.receipts.claimTask(binding) : this.receipts.readTask(binding);
    } catch (error) {
      if (error instanceof Error && error.message === 'Native task binding conflict') {
        throw new RpcFault('idempotency_conflict');
      }
      throw error;
    }
  }
}

/** Process-owner supplied configuration only. No listener, uploads or remote policy mutation. */
export async function executeNativeStdio(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      registry: { type: 'string' },
      'data-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write('adf serve-stdio --registry FILE --data-dir DIR\n');
    return 0;
  }
  if (!values.registry || !values['data-dir'])
    throw new Error('serve-stdio requires --registry and --data-dir');
  const requested = resolve(values['data-dir']);
  mkdirSync(requested, { recursive: true, mode: 0o700 });
  const stat = lstatSync(requested);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error('Native service directory must be private and owner-controlled');
  const root = realpathSync(requested);
  const profiles = ownerProfiles(values.registry);
  const lock = FileLock.tryAcquire(join(root, 'stdio-owner.lock'));
  if (!lock) throw new RpcFault('driver_busy');
  try {
    for (const dir of ['bindings', 'runs']) {
      const path = join(root, dir);
      mkdirSync(path, { recursive: true, mode: 0o700 });
      if (realpathSync(path) !== path || !lstatSync(path).isDirectory())
        throw new Error('Invalid native service state directory');
    }
    const receipts = new NativeReceipts(join(root, 'stdio-receipts.sqlite'));
    try {
      await new StdioRpcTransport(
        new RpcServer(new NativeStdioOwner(root, profiles, receipts)),
        process.stdin,
        process.stdout,
      ).serve();
    } finally {
      receipts.close();
    }
    return 0;
  } finally {
    lock.release();
  }
}
