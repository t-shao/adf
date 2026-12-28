import type { Approval, AssetDetails, Dashboard, Releases } from '../contracts.js';
import { explain } from './client.js';
import { confirmText, dismiss, show } from './dialogs.js';
import { button, el, empty, fold, link, writeButton } from './elements.js';
import { originLink } from './experience.js';
import { averageChange, time } from './language.js';
import { feedbackSummary } from './memory-text.js';
import { changeContent } from './rounds.js';

export interface ReleaseActions {
  details(scope: string, id: string): Promise<AssetDetails>;
  validate(scope: string, id: string): void;
  decide(approval: Approval): Promise<string | undefined>;
}

type Proposal = Releases['proposals'][number];
const labels = { publish: '发布', rollback: '回滚', revoke: '撤销' };
const reasons: Record<string, string> = {
  consumed: '样本已由其他计划占用，请准备新的独立终测样本',
  overlap: '验证样本或评测规格已用于开发，请更换独立样本',
  missing_evidence: '缺少关联任务的开发证据',
  missing_metric: '缺少必要指标',
  negative_or_missing_result: '存在反例，或部分测量不完整',
  weak_effect: '收益未达到预设门槛',
  insufficient_coverage: '独立任务或候选数量不足',
  incomplete_trials: '重复测量次数不足',
  proposed_hard_gate_failed: '候选未通过必需验证',
  baseline_hard_gate_failed: '基线未通过必需验证',
  metric_limit_failed: '其他指标超出限制',
  insufficient_improvement: '改进幅度不足',
  rule_error: '工作流验收规则未正常返回',
  revoked: '当前稳定版本已撤销，请先回滚',
  scope_or_attribution: '策略或证据归属不一致',
  unavailable: '暂时无法核对这项计划',
};

function confirmation(
  request: Omit<Approval, 'reason'>,
  name: string,
  decide: ReleaseActions['decide'],
) {
  const action = request.action;
  const label = labels[action];
  const reason = el('textarea');
  reason.rows = 3;
  reason.maxLength = 512;
  const warning = {
    publish: '确认后，跟随稳定版本的新任务将使用这份内容，执行授权仍由本机策略决定。',
    revoke: request.blockStable
      ? '将永久撤销这个版本及其别名，并阻止后续跟随稳定版本的任务启动。可先回滚再撤销。'
      : '将永久撤销这个版本及其别名，不能再次指定使用。',
    rollback: '稳定版本将回到上一份可用内容。已发布的历史版本仍可单独指定。',
  };
  confirmText(
    `${label}版本`,
    el(
      'div',
      'suggestion-form',
      el('h3', '', name),
      el('p', action === 'revoke' ? 'warning' : '', warning[action], ' 已启动的任务保持原版本。'),
      el('label', '', `${label}原因`, reason),
    ),
    reason,
    {
      label: request.blockStable ? '撤销并阻止启动' : `确认${label}`,
      destructive: action === 'revoke',
    },
    text => decide({ ...request, reason: text }),
  );
}

function impactSummary(impact: NonNullable<AssetDetails['impact']>, count: number) {
  const { changes, baselinePassed, proposedPassed } = impact;
  if (!changes)
    return `通过必需验证的组数 · 基线 ${baselinePassed}/${count} · 候选 ${proposedPassed}/${count}`;
  const mean = changes.meanGain === null ? '无法计算相对变化' : averageChange(changes.meanGain);
  const sample = changes.measured === count ? '' : `（${changes.measured}/${count} 组可计算）`;
  return `${mean}${sample} · ${changes.improved} 组改善 · ${changes.tied} 组持平 · ${changes.regressed} 组退化`;
}

function proof(data: Dashboard, details: AssetDetails) {
  const { before, after } = details;
  const kind = details.kind === 'prompt' ? '提示词' : '技能';
  const addition = after.startsWith(before) && after.slice(before.length).trim();
  const changes = changeContent(before, after);
  const area = el(
    'div',
    'change-body',
    addition
      ? el(
          'section',
          'asset-addition',
          el('h3', '', before ? `追加到${kind}末尾` : `新增${kind}`),
          el('p', 'suggestion-text', addition),
        )
      : changes,
  );
  if (details.hypothesis) {
    const { mechanism, prediction, guard, coordination } = details.hypothesis;
    area.prepend(
      el(
        'section',
        'asset-addition',
        el('h3', '', `待验证假设 · 编辑量 ${details.editBytes} 字节`),
        el('p', '', mechanism),
        el('p', '', `预期变化　${prediction}`),
        el('p', '', `保护指标　${guard}`),
        ...(coordination ? [el('p', '', `联动复核　${coordination}`)] : []),
      ),
    );
  }
  if (details.impact)
    area.prepend(el('p', 'comparison-impact', impactSummary(details.impact, details.gates.length)));
  if (addition && before) area.append(fold('逐行对比', 'asset-diff', changes));
  area.append(
    fold(
      '查看完整文本',
      'full-asset',
      el('h3', '', '变更前'),
      el('pre', '', details.before || '无此技能'),
      el('h3', '', '变更后'),
      el('pre', '', details.after),
    ),
  );
  if (details.gates.length) {
    const rules = fold(`验收条件 · ${details.gates.length} 组独立测试`, 'acceptance-rules');
    rules.open = details.gates.length <= 3;
    for (const [index, gate] of details.gates.entries()) {
      if ('rule' in gate) {
        rules.append(el('p', '', '整组使用工作流规则 · ', gate.rule ?? '当前未登记'));
        break;
      }
      const goal =
        gate.minImprovement === 0
          ? '不退化'
          : `${gate.direction === 'maximize' ? '至少提高' : '至少降低'} ${gate.minImprovement}${gate.unit ? ` ${gate.unit}` : ''}`;
      const limits = gate.limits?.map(
        limit =>
          `${limit.metric}${limit.direction === 'at_least' ? '不低于' : '不超过'} ${limit.value}${limit.unit ? ` ${limit.unit}` : ''}`,
      );
      rules.append(
        el(
          'p',
          '',
          `第 ${index + 1} 组 · ${gate.metric}${goal}`,
          limits?.length ? `，${limits.join('，')}` : '',
        ),
      );
    }
    area.append(rules);
  }
  const sources = fold(
    `提案参考的记录 · ${details.total} 条`,
    'development-sources',
    el('p', 'muted', '这些历史记录用于提出改动。是否通过验收要看独立测试的结果。'),
  );
  for (const evidence of details.evidence) {
    const origin = data.runs.find(run => run.id === evidence.origin);
    sources.append(
      el(
        'p',
        'source-note',
        evidence.retired && el('span', 'warning', '已停用 · '),
        evidence.kind === 'correction' && el('span', 'muted', '人工纠正 · '),
        originLink(data, origin?.id, evidence.evidence),
        origin && ' · ',
        feedbackSummary(evidence.summary, origin),
      ),
    );
  }
  if (details.total > details.evidence.length)
    sources.append(el('p', 'muted', '这里展示前 100 条依据。'));
  area.append(sources);
  return area;
}

function comparison(data: Dashboard, scope: string, actions: ReleaseActions) {
  return async (id: string, name: string, action?: { label: string; proceed(): void }) => {
    const panel = el('div', 'change-body', el('p', 'muted', '正在核对变更…'));
    const dialog = show(name, panel);
    dialog.classList.add('wide');
    try {
      const details = await actions.details(scope, id);
      if (!dialog.open) return;
      const footer = el('div', 'dialog-actions', button('关闭', dismiss));
      if (action)
        footer.append(
          button(
            action.label,
            () => {
              dismiss();
              action.proceed();
            },
            'button primary',
          ),
        );
      panel.replaceChildren(proof(data, details), footer);
    } catch (error) {
      if (dialog.open) panel.replaceChildren(el('p', 'warning', explain(error, 'read')));
    }
  };
}

function verdict(row: Proposal) {
  const { review } = row;
  if (row.published) return '已发布';
  if (!review) return row.stale ? '已失效' : '尚无验证结论';
  if (review.accepted) return row.stale ? '依据或版本已更新' : '待确认发布';
  const rejection = review.reasons.find(reason => Object.hasOwn(reasons, reason));
  return rejection ? `未通过 · ${reasons[rejection]}` : '未通过工作流验收';
}

export function reviewStatus(log: Releases) {
  const ready = log.proposals.filter(row => row.review?.accepted && !row.published && !row.stale);
  if (ready.length) return `${ready.length} 项待审核`;
  if (log.candidates.some(plan => 'id' in plan && plan.running)) return '正在验证';
  if (log.candidates.some(plan => 'id' in plan && plan.resume)) return '验证未完成';
  const pending = log.candidates.filter(plan => 'id' in plan);
  if (pending.length) return `${pending.length} 项待验证`;
  if (log.candidates.length) return '条件未满足';
  return log.proposals.length ? `${log.proposals.length} 项记录` : '暂无计划';
}

function planRow(name: string, description: string, status: string, control?: HTMLElement) {
  return el(
    'article',
    'feedback-row',
    el(
      'div',
      'feedback-intro',
      el('p', 'muted', description),
      el('h3', '', name),
      el('p', 'plan-state', status),
    ),
    control,
  );
}

export function releasePage(
  data: Dashboard,
  scope: string,
  log: Releases,
  actions: ReleaseActions,
  versions: boolean,
) {
  const compare = comparison(data, scope, actions);
  const publish = data.grants.publish && data.access === 'write';
  const validate = data.grants.validate && data.access === 'write';
  const panel = el('section', 'experience-section');
  if (versions) {
    if (!log.versions.length)
      return empty(
        '尚未发布版本',
        '完成对照验证并人工确认发布后，新启动的任务就可以使用新版本。',
        link(`learning/${scope}/reviews`, 'button small', '查看对照验证'),
      );
    const head = log.versions[0]!;
    panel.append(
      el('h2', '', head.revoked ? '已暂停跟随稳定版本' : `当前稳定版本 · v${head.revision}`),
      el('p', 'muted', '回滚保留历史版本。撤销会阻止新任务使用相应内容。'),
    );
    for (const version of log.versions) {
      const { proposal, id, revoked } = version;
      const summary = version.summary ?? '初始配置';
      const name = `v${version.revision} · ${summary}`;
      const controls = el('div', 'inline');
      if (proposal)
        controls.append(button('查看变化', () => compare(proposal, name), 'button small'));
      if (publish && proposal) {
        if (id === head.id)
          controls.append(
            writeButton(
              '回滚',
              () => confirmation({ action: 'rollback', scope, id }, name, actions.decide),
              'button small',
            ),
          );
        if (!revoked)
          controls.append(
            writeButton(
              '撤销',
              () =>
                confirmation(
                  {
                    action: 'revoke',
                    scope,
                    id,
                    ...(proposal === head.proposal ? { blockStable: head.id } : {}),
                  },
                  name,
                  actions.decide,
                ),
              'plain destructive',
            ),
          );
      }
      const row = planRow(
        name,
        `${labels[version.kind]} · ${time(new Date(version.at).toISOString(), 'full')}`,
        version.reason,
        controls,
      );
      row.firstElementChild?.append(fold('版本标识', `version-${id}`, el('code', '', id)));
      if (revoked) row.firstElementChild?.append(el('p', 'warning', '已撤销 · ', revoked.reason));
      panel.append(row);
    }
    return panel;
  }
  if (!log.proposals.length && !log.candidates.length)
    return empty(
      '暂无验证计划',
      '工作流登记提示词或技能改动后，就可以在这里用独立样本检验效果。',
      link(`learning/${scope}`, 'button small', '查看经验库'),
    );
  panel.append(
    el('h2', '', '改动能带来提升吗？'),
    el(
      'p',
      'muted',
      '用新旧版本分别运行独立测试，保持输入、工具、预算和经验一致。通过验收后仍需人工确认发布。',
    ),
  );
  for (const plan of log.candidates) {
    const source =
      plan.basis === 'observations' ? '根据历史结果提出' : `策略 · ${plan.basis.strategy}`;
    const description = `${plan.kind === 'prompt' ? '提示词' : '技能'} · ${source}`;
    if ('reason' in plan) {
      panel.append(
        planRow(plan.summary, description, reasons[plan.reason] ?? '开发证据暂不满足提名条件'),
      );
      continue;
    }
    const execute = validate && !plan.running;
    const label = plan.resume ? '继续验证' : '开始验证';
    const open = () =>
      compare(
        plan.id,
        plan.summary,
        execute ? { label, proceed: () => actions.validate(scope, plan.id) } : undefined,
      );
    const control = execute
      ? writeButton('查看提案', open, 'button primary small')
      : button('查看提案', open, 'button small');
    panel.append(
      planRow(
        plan.summary,
        `${description} · ${plan.documents} 条依据`,
        plan.running ? '正在验证' : plan.resume ? '上次未完成' : '待验证',
        control,
      ),
    );
  }
  for (const row of log.proposals) {
    const review = row.review;
    const ready = publish && review?.accepted && !row.stale && !row.published;
    const approve = () =>
      confirmation({ scope, action: 'publish', id: review!.id }, row.summary, actions.decide);
    const open = () =>
      compare(row.id, row.summary, ready ? { label: '填写发布原因', proceed: approve } : undefined);
    const results = review
      ? review.joint
        ? ` · ${row.tests} 组联合验收`
        : ` · ${review.passed}/${row.tests} 组通过`
      : row.progress
        ? ` · 已收回执 ${row.progress.received}/${row.tests} 组 · 待核对 ${row.progress.claimed} 组`
        : '';
    const impact = review?.impact && impactSummary(review.impact, row.tests);
    const description = `${time(new Date(row.at).toISOString(), 'full')} · ${row.documents} 条依据${results}`;
    panel.append(
      planRow(
        row.summary,
        description,
        [verdict(row), impact].filter(Boolean).join(' · '),
        ready
          ? writeButton('审核发布', open, 'button primary small')
          : button('查看记录', open, 'button small'),
      ),
    );
  }
  return panel;
}
