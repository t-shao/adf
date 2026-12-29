import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
const localGraphEnv = {
  LANGSMITH_TRACING: 'false',
  LANGSMITH_TRACING_V2: 'false',
  LANGCHAIN_TRACING: 'false',
  LANGCHAIN_TRACING_V2: 'false',
  LANGCHAIN_VERBOSE: 'false',
};

async function runTicketImport(args) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      resume: { type: 'boolean' },
      'parallel-validation': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'node examples/ticket-import/host.mjs --data-dir DIR [--resume] [--parallel-validation]\n',
    );
    return 0;
  }
  if (!values['data-dir']) throw new Error('Use --data-dir to select a dedicated run directory');
  const directory = fileURLToPath(
    new URL('../../benchmarks/workflow-ticket-import/langgraph/', import.meta.url),
  );
  if (!existsSync(join(directory, 'node_modules', '@langchain', 'langgraph'))) {
    throw new Error(
      'Ticket example dependencies are not installed; run npm ci in benchmarks/workflow-ticket-import/langgraph',
    );
  }
  const scriptArgs = [
    join(directory, 'run.mjs'),
    values.resume ? 'resume' : 'run',
    resolve(values['data-dir']),
    ...(values['parallel-validation'] ? ['--parallel-validation'] : []),
  ];
  const child = spawn(process.execPath, scriptArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...localGraphEnv },
  });
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolveExit(code ?? 1));
  });
}

try {
  process.exitCode = await runTicketImport(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
