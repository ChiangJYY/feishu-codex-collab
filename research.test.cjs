'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const {createResearch} = require('./research.cjs');
const {mkdtempSync, mkdirSync, writeFileSync, rmSync} = require('node:fs');
const {realpathSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const owner = {
  openId: 'ou_reviewer',
  tenant: 'tenant'
},
      student = {
        openId: 'ou_submitter',
        tenant: 'tenant'
      },
      member = {
        openId: 'ou_member',
        tenant: 'tenant'
      };
function fixture(t, options = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'research-test-'))),
        root = path.join(dir, 'paper');
  mkdirSync(root);
  let db = new DatabaseSync(path.join(dir, 'state.db')), runtime, n = 0;
  const config =
      {feishu: {appId: 'app'}, groupId: 'group', ownerOpenId: owner.openId, ownerTenant: owner.tenant};
  const grants = new Set([owner.openId, student.openId, member.openId]), dms = [], cards = [], effects = [];
  const deps = {
    scope: p => {
      const allowed = p.tenant === 'tenant' && grants.has(p.openId);
      return {
        config: {projectRoots: allowed ? [{name: '论文', path: root}] : []},
        projectNames: allowed ? ['论文'] : [],
        fingerprint: allowed ? 'allowed' : 'none'
      };
    },
    resolveMember: hint => hint === 'AAAA-BBBB' ? member : null,
    chat: {
      async dm(to, body) {
        dms.push({to, body});
        return 'dm' + dms.length;
      },
      async researchCard(to, card) {
        const receipt = {id: 'card' + cards.length, chat: 'p2p:' + to};
        cards.push({to, card, receipt});
        return receipt;
      }
    },
    discussionHistory: m => m.rootId === 'thread' ?
        {root: 'thread', project: '论文', text: '问题：缩小误差。\n对照：基线、改进。\n指标：误差。'} :
        null,
    published: id => ['sent', 'job'].includes(id) ? {
      id: 'job',
      root: 'thread',
      question: '原问题',
      body: '只在原回答出现的文本',
      groupId: 'group',
      requesterOpenId: student.openId,
      requesterTenant: 'tenant'
    } :
                                                    null,
    draftContext: id =>
        id === 'pending' ? {id, requesterOpenId: student.openId, requesterTenant: 'tenant'} : null,
    beginCorrection: x => effects.push(['correction', x]),
    evidenceReceived: x => effects.push(['evidence', x]),
    queueRecord: x => effects.push(['record', x]),
    ...options
  };
  function start() {
    runtime = createResearch(config, {...deps, db});
  }
  start();
  t.after(() => {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const send = (p, text, extra = {}) => runtime.onMessage({
    user: p.openId,
    tenant: p.tenant,
    senderType: 'user',
    chatType: 'p2p',
    chat: 'p2p:' + p.openId,
    id: 'm' + (++n),
    text,
    ...extra
  });
  const cases = () => db.prepare('SELECT * FROM research_cases ORDER BY rowid')
                          .all()
                          .map(x => ({...x, data: JSON.parse(x.data)}));
  const click = (p, card, action, item, extra = {}) => runtime.onAction({
    id: card.card.id,
    version: card.card.version,
    scope: 'research',
    chat: card.receipt.chat,
    message: card.receipt.id,
    user: p.openId,
    tenant: p.tenant,
    action,
    item,
    ...extra
  });
  return {
    root,
    grants,
    dms,
    cards,
    effects,
    send,
    cases,
    click,
    deps,
    restart() {
      db.close();
      db = new DatabaseSync(path.join(dir, 'state.db'));
      start();
    },
    poll: () => runtime.poll()
  };
}
test(
    'menu, verified versions and cited excerpts arrive in private. Clicks bind to card, reviewer, tenant, version and survive restart',
    async t => {
      const f = fixture(t);
      writeFileSync(path.join(f.root, 'draft.md'), '# 稿件\n数据集数量: 4\n');
      writeFileSync(path.join(f.root, 'revision.md'), '# 稿件\n数据集数量: 8\n');
      writeFileSync(path.join(f.root, 'final.md'), '# 稿件\n数据集数量: 9\n');
      await f.send(student, '/科研');
      const menu = f.cards[0];
      assert.match(await f.click(student, menu, 'research_menu', 1), /已处理/);
      assert.match(f.dms.at(-1).body, /复审 项目/);
      const event = {id: 'review-msg', chatType: 'group', chat: 'group'};
      await f.send(student, '/科研 复审 论文 | draft.md | revision.md | 数据集数量 | 稿件', event);
      await f.send(student, '/科研 复审 论文 | draft.md | revision.md | 数据集数量 | 稿件', event);
      const [c] = f.cases();
      assert.equal(f.cases().length, 1);
      assert.match(f.dms.find(x => x.body.includes(c.id)).body, /数据集数量: 8/);
      const card = f.cards.at(-1);
      assert.match(await f.click(member, card, 'research_pass', 1), /自己的原私聊/);
      assert.match(await f.click(owner, card, 'research_pass', 1, {chat: 'elsewhere'}), /自己的原私聊/);
      await f.click(owner, card, 'research_pass', 1);
      assert.equal(f.cases()[0].data.checks[0].state, '已通过');
      assert.match(await f.click(owner, card, 'research_return', 2), /卡片已更新/);
      const next = f.cards.at(-1);
      await f.click(owner, next, 'research_return', 2);
      f.restart();
      await f.send(owner, '退回原因 请补上结论');
      assert.equal(f.cases()[0].data.checks[1].reason, '请补上结论');
      await f.send(student, `/科研 重提 ${c.id} | final.md`);
      assert.equal(f.cases()[0].data.previous.length, 1);
      assert.equal(f.cases()[0].state, '待审');
      f.grants.delete(student.openId);
      await f.send(owner, '/科研 查看 ' + c.id);
      assert.match(f.dms.at(-1).body, /不可用/);
    });
test(
    'assign private evidence to one verified project member and route it back to original review',
    async t => {
      const f = fixture(t);
      await f.send(owner, '/科研 补证 pending | 论文 | AAAA-BBBB | 哪个文件？');
      const c = f.cases()[0], card = f.cards.at(-1);
      await f.send(student, '/科研 查看 ' + c.id);
      assert.match(f.dms.at(-1).body, /不可用/);
      await f.send(member, `/科研 交证 ${c.id} | 先试群里`, {chatType: 'group', chat: 'group'});
      assert.equal(f.effects.length, 0);
      await f.click(member, card, 'research_view', 1);
      await f.send(member, '交证材料 paper.md 第 3 行', {id: 'deliver'});
      await f.send(member, '交证材料 paper.md 第 3 行', {id: 'deliver'});
      assert.equal(f.effects.length, 1);
      assert.equal(f.effects[0][1].jobId, 'pending');
      assert.equal(f.cases()[0].state, '已交回');
    });
test(
    'design a scoped experiment from its group reply, complete controls, accept, preview document and hand over source references',
    async t => {
      const f = fixture(t);
      await f.send(student, '按这个做 论文', {chatType: 'group', chat: 'group', rootId: 'thread'});
      const [c] = f.cases();
      assert.equal(c.data.origin, 'thread');
      assert.deepEqual(c.data.arms, ['基线', '改进']);
      await f.send(student, '/科研 确认实验 ' + c.id);
      assert.equal(f.cases()[0].state, '待确认实验');
      await f.send(student, `/科研 修改实验 ${c.id} | 负责人 | 成员`);
      await f.send(student, '/科研 确认实验 ' + c.id);
      await f.send(student, `/科研 结果 ${c.id} | 基线 | 误差3 | baseline.json | 用作参照`);
      assert.equal(f.cases()[0].state, '结果未齐');
      assert.match(f.dms.at(-1).body, /仍缺结果　改进/);
      await f.send(student, `/科研 结果 ${c.id} | 改进 | 误差2 | improved.json | 误差减少`);
      await f.send(student, `/科研 验收实验 ${c.id} | 通过`);
      assert.equal(f.cases()[0].state, '已有结果');
      await f.send(owner, `/科研 验收实验 ${c.id} | 两组已经核对`);
      await f.send(owner, `/科研 记入文档 ${c.id}`);
      assert.equal(f.effects[0][0], 'record');
      assert.match(f.effects[0][1].text, /两组已经核对/);
      assert.deepEqual(f.effects[0][1].principal, student);
      await f.send(owner, `/科研 记入文档 ${c.id}`);
      assert.equal(f.effects.length, 1);
      await f.send(owner, '/科研 交接 论文 | 接着做误差分析');
      const h = f.cases().at(-1);
      assert.match(h.data.text, /improved.json/);
      assert.match(h.data.text, /已验收/);
      await f.send(owner, `/科研 交接给 ${h.id} | AAAA-BBBB`);
      await f.send(member, `/科研 查看 ${h.id}`);
      assert.match(f.dms.at(-1).body, /接着做误差分析/);
      f.grants.delete(student.openId);
      await f.send(member, `/科研 查看 ${h.id}`);
      assert.match(f.dms.at(-1).body, /不可用/);
    });
test('meeting priority, restricted decisions and submission comparison use real file data', async t => {
  const f = fixture(t);
  await f.send(student, '/科研 议题 论文 | 常规复核 | 方案A | 10');
  await f.send(member, '/科研 议题 论文 | 数据许可 | 否则训练阻塞 | 8 | 阻塞');
  await f.send(owner, '/科研 议程 论文 | 10');
  assert.match(f.dms.at(-1).body, /0–8 分钟.*数据许可[\s\S]+另约讨论[\s\S]+常规复核/);
  const [first] = f.cases();
  await f.send(member, `/科研 决定 ${first.id} | 直接执行`);
  assert.equal(f.cases()[0].state, '待讨论');
  await f.send(owner, `/科研 决定 ${first.id} | 沿用方案A`);
  assert.equal(f.cases()[0].state, '已决定');
  writeFileSync(path.join(f.root, 'paper.md'), '数据集数量: 8\n');
  writeFileSync(path.join(f.root, 'letter.md'), '数据集数量: 7\n');
  await f.send(student, '/科研 核稿 论文 | 主文=paper.md | 投稿信=letter.md | 核对项=数据集数量');
  const c = f.cases().at(-1);
  assert.equal(c.kind, 'submission');
  assert.match(JSON.stringify(c.data), /字段值不一致/);
  await f.send(student, '/科研 核稿 论文 | 主文=../secret | 投稿信=letter.md');
  assert.equal(f.cases().length, 3);
  assert.match(f.dms.at(-1).body, /相对文件路径/);
});
test(
    'corrections require existing publication and preserve identity, root and new content on retry',
    async t => {
      const f = fixture(t);
      await f.send(member, '/科研 更正 sent | 新说法 | 因数据更新');
      assert.equal(f.effects.length, 0);
      await f.send(
          student, '/科研 更正 本条 | 新说法 | 因数据更新',
          {chatType: 'group', chat: 'group', parentId: 'sent', id: 'amend'});
      assert.equal(f.effects.length, 1);
      const [kind, edit] = f.effects[0];
      assert.equal(kind, 'correction');
      assert.equal(edit.old.root, 'thread');
      assert.equal(edit.requesterOpenId, student.openId);
      assert.doesNotMatch(edit.question, /只在原回答出现/);
    });
test(
    'outbox retries same operation without duplicate records and suppresses private material after revocation',
    async t => {
      let fail = true, delivered = [];
      const f = fixture(t, {
        chat: {
          async dm(to, body, uuid) {
            if (fail) throw Error('offline');
            delivered.push({to, body, uuid});
            return uuid;
          }
        }
      });
      await f.send(student, '/科研 实验 论文 | 问题 | A、B | 分数 | 2小时', {id: 'first'});
      assert.equal(delivered.length, 0);
      f.restart();
      await f.send(student, '/科研 实验 论文 | 问题 | A、B | 分数 | 2小时', {id: 'first'});
      assert.equal(f.cases().length, 1);
      f.grants.delete(student.openId);
      fail = false;
      await f.poll();
      assert.equal(delivered.length, 0);
    });
test(
    'reviewer assigns a real project member; controls dedupe by content, keep changed versions and archive successive updates',
    async t => {
      let bound = false;
      const queued = [];
      const f = fixture(t, {
        queueRecord: async x => {
          if (!bound) throw Error('document binding unavailable');
          queued.push(x);
        }
      });
      await f.send(student, '/科研 实验 论文 | 评估准确率 | 基线、改进 | 准确率 | 2小时');
      const c = f.cases()[0];
      assert.equal(c.state, '待确认实验');
      await f.send(member, '/科研 查看 ' + c.id);
      assert.match(f.dms.at(-1).body, /不可用/);
      await f.send(owner, `/科研 指定负责人 ${c.id} | AAAA-BBBB`);
      await f.send(member, `/科研 确认实验 ${c.id}`);
      await f.send(member, `/科研 结果 ${c.id} | 基线 | 80 | base.csv | 已复核`);
      await f.send(member, `/科研 结果 ${c.id} | 基线 | 80 | base.csv | 已复核`);
      assert.equal(f.cases()[0].data.results.length, 1);
      await f.send(owner, `/科研 记入文档 ${c.id}`);
      await f.poll();
      assert.equal(queued.length, 0);
      assert.match(f.dms.at(-1).body, /未生成/);
      bound = true;
      await f.send(owner, `/科研 记入文档 ${c.id}`);
      assert.equal(queued.length, 1);
      assert.match(queued[0].text, /结果未齐/);
      await f.send(member, `/科研 结果 ${c.id} | 基线 | 81 | base-v2.csv | 修正结果`);
      await f.send(member, `/科研 结果 ${c.id} | 改进 | 83 | other.csv | 通过`);
      const saved = f.cases()[0].data;
      assert.equal(saved.results.length, 3);
      assert.equal(saved.results[1].version, 2);
      await f.send(owner, `/科研 记入文档 ${c.id}`);
      assert.equal(queued.length, 2);
      assert.ok(queued[1].revision > queued[0].revision);
      assert.match(queued[1].text, /已有结果/);
      assert.doesNotMatch(queued[1].text, /已验收/);
    });
test('research cases cannot absorb another project or unscoped group history', async t => {
  const f = fixture(t, {discussionHistory: () => ({root: 'thread', text: '其他项目的资料'})});
  await f.send(student, '按这个做 论文', {chatType: 'group', chat: 'group', rootId: 'thread'});
  assert.equal(f.cases().length, 0);
  assert.doesNotMatch(f.dms.at(-1).body, /其他项目的资料/);
  f.deps.discussionHistory = () => ({text: '其他项目的资料', root: 'thread', project: '别的论文'});
  f.restart();
  await f.send(student, '按这个做 论文', {chatType: 'group', chat: 'group', rootId: 'thread'});
  assert.equal(f.cases().length, 0);
});
