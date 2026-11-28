'use strict';

const {createHash, randomBytes} = require('node:crypto');
const path = require('node:path');
const {menu, guide, summary, render, formatEvidence, makeChecks, firstLine} =
    require('./research-format.cjs');
const isCommand = text => typeof text === 'string' &&
    /^(?:\/科研|退回原因|交证材料|按这个做)(?:\s|$)/u.test(text.trim());
const key = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const person = e => ({openId: e.user, tenant: e.tenant});
const same = (a, b) => !!a && !!b && a.openId === b.openId && a.tenant === b.tenant;
class InputError extends Error {}
function need(condition, message = '该记录不可用，或当前身份没有访问权限。') {
  if (!condition) throw new InputError(message);
}
function args(xs, min, max, usage) {
  need(xs.length >= min && xs.length <= max && xs.every(x => x && x.length <= 2100), '用法　/科研 ' + usage);
}
function minutes(s) {
  const value = Number(s);
  need(/^\d{1,3}$/u.test(s) && value >= 1 && value <= 480, '讨论时间应为 1 到 480 的整数分钟。');
  return value;
}
function arms(text) {
  return [...new Set(
      text.split(/(?:[、，,；;]|\s+vs\.?\s+|\s+对比\s+)/iu).map(s => s.trim()).filter(Boolean))];
}
function recordId() {
  return 'R' + randomBytes(6).toString('hex').toUpperCase();
}
function caseFrom(row) {
  return row && {...row, creator: JSON.parse(row.creator), data: JSON.parse(row.data)};
}
function pages(body) {
  const chunks = [];
  let chunk = '';
  for (const line of body.split('\n')) {
    for (const char of line + '\n') {
      if (chunk.length >= 2400) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += char;
    }
  }
  if (chunk) chunks.push(chunk.trimEnd());
  return chunks;
}

function createResearch(config, deps) {
  const {db, chat} = deps;
  const owner = {openId: config.ownerOpenId, tenant: config.ownerTenant};
  const namespace = key([config.feishu.appId, config.groupId, owner]);
  db.exec(`CREATE TABLE IF NOT EXISTS research_cases (
    ns TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,project TEXT NOT NULL,binding TEXT NOT NULL,
    creator TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(ns,id));
    CREATE INDEX IF NOT EXISTS research_cases_project ON research_cases(ns,project);
    CREATE TABLE IF NOT EXISTS research_seen(ns TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(ns,event));
    CREATE TABLE IF NOT EXISTS research_outbox(ns TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', attempted INTEGER,PRIMARY KEY(ns,id));
    CREATE TABLE IF NOT EXISTS research_cards(ns TEXT NOT NULL,message TEXT NOT NULL,chat TEXT NOT NULL,recipient TEXT NOT NULL,card TEXT NOT NULL, PRIMARY KEY(ns,message));
    CREATE TABLE IF NOT EXISTS research_prompts(ns TEXT NOT NULL,person TEXT NOT NULL,chat TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,item INTEGER NOT NULL,version INTEGER NOT NULL, PRIMARY KEY(ns,person,chat,kind));`);
  if (!db.prepare('PRAGMA table_info(research_cases)').all().some(col => col.name === 'revision'))
    db.exec('ALTER TABLE research_cases ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  const load = id =>
      caseFrom(db.prepare('SELECT * FROM research_cases WHERE ns=? AND id=?').get(namespace, id));
  const rows = project => db.prepare('SELECT * FROM research_cases WHERE ns=? AND project=? ORDER BY rowid')
                              .all(namespace, project)
                              .map(caseFrom);
  const isOwner = p => same(owner, p);
  function scoped(p) {
    if (!p?.openId || !p.tenant) return null;
    try {
      return deps.scope(p);
    } catch {
      return null;
    }
  }
  function binding(scope, project) {
    if (!scope?.projectNames?.includes(project)) return null;
    const root =
        scope.config.projectRoots.find(r => (typeof r === 'string' ? path.basename(r) : r.name) === project);
    if (!root) return null;
    return key(typeof root === 'string' ? [root, null] : [root.path, root.identity || null]);
  }
  const has = (p, c) => !!c && binding(scoped(p), c.project) === c.binding;
  function accessible(p, c) {
    if (!c || !has(p, c) || !has(c.creator, c) || c.data.requester && !has(c.data.requester, c)) return false;
    if (c.kind === 'handover' && c.data.ids.some(id => {
          const src = load(id);
          return !src || !has(src.creator, src);
        }))
      return false;
    return same(p, c.creator) || isOwner(p) || c.kind === 'agenda' || same(p, c.data.member) ||
        same(p, c.data.recipient);
  }
  function requireRecord(p, id, kind) {
    const c = load(id);
    need(accessible(p, c) && (!kind || c.kind === kind));
    return c;
  }
  function create(kind, project, p, data, state) {
    const code = binding(scoped(p), project);
    need(code, '当前身份没有这个项目的资料权限。');
    return {id: recordId(), kind, project, binding: code, creator: p, state, data};
  }
  function insert(c) {
    db.prepare(
          'INSERT INTO research_cases(ns,id,kind,project,binding,creator,state,data) VALUES(?,?,?,?,?,?,?,?)')
        .run(
            namespace, c.id, c.kind, c.project, c.binding, JSON.stringify(c.creator), c.state,
            JSON.stringify(c.data));
  }
  function save(c) {
    db.prepare('UPDATE research_cases SET state=?,data=?,revision=revision+1 WHERE ns=? AND id=?')
        .run(c.state, JSON.stringify(c.data), namespace, c.id);
  }
  function seen(event) {
    return db.prepare('SELECT 1 FROM research_seen WHERE ns=? AND event=?').get(namespace, event);
  }
  function dispatch(event, kind, payload) {
    const id = key([namespace, event, kind, payload.part || 0, payload.to || null]);
    db.prepare('INSERT OR IGNORE INTO research_outbox(ns,id,kind,payload) VALUES(?,?,?,?)')
        .run(namespace, id, kind, JSON.stringify(payload));
  }
  function say(event, to, text, guards = []) {
    const chunks = pages(text);
    chunks.forEach((body, i) => dispatch(event, 'dm', {
                     to,
                     body: (chunks.length > 1 ? `(${i + 1}/${chunks.length})\n` : '') + body,
                     part: i + 1,
                     guards
                   }));
  }
  const guard = (c, ...principals) => ({
    project: c.project,
    binding: c.binding,
    people: [
      c.creator, ...principals, ...(c.data?.requester ? [c.data.requester] : []),
      ...(c.kind === 'handover' ? c.data.ids.map(id => load(id)?.creator).filter(Boolean) : [])
    ]
  });
  function live(guards) {
    return (guards || [])
        .every(g => g.people.every(p => has(p, g)) && (!g.read || accessible(g.read.to, load(g.read.id))));
  }
  function card(event, to, data, guards) {
    if (typeof chat.researchCard !== 'function') return;
    dispatch(event, 'card', {
      to,
      card: {
        ...data,
        _recipientScope: scoped(to)?.fingerprint || '',
        _sourceScope: (data.id === 'research-menu' ? '' : scoped(load(data.id)?.creator)?.fingerprint || '')
      },
      guards
    });
  }
  function showCase(event, to, c) {
    const guards = [{...guard(c, to), read: {id: c.id, to}}], details = render(c, same(c.data.member, to));
    say(event, to, details, guards);
    if (isOwner(to) && c.data.supplements?.length)
      say([event, 'supplements'], to,
          '已交回原审的证据\n' + c.data.supplements.map(x => x.id + '　' + x.text).join('\n'), guards);
    const version = load(c.id)?.revision || 1;
    if (isOwner(to) && ['review', 'submission'].includes(c.kind)) {
      for (let i = 0; i < c.data.checks.length; i += 3) {
        const actions = [], body = [];
        for (const [j, v] of c.data.checks.slice(i, i + 3).entries()) {
          const n = i + j + 1;
          body.push(`${n}. ${v.item} · ${v.state}`);
          actions.push(
              {action: 'research_pass', label: `通过第 ${n} 条`, item: n},
              {action: 'research_return', label: `退回第 ${n} 条`, item: n});
        }
        card(
            [event, 'checks', i], to, {id: c.id, version, title: '逐条审阅', body: body.join('\n'), actions},
            guards);
      }
    }
    if (c.kind === 'supplement' && same(c.data.member, to) && c.state === '待补证')
      card(
          [event, 'supply'], to, {
            id: c.id,
            version,
            title: '私下补交材料',
            body: c.data.title,
            actions: [{action: 'research_view', label: '提交补证材料', item: 1}]
          },
          guards);
  }
  function finish(event, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!seen(event)) {
        fn();
        db.prepare('INSERT INTO research_seen VALUES(?,?)').run(namespace, event);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  let polling;
  async function deliver() {
    const records =
        db.prepare('SELECT * FROM research_outbox WHERE ns=? AND state=\'pending\' ORDER BY rowid LIMIT 200')
            .all(namespace);
    const state = (id, s) =>
        db.prepare('UPDATE research_outbox SET state=? WHERE ns=? AND id=?').run(s, namespace, id);
    const blocked = new Set();
    for (const entry of records) {
      const x = JSON.parse(entry.payload), recipient = JSON.stringify(x.to || entry.id);
      if (blocked.has(recipient)) continue;
      if (!live(x.guards)) {
        state(entry.id, 'scope_changed');
        continue;
      }
      const now = Date.now();
      if (['dm', 'card'].includes(entry.kind) && entry.attempted !== null &&
          now - entry.attempted >= 50 * 60000) {
        state(entry.id, 'check_delivery');
        continue;
      }
      db.prepare('UPDATE research_outbox SET attempted=COALESCE(attempted,?) WHERE ns=? AND id=?')
          .run(now, namespace, entry.id);
      try {
        if (entry.kind === 'dm') {
          if (!await chat.dm(x.to.openId, x.body, entry.id.slice(0, 48))) throw Error('missing receipt');
        } else if (entry.kind === 'card') {
          const receipt = await chat.researchCard(x.to.openId, x.card, entry.id.slice(0, 48));
          if (!receipt?.id || !receipt?.chat) throw Error('missing card receipt');
          db.prepare('INSERT OR REPLACE INTO research_cards VALUES(?,?,?,?,?)')
              .run(namespace, receipt.id, receipt.chat, JSON.stringify(x.to), JSON.stringify(x.card));
        } else if (entry.kind === 'correction') {
          const old = deps.published?.(x.jobId);
          if (!old || old.id !== x.jobId || old.root !== x.oldRoot) {
            state(entry.id, 'stale');
            continue;
          }
          await deps.beginCorrection({...x.args, old});
        } else if (entry.kind === 'record') {
          const current = load(x.args.id);
          if (!current || current.data.docRevision !== x.args.revision) {
            state(entry.id, 'stale');
            continue;
          }
          try {
            await deps.queueRecord(x.args);
          } catch (e) {
            if (/busy|locked/i.test(e.code || e.message || '')) throw e;
            db.exec('BEGIN IMMEDIATE');
            try {
              state(entry.id, 'failed');
              const latest = load(x.args.id);
              if (latest?.data.docRevision === x.args.revision) {
                delete latest.data.docQueued;
                save(latest);
              }
              say([entry.id, 'failed'], owner,
                  '文档预览未生成。请检查原项目的文档绑定及资料权限，再发送「/科研 记入文档 ' + x.args.id +
                      '」。',
                  x.guards);
              db.exec('COMMIT');
            } catch (err) {
              db.exec('ROLLBACK');
              throw err;
            }
            continue;
          }
        } else if (entry.kind === 'evidence') {
          const draft = deps.draftContext?.(x.args.jobId);
          if (!draft || draft.requesterOpenId !== x.requester.openId ||
              draft.requesterTenant !== x.requester.tenant) {
            state(entry.id, 'stale');
            continue;
          }
          const accepted = await deps.evidenceReceived(x.args);
          if (accepted === false) {
            state(entry.id, 'stale');
            say([entry.id, 'closed'], owner, '原审状态已变化。补证材料仍在私聊回执中，请核对后决定是否重新起草。', x.guards);
            continue;
          }
        }
        state(entry.id, 'sent');
      } catch {
        blocked.add(recipient);
      }
    }
  }
  async function poll() {
    if (!polling)
      polling = deliver().finally(() => {
        polling = null;
      });
    await polling;
  }
  function eligibleMember(hint, c) {
    need(typeof deps.resolveMember === 'function', '本机尚未配置成员登记查询。');
    const member = deps.resolveMember(hint);
    need(member?.openId && member.tenant && has(member, c), '请核对成员核验码和该成员当前项目授权。');
    return {openId: member.openId, tenant: member.tenant};
  }
  async function evidence(c, files, items, mode) {
    for (const f of files) {
      const v = f.path;
      need(
          v && !path.isAbsolute(v) && !/^[A-Za-z]:|[\\\x00-\x1f]/u.test(v) &&
              v.split('/').every(part => part && part !== '.' && part !== '..'),
          '请填写项目内的相对文件路径。');
    }
    const original = scoped(c.creator);
    need(binding(original, c.project) === c.binding);
    const analyze = deps.analyze || require('./manuscript-evidence.cjs').analyzeManuscripts;
    let out;
    try {
      out = await analyze(original.config, {mode, files, items}, AbortSignal.timeout(60000));
    } catch {
      throw new InputError('稿件核对未完成，请检查项目权限、相对路径和文件后重试。');
    }
    need(
        original.fingerprint === scoped(c.creator)?.fingerprint && has(c.creator, c),
        '分析期间项目授权已变化，请重新提交。');
    return formatEvidence(out);
  }
  function sourceGuard(project, p) {
    const b = binding(scoped(p), project);
    need(b, '当前身份没有这个项目的资料权限。');
    return {project, binding: b, people: [p]};
  }
  function handoverText(project, p) {
    const records = rows(project).filter(
        c => accessible(p, c) && ['review', 'experiment', 'agenda', 'submission'].includes(c.kind));
    const line = c => {
      let context = '';
      if (c.kind === 'experiment') {
        const r = c.data.results.at(-1);
        context = r ? `${r.conclusion}；证据 ${r.source}` : `待完成判据 ${c.data.criteria}`;
      } else if (c.kind === 'agenda')
        context = c.data.decision || c.data.options;
      else
        context = (c.data.checks.filter(x => x.state !== '已通过').map(x => x.item).slice(0, 3).join('、') ||
                   '各项已确认') +
            '；文件 ' + c.data.files.map(f => f.path).join('、');
      return summary(c) + '\n  ' + firstLine(context);
    };
    const closed = new Set(['已确认', '已验收', '已决定']);
    return {
      ids: records.map(c => c.id),
      text: [
        '已确认的决定和结果', ...records.filter(c => closed.has(c.state)).map(line), '待交接事项',
        ...records.filter(c => !closed.has(c.state)).map(line)
      ].join('\n')
    };
  }
  function respond(m, text, guards = []) {
    say(m.id, person(m), text, guards);
  }
  async function plan(m, cmd, xs) {
    const p = person(m), event = m.id;
    const show = c => showCase(event, p, c);
    if (!cmd || cmd === '帮助' || cmd === '菜单')
      return () => {
        if (!chat.researchCard) return respond(m, menu);
        card(
            event, p, {
              id: 'research-menu',
              version: 1,
              title: '科研工作台',
              body: menu,
              actions: ['复审', '补证', '实验', '议程', '核稿', '更正', '交接'].map(
                  (label, i) => ({label, item: i + 1, action: 'research_menu'}))
            },
            []);
      };
    if (/^[1-7]$/u.test(cmd)) return () => respond(m, guide(Number(cmd) - 1));
    if (cmd === '我的')
      return () => {
        const records = db.prepare('SELECT * FROM research_cases WHERE ns=? ORDER BY rowid DESC')
                            .all(namespace)
                            .map(caseFrom)
                            .filter(c => accessible(p, c));
        if (!records.length) return respond(m, '暂无可查看的科研记录。');
        const groups = new Map();
        for (const c of records) {
          if (!groups.has(c.project)) groups.set(c.project, []);
          groups.get(c.project).push(c);
        }
        for (const [project, items] of groups)
          say([event, project], p, '我的科研记录 · ' + project + '\n' + items.map(summary).join('\n'),
              items.map(c => guard(c, p)));
      };
    if (cmd === '查看') {
      args(xs, 1, 1, '查看 编号');
      return () => show(requireRecord(p, xs[0]));
    }
    if (cmd === '复审' || cmd === '核稿') {
      const review = cmd === '复审';
      args(xs, review ? 4 : 3, review ? 15 : 9, guide(review ? 0 : 4).split('\n')[0].replace('/科研 ', ''));
      const [project, ...parts] = xs;
      const custom = review ? [] : parts.filter(v => v.startsWith('核对项='));
      need(custom.length <= 1, '最多设置一组核对项。');
      const rest = parts.filter(v => !custom.includes(v));
      need(rest.length >= 2 && (review || rest.length <= 4), '请提交 2 到 4 份不同稿件。');
      const files = review ? rest.slice(0, 2).map((v, i) => ({project, path: v, role: i ? '新稿' : '旧稿'})) :
                             rest.map((v, i) => {
                               const eq = v.indexOf('=');
                               return {
                                 project,
                                 path: eq > 0 ? v.slice(eq + 1).trim() : v,
                                 role: eq > 0 ? v.slice(0, eq).trim() : `文件${i + 1}`
                               };
                             });
      need(new Set(files.map(f => f.path)).size === files.length, '请指定不同的文件路径。');
      const items = review ? rest.slice(2) :
                             (custom[0]?.slice(4).split(/[、，,]/u).map(v => v.trim()).filter(Boolean) ||
                              ['标题', '作者', '数据集数量', '主要指标', '补充材料编号']);
      need(items.length <= 12, '每次最多核对 12 项。');
      need(items.every(item=>item.length<=480),'每条核对意见最多 480 字符。');
      const c = create(review ? 'review' : 'submission', project, p, {files}, '待审');
      const report = await evidence(c, files, items, review ? 'review' : 'consistency');
      c.data.report = report;
      c.data.checks = makeChecks(items, report);
      return () => {
        need(has(c.creator, c));
        insert(c);
        show(c);
        if (!isOwner(p) && has(owner, c)) showCase(event, owner, c);
      };
    }
    if (cmd === '通过' || cmd === '退回') {
      args(xs, cmd === '通过' ? 2 : 3, 3, cmd + ' 编号 | 第几条' + (cmd === '退回' ? ' | 原因' : ''));
      return () => {
        const c = requireRecord(p, xs[0]);
        need(isOwner(p) && ['review', 'submission'].includes(c.kind), '此操作仅供原审核人使用。');
        const index = Number(xs[1]) - 1;
        need(
            Number.isInteger(index) && index >= 0 && index < c.data.checks.length,
            '请输入清单中的条目序号。');
        const check = c.data.checks[index];
        check.state = cmd === '通过' ? '已通过' : '已退回';
        check.reason = xs[2] || '';
        c.state = c.data.checks.every(item => item.state === '已通过') ? '已确认' :
            c.data.checks.some(item => item.state === '已退回')        ? '待修改' :
                                                                         '待审';
        save(c);
        show(c);
        if (!same(c.creator, p)) say(event, c.creator, render(c), [guard(c, c.creator)]);
      };
    }
    if (cmd === '重提') {
      args(xs, 2, 2, '重提 复审编号 | 修订后的新稿路径');
      const c = requireRecord(p, xs[0], 'review');
      need(c.data.checks.some(x => x.state === '已退回'), '仅退回待修改的复审可重提。');
      const previous = JSON.stringify(c.data), files = [c.data.files[0], {...c.data.files[1], path: xs[1]}];
      need(files[0].path !== files[1].path, '请分别指定旧稿与新稿。');
      const report = await evidence(c, files, c.data.checks.map(x => x.item), 'review');
      return () => {
        const current = requireRecord(p, c.id, 'review');
        need(previous === JSON.stringify(current.data), '记录已更新，请重新打开再操作。');
        const d = current.data;
        d.previous ||= [];
        d.previous.push({files: d.files, checks: d.checks, report: d.report});
        d.files = files;
        d.checks = makeChecks(d.checks.map(x => x.item), report);
        d.report = report;
        current.state = '待审';
        save(current);
        show(current);
        if (!isOwner(p) && has(owner, current)) showCase(event, owner, current);
      };
    }
    if (cmd === '补证') {
      args(xs, 4, 4, '补证 原稿或复审编号 | 项目 | 成员核验码 | 要补什么');
      return () => {
        need(isOwner(p), '仅原审核人可指定补证成员。');
        const [target, project, hint, title] = xs,
                                      c = create('supplement', project, p, {target, title}, '待补证');
        const member = eligibleMember(hint, c);
        c.data.member = member;
        const targetCase = load(target);
        let original;
        if (targetCase) {
          need(
              ['review', 'submission'].includes(targetCase.kind) && accessible(p, targetCase) &&
              targetCase.project === project);
          original = targetCase.creator;
        } else {
          const draft = deps.draftContext?.(target);
          need(draft && typeof deps.evidenceReceived === 'function');
          need(!draft.status || ['review','editing','needs_text','access_changed'].includes(draft.status), '原审稿已结束，无法新建补证请求。');
          need(!draft.projects?.length || draft.projects.includes(project), '请选择原审所用的项目。');
          if (draft.reviewerOpenId)
            need(same(p, {openId: draft.reviewerOpenId, tenant: draft.reviewerTenant}));
          original = {openId: draft.requesterOpenId, tenant: draft.requesterTenant};
          c.data.external = true;
        }
        need(has(original, c));
        c.data.requester = original;
        insert(c);
        showCase(event, member, c);
        if (!same(p, member))
          respond(m, '已建立补证任务 ' + c.id + '，交回后会通知你。', [guard(c, p, original)]);
      };
    }
    if (cmd === '交证') {
      args(xs, 2, 2, '交证 补证编号 | 项目内资料位置和说明');
      return () => {
        need(m.chatType === 'p2p', '请在与机器人的私聊中交证。');
        const c = requireRecord(p, xs[0], 'supplement');
        need(same(c.data.member, p) && c.state === '待补证' && has(c.data.requester, c));
        c.data.answer = xs[1];
        c.state = '已交回';
        save(c);
        const g = guard(c, p, c.data.requester);
        if (c.data.external) {
          dispatch(event, 'evidence', {
            requester: c.data.requester,
            args: {jobId: c.data.target, text: xs[1], eventId: event},
            guards: [g]
          });
        } else {
          const parent = requireRecord(c.creator, c.data.target);
          parent.data.supplements ||= [];
          parent.data.supplements.push({id: c.id, text: xs[1]});
          save(parent);
        }
        say(event, c.creator, render(c), [g]);
        if (!same(p, c.creator)) respond(m, '已交回原审核人，补证编号 ' + c.id, [g]);
      };
    }
    if (cmd === '实验') {
      args(
          xs, 5, 6,
          '实验 项目 | 实验问题 | 对照与配置（用顿号隔开） | 指标和判定条件 | 预计耗时 | 负责人（可省略）');
      const [project, title, design, criteria, estimate, lead = '提交人'] = xs;
      return () => {
        const c = create(
            'experiment', project, p,
            {title, design, arms: arms(design), criteria, estimate, lead, results: []}, '待确认实验');
        if (/^[0-9a-f]{4}-[0-9a-f]{4}$/iu.test(lead)) {
          need(isOwner(p), '请由原审核人用「/科研 指定负责人 编号 | 核验码」指派其他成员。');
          c.data.member = eligibleMember(lead, c);
        }
        insert(c);
        show(c);
        if (c.data.member && !same(c.data.member, p)) showCase(event, c.data.member, c);
      };
    }
    if (cmd === '按这个做') {
      args(xs, 0, 2, '按这个做 项目 | 实验问题（可省略）');
      const history = await deps.discussionHistory?.(m, xs[0]);
      const context = typeof history === 'string' ? history : history?.text;
      need(context, '请在已有确认答复的原讨论下 @ 机器人。也可以私聊用「/科研 实验」填写实验单。');
      const project = xs[0] || history?.project ||
          (scoped(p)?.projectNames.length === 1 ? scoped(p).projectNames[0] : null);
      need(project, '请在命令后指定项目。');
      need(
          history?.project && history.project === project,
          '未能核实单一项目来源，请在已确认的同项目回复下指定项目再试。');
      const rootsnap = sourceGuard(project, p);
      const origin = history?.root || m.rootId || m.parentId || m.id;
      const field = label =>
          String(context)
              .match(new RegExp('(?:^|[\\n。；])\\s*(?:' + label + ')[：:]\\s*([^\\n。；]+)', 'u'))
              ?.[1]
              ?.trim()
              .slice(0, 350) ||
          '待填';
      const title = xs[1] || field('实验问题|问题|实验目的'), design = field('对照|对照组|实验组'),
            criteria = field('判据|指标|指标与判据'), estimate = field('预计耗时|耗时'),
            lead = field('负责人');
      return () => {
        need(live([rootsnap]));
        const c = create(
            'experiment', project, p, {
              title,
              design,
              arms: arms(design),
              criteria,
              estimate,
              lead,
              origin,
              context: String(context).slice(0, 1800),
              results: []
            },
            '待确认实验');
        insert(c);
        show(c);
      };
    }
    if (cmd === '修改实验') {
      args(xs, 3, 3, '修改实验 编号 | 问题/对照/指标/耗时/负责人 | 新值');
      return () => {
        const c = requireRecord(p, xs[0], 'experiment');
        need(c.state === '待确认实验', '仅待确认实验可修改方案。');
        const field =
            {问题: 'title', 对照: 'design', 指标: 'criteria', 耗时: 'estimate', 负责人: 'lead'}[xs[1]];
        need(field, '请选择问题、对照、指标、耗时或负责人。');
        if (field === 'lead' && /^[0-9a-f]{4}-[0-9a-f]{4}$/iu.test(xs[2])) {
          need(isOwner(p), '请由原审核人指定负责人。');
          c.data.member = eligibleMember(xs[2], c);
        } else if (field === 'lead' && c.data.member) {
          need(isOwner(p), '已绑定的负责人须由原审核人修改。');
          delete c.data.member;
        }
        c.data[field] = xs[2];
        if (field === 'design') c.data.arms = arms(xs[2]);
        save(c);
        show(c);
        if (c.data.member && !same(c.data.member, p)) showCase(event, c.data.member, c);
      };
    }
    if (cmd === '指定负责人') {
      args(xs, 2, 2, '指定负责人 实验编号 | 成员核验码');
      return () => {
        const c = requireRecord(p, xs[0], 'experiment');
        need(
            isOwner(p) && !['已验收', '已有结果'].includes(c.state),
            '请由原审核人指定尚未完成的实验负责人。');
        const member = eligibleMember(xs[1], c);
        c.data.member = member;
        c.data.lead = xs[1];
        save(c);
        show(c);
        if (!same(member, p)) showCase(event, member, c);
      };
    }
    if (cmd === '确认实验') {
      args(xs, 1, 1, '确认实验 编号');
      return () => {
        const c = requireRecord(p, xs[0], 'experiment');
        need(c.state === '待确认实验', '该实验已确认。');
        need(
            [c.data.title, c.data.design, c.data.criteria, c.data.lead].every(x => x && x !== '待填'),
            '请用「/科研 修改实验 编号 | 字段 | 新值」补全问题、对照、指标及负责人。');
        c.state = '待回填';
        save(c);
        show(c);
      };
    }
    if (cmd === '结果') {
      args(xs, 4, 5, '结果 编号 | 对照名 | 实测结果 | 证据位置 | 结论');
      return () => {
        const c = requireRecord(p, xs[0], 'experiment');
        need(c.state !== '待确认实验' && c.state !== '已验收', '请先确认方案，已验收的实验保持冻结。');
        const [value, source, conclusion] = xs.slice(-3);
        const arms = c.data.arms || [];
        const arm = xs.length === 5 ? xs[1] : arms.length === 1 ? arms[0] : null;
        need(arm && arms.includes(arm), '请从本实验的对照中选择一项：' + arms.join('、'));
        const last = c.data.results.findLast(r => r.arm === arm);
        if (last && last.value === value && last.source === source && last.conclusion === conclusion)
          return respond(m, '此对照的同一份结果已记录。', [guard(c, p)]);
        c.data.results.push({arm, value, source, conclusion, version: (last?.version || (last ? 1 : 0)) + 1});
        c.state = arms.every(a => c.data.results.some(r => r.arm === a)) ? '已有结果' : '结果未齐';
        save(c);
        show(c);
      };
    }
    if (cmd === '验收实验') {
      args(xs, 2, 2, '验收实验 编号 | 审核结论');
      return () => {
        const c = requireRecord(p, xs[0], 'experiment');
        need(isOwner(p) && c.state === '已有结果', '请先回填全部对照，由原审核人验收。');
        c.state = '已验收';
        c.data.acceptance = xs[1];
        save(c);
        show(c);
      };
    }
    if (cmd === '记入文档') {
      args(xs, 1, 1, '记入文档 记录编号');
      return () => {
        need(isOwner(p) && typeof deps.queueRecord === 'function', '此操作需要原审核人及本项目的文档连接。');
        const c = requireRecord(p, xs[0]);
        need(
            (['experiment', 'agenda'].includes(c.kind) &&
             ['已验收', '已有结果', '结果未齐', '已决定'].includes(c.state)) ||
                (['review', 'submission'].includes(c.kind) && c.state === '已确认'),
            '请先回填实验结果、记录组会决定或逐条确认稿件。');
        const body = ['review', 'submission'].includes(c.kind) ?
            [
              summary(c), ...c.data.files.map(f => f.role + '　' + f.path),
              ...c.data.checks.map(
                  (x, i) => `${i + 1}. ${x.item} · ${x.state}${x.reason ? ' · ' + x.reason : ''}`),
              ...c.data.report.sources.map(s => s.split('\n')[0])
            ].join('\n') :
            render(c);
        need(body.length <= 5000, '本条文档预览超过 5000 字符，请缩短记录后再写入。');
        const version = key(body).slice(0, 10);
        need(c.data.docQueued !== version, '该版本的写入预览已经排队。');
        c.data.docQueued = version;
        c.data.docRevision = (c.data.docRevision || 0) + 1;
        save(c);
        dispatch(event, 'record', {
          args: {
            id: c.id,
            revision: c.data.docRevision,
            project: c.project,
            text: body,
            principal: c.creator,
            eventId: event
          },
          guards: [guard(c, p)]
        });
        respond(m, '已申请写入预览，请核对接下来私聊卡中的原项目文档与正文，再确认写入。', [guard(c, p)]);
      };
    }
    if (cmd === '议题') {
      args(xs, 4, 5, '议题 项目 | 要决定的问题 | 方案或材料 | 分钟 | 阻塞（可省略）');
      const [project, title, options, time, priority = '常规'] = xs;
      need(['常规', '阻塞'].includes(priority), '优先级可填阻塞或常规。');
      return () => {
        const c = create(
            'agenda', project, p, {title, options, minutes: minutes(time), blocked: priority === '阻塞'},
            '待讨论');
        insert(c);
        show(c);
      };
    }
    if (cmd === '议程') {
      args(xs, 1, 2, '议程 项目 | 总分钟');
      const [project] = xs, limit = xs.length === 2 ? minutes(xs[1]) : 60;
      return () => {
        const g = sourceGuard(project, p);
        const agenda = rows(project)
                           .filter(c => c.kind === 'agenda' && c.state === '待讨论' && accessible(p, c))
                           .sort((a, b) => Number(b.data.blocked) - Number(a.data.blocked));
        let used = 0;
        const lines = [], later = [];
        for (const c of agenda) {
          if (used + c.data.minutes > limit) {
            later.push(c);
            continue;
          }
          lines.push(`${used}–${used + c.data.minutes} 分钟　${summary(c)}\n　${c.data.options}`);
          used += c.data.minutes;
        }
        respond(
            m,
            [
              `${project} · 组会议程（已排 ${used}/${limit} 分钟）`, ...lines,
              ...(later.length ? ['另约讨论', ...later.map(summary)] : []),
              !agenda.length && '还没有待讨论议题。'
            ].filter(Boolean)
                .join('\n'),
            [g, ...agenda.map(c => guard(c, p))]);
      };
    }
    if (cmd === '决定') {
      args(xs, 2, 2, '决定 议题编号 | 决定、负责人及下一步');
      return () => {
        const c = requireRecord(p, xs[0], 'agenda');
        need(isOwner(p) || same(c.creator, p));
        c.data.decision = xs[1];
        c.state = '已决定';
        save(c);
        show(c);
      };
    }
    if (cmd === '交接') {
      args(xs, 1, 2, '交接 项目 | 交接说明');
      return () => {
        const [project, note = ''] = xs;
        sourceGuard(project, p);
        const pack = handoverText(project, p), c = create('handover', project, p, {note, ...pack}, '待交接');
        insert(c);
        show(c);
      };
    }
    if (cmd === '交接给') {
      args(xs, 2, 2, '交接给 交接编号 | 接收人核验码');
      return () => {
        const c = requireRecord(p, xs[0], 'handover');
        need(isOwner(p) && c.state === '待交接', '仅审核人可把待交接的摘要交给指定成员。');
        const recipient = eligibleMember(xs[1], c);
        const sources = c.data.ids.map(load);
        need(sources.every(x => accessible(c.creator, x)), '源记录授权已变化，请重新生成交接包。');
        c.data.recipient = recipient;
        c.state = '已交接';
        save(c);
        const guards = [guard(c, recipient), ...sources.map(x => guard(x, recipient))];
        say(event, recipient, render(c), guards);
        if (!same(p, recipient)) respond(m, '已安排私聊投递交接包 ' + c.id, guards);
      };
    }
    if (cmd === '更正') {
      args(xs, 3, 3, '更正 已发答复编号 | 建议新表述 | 原因与依据');
      need(deps.published && deps.beginCorrection, '本机当前无法查询已发送的答复。');
      const id =
          xs[0] === '本条' ? (m.parent || m.parentId || m.parentMessageId || m.root || m.rootId) : xs[0];
      const old = id && deps.published(id);
      need(old && (!old.groupId || old.groupId === config.groupId));
      const requester = {openId: old.requesterOpenId, tenant: old.requesterTenant};
      need(isOwner(p) || same(requester, p));
      const value =
          `请对原答复起草更正，并注明更正原因。\n原问题　${String(old.question).slice(0, 420)}\n原答复编号　${
              old.id}\n建议新表述　${xs[1]}\n原因与依据　${xs[2]}`;
      need(value.length <= 1800, '更正正文和依据过长，请缩短后重新提交。');
      return () => {
        const latest = deps.published(old.id);
        need(latest && latest.root === old.root && latest.body === old.body);
        dispatch(event, 'correction', {
          jobId: old.id,
          oldRoot: old.root,
          args: {
            eventId: event,
            jobId: old.id,
            rootMessage: old.root,
            requesterOpenId: requester.openId,
            requesterTenant: requester.tenant,
            question: value,
            text: xs[1],
            message: {id: event, user: p.openId, tenant: p.tenant, chat: m.chat, chatType: m.chatType}
          }
        });
        respond(m, '已登记与原答复关联的更正申请，审核通过后会沿原回复渠道发送。');
      };
    }
    throw new InputError('未识别该科研操作。\n' + menu);
  }
  async function onMessage(m, text = m.text) {
    if (!isCommand(text)) return false;
    if (m.senderType !== 'user' || !m.id || !m.user || !m.tenant || !m.chat ||
        !(m.chatType === 'p2p' || m.chatType === 'group' && m.chat === config.groupId))
      return true;
    if (seen(m.id)) {
      await poll();
      return true;
    }
    try {
      let raw = text.trim().replace(/^\/科研\s*/u, '');
      const short = /^(退回原因|交证材料)\s+([\s\S]+)$/u.exec(raw);
      if (short) {
        need(m.chatType === 'p2p', '请在原私聊提交。');
        const prompt =
            db.prepare('SELECT * FROM research_prompts WHERE ns=? AND person=? AND chat=? AND kind=?')
                .get(namespace, JSON.stringify(person(m)), m.chat, short[1]);
        need(prompt && load(prompt.id)?.revision === prompt.version, '请先在最新卡片选择操作。');
        const cmd = short[1] === '退回原因' ? '退回' : '交证';
        const fields = short[1] === '退回原因' ? [prompt.id, String(prompt.item), short[2].trim()] :
                                                 [prompt.id, short[2].trim()];
        const work = await plan(m, cmd, fields);
        finish(m.id, () => {
          need(load(prompt.id)?.revision === prompt.version, '卡片已更新，请打开最新版。');
          work();
          db.prepare('DELETE FROM research_prompts WHERE ns=? AND person=? AND chat=? AND kind=?')
              .run(namespace, JSON.stringify(person(m)), m.chat, short[1]);
        });
        await poll();
        return true;
      }
      need(raw.length <= 12000, '单次命令过长，请分项提交。');
      const match = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(raw);
      const cmd = match?.[1] || '', xs = match?.[2]?.split(/[|｜]/u).map(s => s.trim()) || [];
      const work = await plan(m, cmd, xs);
      finish(m.id, work);
    } catch (e) {
      if (!(e instanceof InputError)) throw e;
      finish(m.id, () => respond(m, e.message));
    }
    await poll();
    return true;
  }
  async function onAction(e) {
    if (e.scope !== 'research') return;
    const actor = person(e),
          entry =
              db.prepare('SELECT * FROM research_cards WHERE ns=? AND message=?').get(namespace, e.message);
    try {
      need(
          entry && entry.chat === e.chat && same(actor, JSON.parse(entry.recipient)),
          '请在自己的原私聊卡片操作。');
      const {id, version, actions} = JSON.parse(entry.card);
      need(
          id === e.id && version === e.version &&
              actions.some(a => a.action === e.action && a.item === e.item),
          '卡片操作已失效。');
      const event = key(['research-action', e.message, e.action, e.item, e.version]);
      const synthetic = {...e, id: event, chatType: 'p2p', senderType: 'user'};
      if (seen(event)) {
        await poll();
        return '已处理';
      }
      const c = id === 'research-menu' ? null : requireRecord(actor, id);
      if (c) {
        const frozen = JSON.parse(entry.card);
        need(
            c.revision === version && frozen._recipientScope === scoped(actor)?.fingerprint &&
                frozen._sourceScope === scoped(c.creator)?.fingerprint,
            '卡片已更新，请从「/科研 我的」打开最新记录。');
      }
      if (e.action === 'research_menu') {
        finish(event, () => respond(synthetic, guide(e.item - 1)));
      } else if (e.action === 'research_pass') {
        const work = await plan(synthetic, '通过', [id, String(e.item)]);
        finish(event, () => {
          need(load(id)?.revision === version, '卡片已更新。');
          work();
        });
      } else if (e.action === 'research_view' || e.action === 'research_return') {
        const reason = e.action === 'research_return', kind = reason ? '退回原因' : '交证材料';
        need(
            c &&
            (reason ? isOwner(actor) && ['review', 'submission'].includes(c.kind) :
                      c.kind === 'supplement' && same(actor, c.data.member)));
        finish(event, () => {
          db.prepare('INSERT OR REPLACE INTO research_prompts VALUES(?,?,?,?,?,?,?)')
              .run(namespace, JSON.stringify(actor), e.chat, kind, id, e.item, version);
          respond(
              synthetic,
              `请在当前私聊回复「${kind} ……」，将提交到 ${id}${reason ? ' 第 ' + e.item + ' 条' : ''}。`,
              [guard(c, actor)]);
        });
      } else
        return '未知操作';
      await poll();
      return '已处理，请查看私聊';
    } catch (error) {
      if (error instanceof InputError) return error.message;
      throw error;
    }
  }
  return {isCommand, onMessage, onAction, poll};
}
module.exports = {
  createResearch,
  isCommand
};
