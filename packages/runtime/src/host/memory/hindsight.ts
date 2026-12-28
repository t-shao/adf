import { computeCanonicalDigest as digest } from '@adf/kernel';
import type { DevelopmentEvidence, MemoryScope } from '../feedback/evidence.js';
import type { HindsightOptions } from './policy.js';
import type { AsyncMemoryProvider, MemoryQuery } from './provider.js';

function tags(scope: MemoryScope) {
  return [
    'development',
    `workflow-${digest(scope.workflow)}`,
    `role-${digest(scope.role)}`,
    ...(scope.contractDigest ? [`contract-${scope.contractDigest}`] : []),
  ];
}

const bank = (scope: MemoryScope) => `adf-${digest(scope.project)}`;

interface RecallResponse {
  results: {
    type: string;
    text: string;
    document_id: string;
    source_fact_ids?: string[];
    proof_count?: number | null;
    tags?: string[];
  }[];
  source_facts?: Record<string, { document_id: string }>;
}

/** Retain is asynchronous. A broken connection can still mean the server accepted the write. */
export function hindsightProvider(options: HindsightOptions): AsyncMemoryProvider {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  async function request(scope: MemoryScope, operation: string, body?: object) {
    const apiKey = options.apiKeyEnv && process.env[options.apiKeyEnv];
    if (options.apiKeyEnv && !apiKey) throw new Error('Missing Hindsight credentials');
    const response = await fetch(`${baseUrl}/v1/default/banks/${bank(scope)}/${operation}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Hindsight request failed');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error('Oversized Hindsight response');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  return {
    id: `hindsight-v1-${digest(baseUrl)}`,
    async submit(
      evidence: DevelopmentEvidence,
      documentId: string,
      workload?: string,
      comparison?: string,
    ): Promise<string> {
      const base = tags(evidence);
      const labels = workload ? [...base, `workload-${workload}`] : base;
      // One fact, two independent views. Keep the exact workload even when generalizing.
      const group = options.compareInputs && comparison && `comparison-${comparison}`;
      const result = await request(evidence, 'memories', {
        items: [
          {
            content: evidence.fact,
            document_id: documentId,
            metadata: { run: evidence.runId, report: evidence.reportDigest },
            tags: group ? [...labels, group] : labels,
            observation_scopes: group ? [labels, [...base, group]] : 'combined',
          },
        ],
        async: true,
      });
      if (
        result.bank_id !== bank(evidence) ||
        result.success !== true ||
        result.items_count !== 1 ||
        result.async !== true ||
        typeof result.operation_id !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(result.operation_id)
      ) {
        throw new Error('Unconfirmed Hindsight transfer');
      }
      return result.operation_id;
    },
    async check(scope: MemoryScope, operation: string) {
      const result = await request(scope, `operations/${encodeURIComponent(operation)}`);
      if (result.operation_id !== operation) throw new Error('Unconfirmed Hindsight operation');
      if (result.status === 'completed') return 'completed' as const;
      if (['failed', 'cancelled', 'not_found'].includes(result.status)) return 'unknown' as const;
      return 'submitted' as const;
    },
    async recall(query: MemoryQuery) {
      const response: RecallResponse = await request(query, 'memories/recall', {
        query: [query.query, options.recallHint].filter(Boolean).join(' '),
        tags: tags(query),
        tags_match: 'all_strict',
        include: { source_facts: { max_tokens: 4096 } },
        budget: 'low',
      });
      return response.results.flatMap(item => {
        const observation = item.type === 'observation';
        const comparison = observation && item.tags?.find(tag => tag.startsWith('comparison-'));
        if (comparison && !options.compareInputs) return [];
        const ids = item.source_fact_ids ?? [];
        // A truncated set of citations could hide an unconfirmed or withdrawn input.
        if (observation && item.proof_count != null && item.proof_count !== new Set(ids).size)
          return [];
        return [
          {
            rankOnly: !observation,
            text: item.text,
            ...(comparison && { comparison: comparison.slice('comparison-'.length) }),
            sources: observation
              ? ids.map(id => response.source_facts?.[id]?.document_id ?? '')
              : [item.document_id],
            uncertainty: 'unknown' as const,
          },
        ];
      });
    },
  };
}
