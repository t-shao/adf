import { closeSync, fsyncSync, lstatSync, openSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { unisolatedHostFingerprint, unisolatedRiskTextVersion } from '@adf/runtime';
import {
  loadHostPolicy,
  localCodexNotice,
  maxLocalHours,
  prepareLocalCodex,
  updateLocalConsent,
} from '@adf/runtime/host';

const usage = 'adf authorize --policy FILE [--hours N | --revoke]\n';

function createRecord(path: string, data: string) {
  writeFileSync(path, `${data}\n`, { flag: 'wx', mode: 0o600, flush: true });
  const directory = openSync(dirname(path), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

async function confirm(message: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Owner confirmation requires an interactive terminal');
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`${message}\nType AGREE to authorize local reuse: `);
    if (answer !== 'AGREE') throw new Error('Authorization declined');
  } finally {
    terminal.close();
  }
}

export async function authorize(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      policy: { type: 'string' },
      hours: { type: 'string' },
      revoke: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (!values.policy || (values.revoke && values.hours !== undefined)) throw new Error(usage);
  const hours = Number(values.hours ?? maxLocalHours);
  if (
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > maxLocalHours ||
    (values.hours !== undefined && values.hours !== String(hours))
  )
    throw new Error(`Expected 1 to ${maxLocalHours} whole hours`);
  const policy = resolve(values.policy);
  const path = join(dirname(policy), 'consent.json');
  if (values.revoke) {
    const marker = join(dirname(policy), 'consent.revoked');
    updateLocalConsent(policy, 'revoke', () => {
      if (!lstatSync(marker, { throwIfNoEntry: false }))
        createRecord(marker, new Date().toISOString());
    });
    process.stdout.write('Revoked. Cancel any active executions separately.\n');
    return 0;
  }
  if (lstatSync(path, { throwIfNoEntry: false })) {
    const { unisolated } = loadHostPolicy(policy);
    if (!unisolated?.localCodex) throw new Error('No matching local Codex grant');
    process.stdout.write(`Existing grant remains valid until ${unisolated.expiresAt}.\n`);
    return 0;
  }

  await grant(policy, path, hours);
  return 0;
}

async function grant(policy: string, path: string, hours: number) {
  const { home, proxy, binding } = await prepareLocalCodex(policy);
  const operator = userInfo().username;
  const hostFingerprint = unisolatedHostFingerprint();
  const expires = new Date(Date.now() + hours * 3600000).toISOString();
  await confirm(
    [
      localCodexNotice,
      `Owner ${JSON.stringify(operator)} on ${hostFingerprint}`,
      `Policy ${JSON.stringify(policy)} (${binding.policy})`,
      `Login file version ${binding.login}`,
      `Login ${JSON.stringify(home)}. Proxy ${JSON.stringify(proxy ?? null)}.`,
      `Scope agent, Codex read-only. Expires ${expires}.`,
    ].join('\n'),
  );
  updateLocalConsent(policy, binding, () => {
    const now = Date.now();
    if (
      now >= Date.parse(expires) ||
      Date.parse(expires) - now > hours * 3600000 ||
      unisolatedHostFingerprint() !== hostFingerprint
    ) {
      throw new Error('Authorization changed or expired during confirmation');
    }
    const consent = {
      operator,
      scope: ['agent'],
      riskTextVersion: unisolatedRiskTextVersion('current-user'),
      hostFingerprint,
      acceptedAt: new Date(now).toISOString(),
      expiresAt: expires,
      localCodex: binding,
    };
    createRecord(path, JSON.stringify(consent, null, 2));
  });
  process.stdout.write(`Authorized until ${expires}. Reuse --policy ${JSON.stringify(policy)}.\n`);
}
