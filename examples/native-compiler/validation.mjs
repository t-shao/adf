// The owner chooses the only two asset changes and the unseen workloads before evaluation.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compilerValidation, serveWorkbench } from '../../packages/cli/dist/index.js';

const args = process.argv.slice(2);
const index = args.indexOf('--registry');
if (index < 0 || !args[index + 1]) throw new Error('Expected --registry FILE');
const registry = args[index + 1];
const root = dirname(registry);
const describe = args.includes('--describe');
const policyPath = join(root, describe ? 'validation-draft.json' : 'validation.json');
const revision = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');

function proposal(profile, sizes, summary, change) {
  return compilerValidation({
    registry,
    profile,
    policyPath,
    revision,
    basis: 'observations',
    summary,
    change,
    holdouts: sizes.map(size => ({
      config: join(root, 'holdout-' + profile + '-' + size + '.json'),
      gateId: profile + '-' + size,
      minImprovement: 0.05,
    })),
  });
}

const previous = JSON.parse(readFileSync(join(root, 'histogram.json'), 'utf8')).generator.prompt;
const proposals = [
  proposal('histogram', [48, 96], '高频零值按块统计，保留稠密数据的处理路径', {
    kind: 'prompt',
    text: previous + '\n对于零值集中的直方图，可先成组统计落在零号桶的元素，再逐一更新其他桶。评估稠密数据的退化和尾部开销。桶映射以原始公式为准。',
  }),
  proposal('matmul', [80, 144], '让多个输出行复用同一组权重，控制打包成本', {
    kind: 'skill',
    id: 'shared-weights',
    text: '# 整数矩阵乘法\n\n尝试同时计算多行，让同一块权重只加载一次。选择寄存器可容纳的分块，核对尾部和累加宽度。权重打包也计入耗时，对小规模输入评估直接向量乘加。',
  }),
];

if (describe) {
  const grants = proposals.map(entry => entry.describe());
  const workers = grants.flatMap(grant => grant.trustedExecution);
  process.stdout.write(JSON.stringify({
    trustedExecution: [...new Map(workers.map(node => [node.nodeDigest, node])).values()],
    trustedEvaluators: [...new Set(grants.flatMap(grant => grant.trustedEvaluators))],
  }));
} else {
  await serveWorkbench(args, undefined, proposals.map(entry => entry.plan));
}
