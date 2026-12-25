import { existsSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { withPrivateFile } from '../storage/paths.js';
import { AGY_HOME } from './agy-toolchain.js';

// Only look under the new attempt home. These are SDK and CLI layouts, not
// search roots supplied by a user profile, an agent, or a transcript field.
const sessionRoots = [
  '.gemini/antigravity-cli',
  '.gemini/antigravity',
  '.gemini/antigravity-ide',
  '.agy/antigravity-cli',
  'antigravity-cli',
  '',
];

const conversationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export interface AgySource {
  format: 'antigravity-cli';
  nativeSessionId: string;
  nativeStatus?: 'SUCCESS' | 'INTERRUPTED' | 'ERROR';
}

export function isAgySource(value: Partial<AgySource>): value is AgySource {
  return (
    value.format === 'antigravity-cli' &&
    typeof value.nativeSessionId === 'string' &&
    conversationId.test(value.nativeSessionId) &&
    (value.nativeStatus === undefined ||
      ['SUCCESS', 'INTERRUPTED', 'ERROR'].includes(value.nativeStatus))
  );
}

function terminalResult(tail: Buffer) {
  // A killed process may end in the middle of a record.
  try {
    const last = JSON.parse(tail.toString('utf8'));
    return last?.event === 'result' ? last.result : undefined;
  } catch {
    return undefined;
  }
}

/** Only after the supervisor has established quiescence. Never discover user sessions,
 * follow a path from the CLI, or accept a compact replacement for the authorized file. */
export function observeAgyTranscript(
  workspace: string,
  header: Buffer,
  tail: Buffer,
  consume: (bytes: Buffer) => void,
): AgySource {
  const first = JSON.parse(header.toString('utf8'));
  const source: AgySource = { format: 'antigravity-cli', nativeSessionId: first.conversation_id };
  if (first.event !== 'init' || first.init?.cwd !== workspace || !isAgySource(source))
    throw new Error('Missing AGY session binding');
  const result = terminalResult(tail);
  if (result) {
    if (result.conversation_id !== source.nativeSessionId)
      throw new Error('Conflicting AGY session');
    source.nativeStatus = result.finished_reason === 'interrupted' ? 'INTERRUPTED' : result.status;
    if (!isAgySource(source)) throw new Error('Invalid AGY status');
  }
  const home = join(workspace, AGY_HOME);
  const log = join('brain', source.nativeSessionId, '.system_generated/logs/transcript_full.jsonl');
  const paths = sessionRoots.map(base => join(home, base, log)).filter(existsSync);
  if (paths.length !== 1) throw new Error('Expected one AGY transcript');
  const path = paths[0]!;
  if (realpathSync(path) !== path) throw new Error('AGY transcript path is not canonical');
  // Bound work even for a sparse file. A failed observation never changes the verdict.
  return withPrivateFile(path, 256 * 1024 * 1024, (fd, size) => {
    let offset = 0;
    while (offset < size) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) throw new Error('AGY transcript truncated');
      consume(chunk.subarray(0, count));
      offset += count;
    }
    return source;
  });
}
