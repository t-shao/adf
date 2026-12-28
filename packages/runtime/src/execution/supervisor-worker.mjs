import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const fileLock = require('../../dist/file-lock.node');
const workspace = process.argv[2];
const launchToken = process.argv[3];
const lockPath = join(workspace, '.adf-supervisor.lock');
const resultPath = join(workspace, '.adf-supervisor-result.json');
const proofPath = join(workspace, '.adf-supervisor-proof.json');
const tracked = new Map();
const activeSentinels = new Set();
let stopRequested = false;
let stopStarted;
let commandIndex = 0;
let lastResult;
let graceMs = 5000;

function writeDurable(path, value) {
  const temporary = `${path}.${launchToken}.part`;
  const fd = openSync(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify({ launchToken, ...value }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  const dirFd = openSync(workspace, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function processRows() {
  return new Promise((resolve, reject) => {
    const observer = spawn('/bin/ps', ['-eo', 'pid=,ppid=,pgid=,stat=,lstart='], {
      detached: true,
    });
    let output = '';
    observer.stdout.setEncoding('utf8');
    observer.stdout.on('data', chunk => {
      output += chunk;
    });
    observer.once('error', reject);
    observer.once('close', code => {
      if (code !== 0) {
        reject(new Error('Cannot inspect supervised tree'));
        return;
      }
      resolve(
        output
          .trim()
          .split('\n')
          .map(line => {
            const [pid, ppid, pgid, status, ...started] = line.trim().split(/\s+/);
            return {
              pid: Number(pid),
              ppid: Number(ppid),
              pgid: Number(pgid),
              status,
              startTime: started.join(' '),
            };
          })
          .filter(row => row.pid !== observer.pid && row.pid > 1),
      );
    });
  });
}

async function writers() {
  const rows = await processRows();
  for (const [pid, started] of tracked) {
    if (!rows.some(row => row.pid === pid && row.startTime === started)) {
      tracked.delete(pid);
    }
  }
  const roots = new Set([process.pid]);
  for (const row of rows) {
    if (row.pgid === process.pid || tracked.get(row.pid) === row.startTime) {
      roots.add(row.pid);
    }
  }
  // Close over parent links, even if an observed descendant changed its group.
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (roots.has(row.ppid) && !roots.has(row.pid)) {
        roots.add(row.pid);
        changed = true;
      }
    }
  }
  const live = rows.filter(
    row => row.pid !== process.pid && roots.has(row.pid) && !row.status.startsWith('Z'),
  );
  for (const row of live) {
    tracked.set(row.pid, row.startTime);
  }
  return live;
}

function requestStop() {
  stopRequested = true;
  stopStarted ??= performance.now();
}

function stopWriters(rows) {
  const signal = performance.now() - stopStarted >= graceMs ? 'SIGKILL' : 'SIGTERM';
  for (const row of rows) {
    // Only identities observed in the owned tree are signalled; no arbitrary numeric PGID.
    try {
      process.kill(row.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') {
        throw error;
      }
    }
  }
}

function openLog(path) {
  return openSync(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
}

function preview(fd) {
  const buffer = Buffer.alloc(4096);
  const count = readSync(fd, buffer, 0, buffer.length, 0);
  return buffer.subarray(0, count).toString('utf8');
}

async function waitForCommand(child, spec, started) {
  let result;
  let error;
  let timedOut = false;
  child.once('error', failure => {
    error = failure;
  });
  child.once('exit', (exitCode, signal) => {
    result = { exitCode, signal };
  });
  for (;;) {
    const live = await writers();
    if (
      spec.timeoutMs !== undefined &&
      performance.now() - started >= spec.timeoutMs &&
      !stopRequested
    ) {
      timedOut = true;
      requestStop();
    }
    if (stopRequested) {
      stopWriters(live);
    }
    const sentinelOpen = activeSentinels.size > 0;
    if ((result || error) && live.length === 0 && !sentinelOpen) {
      if (error) {
        throw error;
      }
      return { ...result, timedOut };
    }
    if (
      stopRequested &&
      (result || error) &&
      live.length === 0 &&
      sentinelOpen &&
      performance.now() - stopStarted >= graceMs + 500
    ) {
      return {
        exitCode: result?.exitCode ?? null,
        signal: result?.signal ?? null,
        timedOut,
        escapedWriters: true,
      };
    }
    await setTimeout(20);
  }
}

// The child never receives a writable handle to the private result file.
function trackPipe(stream) {
  activeSentinels.add(stream);
  const release = () => {
    activeSentinels.delete(stream);
  };
  stream.once('end', release);
  stream.once('close', release);
  stream.once('error', release);
}

function captureBoundedStdout(stream, fd, limit, transient) {
  const buffer = transient ? Buffer.alloc(limit) : undefined;
  trackPipe(stream);
  let written = 0;
  let overflow = false;
  return new Promise((resolve, reject) => {
    stream.on('data', chunk => {
      try {
        const count = Math.min(chunk.length, limit - written);
        if (buffer) {
          chunk.copy(buffer, written, 0, count);
        } else {
          let offset = 0;
          while (offset < count) {
            offset += writeSync(fd, chunk, offset, count - offset);
          }
        }
        written += count;
        if (count < chunk.length) {
          overflow = true;
        }
      } catch (error) {
        reject(error);
        requestStop();
      }
    });
    stream.once('error', reject);
    stream.once('close', () => resolve({overflow, text: buffer?.toString('utf8', 0, written)}));
  });
}

// Keep the CLI's terminal result independent of the optional observation budget.
// Only the supervisor can open files under the protected .adf-supervisor prefix.
async function captureTrajectory(stream, fd, spec) {
  trackPipe(stream);
  const hash = createHash('sha256');
  const limit = spec.trajectory.limit;
  const terminalLimit = spec.stdoutByteLimit ?? 256 * 1024;
  let bytes = 0;
  const chunks = [];
  const header = spec.transcript ? Buffer.alloc(64 * 1024) : undefined;
  let headerSize = 0;
  const line = Buffer.alloc(terminalLimit);
  let used = 0;
  let ended = false;
  function observe(chunk) {
    hash.update(chunk);
    bytes += chunk.length;
    if (bytes <= limit) chunks.push(chunk);
    else chunks.length = 0;
  }
  for await (const chunk of stream) {
    if (header) headerSize += chunk.copy(header, headerSize);
    else observe(chunk);
    // Keep exactly the last non-empty NDJSON row, even if earlier rows overflow.
    let end = chunk.length;
    while (end && (chunk[end - 1] === 10 || chunk[end - 1] === 13)) end--;
    if (end) {
      const newline = chunk.lastIndexOf(10, end - 1);
      if (newline >= 0 || ended) used = 0;
      if (used < terminalLimit) chunk.copy(line, used, newline + 1, end);
      used += end - newline - 1;
    }
    ended = end < chunk.length;
  }
  const oversized = used > terminalLimit;
  const tail = line.subarray(0, oversized ? 0 : used);
  if (spec.stdoutPath && !oversized) writeFileSync(fd, tail);
  return {
    text: spec.stdoutPath || oversized ? '' : tail.toString('utf8'),
    overflow: Boolean(spec.stdoutPath && oversized),
    async seal(result) {
      let source;
      if (header) {
        const newline = header.indexOf(10);
        if (newline < 0) return;
        const { observeAgyTranscript } = await import('../../dist/execution/agy-transcript.js');
        source = observeAgyTranscript(
          spec.cwd,
          header.subarray(0, newline),
          tail,
          observe,
        );
      }
      const status = bytes > limit ? 'oversize' : bytes ? 'captured' : 'empty';
      const path = join(workspace, '.adf-supervisor-stream');
      const fd = status === 'captured' ? openLog(path) : undefined;
      try {
        if (fd !== undefined) {
          for (const chunk of chunks) writeFileSync(fd, chunk);
          fsyncSync(fd);
        }
        writeDurable(join(workspace, '.adf-supervisor-observation.json'), {
          ...result,
          ...source,
          status,
          bytes,
          digest: hash.digest('hex'),
          promptDigest: spec.trajectory.promptDigest,
        });
      } catch (error) {
        if (fd !== undefined) unlinkSync(path);
        throw error;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}

async function runCommand(spec) {
  const startedAt = spec.trajectory ? new Date().toISOString() : undefined;
  const started = performance.now();
  const suffix = commandIndex === 0 ? '' : `-${commandIndex}`;
  commandIndex++;
  graceMs = spec.graceMs ?? 5000;
  const stdout = openLog(spec.stdoutPath ?? join(workspace, `.adf-stdout${suffix}`));
  let stderr;
  try {
    stderr = openLog(spec.stderrPath ?? join(workspace, `.adf-stderr${suffix}`));
    // Pass an inheritable sentinel pipe (fd 3) so unobserved double-forked setsid descendants
    // keep the pipe open until they exit, preventing premature quiescence / lock release.
    const child = spawn(spec.executable, spec.args, {
      cwd: spec.cwd,
      env: spec.env ?? process.env,
      shell: false,
      stdio: spec.authorizationOnly
        ? ['ignore', 'ignore', 'ignore', 'pipe']
        : [
            spec.stdin === undefined ? 'ignore' : 'pipe',
            spec.discardStdout ? 'ignore' : spec.stdoutByteLimit === undefined && !spec.trajectory ? stdout : 'pipe',
            spec.discardStderr ? 'ignore' : stderr,
            'pipe',
          ],
    });
    let inputFailed = false;
    if (child.stdin) {
      child.stdin.on('error', () => {
        inputFailed = true;
      });
      child.stdin.end(spec.stdin, 'utf8');
    }
    const captured = spec.trajectory
      ? captureTrajectory(child.stdout, stdout, spec)
      : child.stdout
        ? captureBoundedStdout(child.stdout, stdout, spec.stdoutByteLimit, spec.transientStdout)
        : undefined;
    // Attach a rejection handler immediately while waiting for the process tree.
    captured?.catch(() => requestStop());
    const sentinel = child.stdio[3];
    if (sentinel) {
      trackPipe(sentinel);
      sentinel.resume();
    }
    const result = await waitForCommand(child, spec, started);
    const captureUncertain = Boolean(captured && result.escapedWriters);
    if (captureUncertain) {
      child.stdout.destroy();
    }
    const capture = await captured;
    // A best-effort observation must never change exit status or become recovery evidence.
    const overflow = capture?.overflow && !spec.transientStdout;
    if (captured) {
      fsyncSync(stdout);
    }
    const durationMs = performance.now() - started;
    if (capture?.seal && !captureUncertain) {
      try {
        await capture.seal({ ...result, startedAt, durationMs });
      } catch {
        // No seal means unavailable evidence, never a reason to change a verdict.
      }
    }
    return {
      ...result,
      ...(overflow || inputFailed ? { exitCode: 1 } : {}),
      ...(captureUncertain ? { captureUncertain: true } : {}),
      durationMs,
      stdoutPreview: capture?.text ?? preview(stdout),
      ...(spec.transientStdout && capture?.overflow ? { stdoutTruncated: true } : {}),
      stderrPreview: preview(stderr),
    };
  } finally {
    closeSync(stdout);
    if (stderr !== undefined) {
      closeSync(stderr);
    }
  }
}

async function drainWriters() {
  for (;;) {
    const live = await writers();
    if (live.length === 0 && activeSentinels.size === 0) {
      return true;
    }
    if (stopRequested) {
      stopWriters(live);
      if (
        live.length === 0 &&
        activeSentinels.size > 0 &&
        performance.now() - stopStarted >= graceMs + 500
      ) {
        return false;
      }
    }
    await setTimeout(20);
  }
}

async function runSession(lines) {
  for await (const line of lines) {
    if (stopRequested) {
      return false;
    }
    if (line === 'FINISH') {
      return true;
    }
    const command = JSON.parse(line);
    lastResult = await runCommand(command);
    process.stdout.write(`${JSON.stringify(lastResult)}\n`);
    if (command.stdoutByteLimit || command.trajectory) lastResult.stdoutPreview = '';
    if (command.authorizationOnly) lastResult = undefined;
    if (stopRequested) {
      return false;
    }
  }
  return false;
}

function readGo() {
  return new Promise(resolve => {
    function finish(value) {
      process.stdin.off('readable', read);
      process.stdin.off('end', ended);
      process.stdin.off('close', ended);
      resolve(value);
    }
    function ended() {
      finish(false);
    }
    function read() {
      const byte = process.stdin.read(1);
      if (byte !== null) {
        finish(byte[0] === 71);
      }
    }
    process.stdin.on('readable', read);
    process.stdin.once('end', ended);
    process.stdin.once('close', ended);
    read();
  });
}

async function main() {
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fileLock.tryLock(fd)) {
      throw new Error('Supervisor already exists');
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, JSON.stringify({ pid: process.pid, launchToken }));
    writeDurable(proofPath, { state: 'unreleased' });
    let lines;
    process.on('SIGTERM', () => {
      requestStop();
      lines?.close();
      process.stdin.destroy();
    });
    process.stdout.on('error', requestStop);
    process.stdin.on('end', requestStop);
    process.stdout.write('ready\n');
    if (!(await readGo()) || stopRequested) {
      return;
    }
    lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    writeDurable(proofPath, { state: 'active' });
    let finished = false;
    try {
      finished = await runSession({ [Symbol.asyncIterator]: () => iterator });
    } catch (error) {
      requestStop();
      lastResult = { exitCode: null, signal: null, error: String(error) };
    }
    const quiesced = !lastResult?.captureUncertain && (await drainWriters());
    if (quiesced && finished && lastResult) {
      writeDurable(resultPath, lastResult);
    }
    // This proof is written only after both process tree and sentinel pipes confirm quiescence.
    if (quiesced) {
      writeDurable(proofPath, { state: 'stopped' });
    } else {
      process.exitCode = 1;
    }
    lines.close();
    process.stdin.destroy();
  } finally {
    closeSync(fd);
  }
}

main().catch(error => {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
});
