'use strict';

const guides = [
  [
    '复审', '复审 项目 | 旧稿路径 | 新稿路径 | 意见一 | 意见二',
    '查看 编号；通过 编号 | 第几条；退回 编号 | 第几条 | 原因；重提 编号 | 新稿路径'
  ],
  [
    '补证', '补证 原稿或复审编号 | 项目 | 成员核验码 | 所需材料',
    '接单成员私聊发送「/科研 交证 补证编号 | 资料位置和说明」。材料将交回原审核人。'
  ],
  [
    '实验', '实验 项目 | 实验问题 | 对照与配置 | 指标和判定条件 | 预计耗时',
    '也可在原讨论下发送「/科研 按这个做 项目」。草案列出所需对照、判据和负责人，可「修改实验」后「确认实验」。指定负责人 编号 | 成员核验码。结果 编号 | 对照名 | 实测结果 | 证据位置 | 结论。验收实验 编号 | 审核结论。记入文档 编号 预览写入项目文档的正文。'
  ],
  [
    '议程', '议题 项目 | 需要决定的问题 | 选项或材料 | 分钟 | 阻塞（可省略）',
    '议程 项目 | 会议总分钟；决定 议题编号 | 已作决定与下一步。提交的议题和决定供该项目成员查看。'
  ],
  [
    '核稿', '核稿 项目 | 主文=路径 | 补充材料=路径 | 投稿信=路径 | 核对项=标题、数据集数量（可省略）',
    '核对报告列出涉及文件、版本和依据；可用「通过」或「退回」逐项处理。'
  ],
  [
    '更正', '更正 已发答复编号 | 建议的新表述 | 原因与依据',
    '在原群答复下 @ 机器人时，可用「本条」代替编号。原审核人确认后经原回复渠道发出。'
  ],
  [
    '交接', '交接 项目 | 交接说明（可省略）',
    '交接给 交接编号 | 接收人核验码。审核人可将包内摘要私发给同项目已授权成员。'
  ]
];
const menu = '科研工作台\n' + guides.map(([name], i) => `${i + 1}. ${name}`).join('　') +
    '\n发送「/科研 1」至「/科研 7」查看例子和操作。\n/科研 我的　列出我的记录和待办\n/科研 查看 编号　打开记录';
const guide = index => guides[index] && guides[index].slice(1).map((s, i) => i ? s : '/科研 ' + s).join('\n');
const kinds = {
  review: '稿件复审',
  supplement: '补证',
  experiment: '实验单',
  agenda: '组会议题',
  submission: '投稿核对',
  handover: '交接包'
};
const firstLine = s => String(s || '').replace(/\s+/gu, ' ').slice(0, 150);
const joined = xs => xs.filter(Boolean).join('\n');
const title = c =>
    (c.data.title || (c.data.files || []).map(f => f.path).join(' → ') || c.data.note || '项目交接');
const summary = c => `${c.id}　${kinds[c.kind]} · ${c.state}　${firstLine(title(c))}`;

function formatEvidence(report) {
  const sources = (report.sources || []).slice(0, 64).map(s => {
    const locator = typeof s.locator === 'string' ? s.locator : '';
    return `[${s.ref}] ${s.path}${locator ? ' · ' + locator : ''}${s.version ? ' · 版本 ' + s.version : ''}${
        s.text ? '\n  ' + String(s.text).slice(0, 300) : ''}`;
  });
  const findings = (report.findings || []).slice(0, 40).map(f => ({
                                                              item: String(f.item || '核对项').slice(0, 450),
                                                              status: String(f.status || '').slice(0, 60),
                                                              detail: String(f.detail || '').slice(0, 1350),
                                                              refs: (f.refs || []).slice(0, 12).join('、')
                                                            }));
  const skipped = (report.diagnostics?.skipped || [])
                      .slice(0, 16)
                      .map(s => `${s.path || '资料'}：${s.reason || '暂未读取'}`);
  return {sources, findings, partial: !!report.partial, skipped};
}
function renderCheck(c) {
  const d = c.data, report = d.report;
  return joined([
    d.files.map(f => `${f.role}　${f.path}`).join('\n'),
    ...d.checks.map((x, i) => joined([
                      `${i + 1}. [${x.state}] ${x.item}`, x.reason && `审核意见　${x.reason}`,
                      ...(x.matches || []).map(f => `${f.status}　${f.detail}${f.refs ? '　' + f.refs : ''}`)
                    ])),
    ...report.findings.filter(f => /^版本差异|^文件版本/u.test(f.item))
        .map(f => `${f.item}　${f.status}　${f.detail}　${f.refs}`),
    d.previous?.length && `历史复审版本　${d.previous.length} 次`,
    report.partial && '部分资料未能完整核对，请查看下方原因。', ...report.skipped,
    report.sources.length && '资料版本与位置', ...report.sources
  ]);
}
function render(c, ownSupplement = false) {
  const d = c.data, head = `${kinds[c.kind]}　${c.id}　${c.state}\n项目　${c.project}`;
  let body;
  if (['review', 'submission'].includes(c.kind))
    body = renderCheck(c);
  else if (c.kind === 'experiment')
    body = joined([
      d.title, `对照与配置　${d.design}`, `指标与判据　${d.criteria}`, `预计耗时　${d.estimate}`,
      `负责人　${d.lead || '提交人'}`, d.acceptance && `人工验收　${d.acceptance}`,
      d.origin && `来源讨论　${d.origin}`, d.context && `已确认的讨论内容　${d.context}`,
      d.arms?.length &&
          `仍缺结果　${d.arms.filter(a => !d.results.some(r => r.arm === a)).join('、') || '已齐'}`,
      ...d.results.map(
          (r, i) => `结果 ${i + 1}　${r.arm ? r.arm + ' · v' + (r.version || 1) + '　' : ''}${
              r.value}\n证据　${r.source}\n结论　${r.conclusion}`)
    ]);
  else if (c.kind === 'agenda')
    body = joined([
      d.title, `备选方案或材料　${d.options}`,
      `申请讨论　${d.minutes} 分钟${d.blocked ? ' · 阻塞后续工作' : ''}`, d.decision && `决定　${d.decision}`
    ]);
  else if (c.kind === 'supplement')
    body = joined([
      `原审编号　${d.target}`, `需要补充　${d.title}`, d.answer && `已提交　${d.answer}`,
      ownSupplement && !d.answer && `请私聊发送「/科研 交证 ${c.id} | 资料位置和说明」`
    ]);
  else
    body = joined([d.note, d.text]);
  return joined([head, body]);
}
function makeChecks(items, report) {
  if (items.length)
    return items.map((item, i) => {
      const exact = report.findings.filter(f => f.item === item);
      return {
        item,
        state: '待审',
        matches: exact.length                       ? exact :
            report.findings.length === items.length ? [report.findings[i]] :
                                                      []
      };
    });
  return report.findings.length ? report.findings.map(f => ({item: f.item, state: '待审', matches: [f]})) :
                                  [{item: '人工核对所选投稿文件', state: '待审', matches: []}];
}
module.exports = {
  menu,
  guide,
  kinds,
  title,
  summary,
  render,
  formatEvidence,
  makeChecks,
  firstLine
};
