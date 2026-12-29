// The stock durability benchmark uses descriptor identities across worker restarts.
export function bugTriageWorkerOperations(worker, nodes) {
  async function run(role, key, identities, output) {
    const inputs = Object.fromEntries(await Promise.all(
      Object.entries(identities).map(async ([port, identity]) => [port, await worker.resolveIdentity(identity)]),
    ));
    const receipt = await worker.executeStep({ role, key, node: nodes[role], inputs });
    if (!output) {
      if (!['pass', 'reject'].includes(receipt.outcome)) throw new Error('Unexpected verification outcome');
      return receipt.exitCode === (receipt.outcome === 'pass' ? 0 : 1) ? receipt.outcome : 'abort';
    }
    const artifact = receipt.outputs[output];
    if (artifact?.producerAttemptId !== receipt.attemptId) throw new Error('Invalid worker output');
    return worker.recordIdentity(artifact);
  }
  return {
    reproduce: ({ key, source }) => run('reproduce', key, { source }, 'reproduction'),
    diagnose: ({ key, reproduction }) => run('diagnose', key, { reproduction }, 'diagnosis'),
    fix: ({ key, diagnosis, reproduction, previous }) =>
      run('fix', key, { diagnosis, reproduction, ...(previous && { previous }) }, 'candidate'),
    verify: ({ key, candidate }) => run('verify', key, { candidate }),
  };
}
