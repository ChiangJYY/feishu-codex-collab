'use strict';
const { DatabaseSync } = require('node:sqlite');
const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const http = require('node:http');

const hash = s => createHash('sha256').update(s).digest();
const key = (...parts) => hash(JSON.stringify(parts)).toString('hex').slice(0, 32);
const validText = (s, max) => typeof s === 'string' && s.trim().length > 0 && !/<at\b/iu.test(s) && s.length <= max;
function problem(status, message) { return Object.assign(new Error(message), {status}); }

class Host {
  constructor(c, channel, clock = Date.now) {
    this.c = c;
    this.channel = channel;
    this.clock = clock;
    this.busy = new Set();
    this.db = new DatabaseSync(c.db);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY, origin TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, pchat TEXT,
        participants TEXT NOT NULL, question TEXT NOT NULL, groupId TEXT NOT NULL, groupName TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, card TEXT, root TEXT, attempted INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, topic TEXT REFERENCES topics(id), alias TEXT NOT NULL, state TEXT NOT NULL,
        version INTEGER, body TEXT, attempted INTEGER, sent TEXT, UNIQUE(topic,alias));
      CREATE INDEX IF NOT EXISTS jobs_alias_state ON jobs(alias,state);
      CREATE TABLE IF NOT EXISTS edits (origin TEXT PRIMARY KEY);
    `);
    if (!this.db.prepare('PRAGMA table_info(topics)').all().some(f=>f.name==='requesterTenant')) {
      this.db.exec("ALTER TABLE topics ADD COLUMN requesterTenant TEXT NOT NULL DEFAULT ''");
    }
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const v = fn(); this.db.exec('COMMIT'); return v; }
    catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  topic(id) { return this.db.prepare('SELECT * FROM topics WHERE id=?').get(id); }
  split(text) {
    const m = /^\/讨论\s+(\S+)\s+([\s\S]+)$/u.exec(text.trim());
    if (!m) return null;
    const aliases = [...new Set(m[1].split(/[,，、]/))];
    if (aliases.some(a => !this.c.workers.some(w => w.alias === a)) || !validText(m[2], 1800)) return null;
    return {aliases, question:m[2].trim()};
  }
  activate(t, root) {
    this.db.prepare("UPDATE topics SET root=?,status='active' WHERE id=?").run(root,t.id);
    const add = this.db.prepare("INSERT OR IGNORE INTO jobs(id,topic,alias,state) VALUES(?,?,?,'open')");
    for (const alias of JSON.parse(t.participants)) add.run(randomUUID(),t.id,alias);
  }
  openGroupQuestion(m,aliases,question) {
    if (m.senderType!=='user' || m.chatType!=='group' || m.chat!==this.c.groupId ||
        !m.id || !m.user || !validText(question,1800) || !aliases.length ||
        aliases.some(a=>!this.c.workers.some(w=>w.alias===a))) return;
    this.tx(()=>{
      const id = key('topic',m.id).slice(0,16);
      const inserted = this.db.prepare("INSERT OR IGNORE INTO topics(id,origin,owner,requesterTenant,participants,question,groupId,groupName,status) VALUES(?,?,?,?,?,?,?,?,'active')").run(id,m.id,m.user,m.tenant || '',JSON.stringify(aliases),question,this.c.groupId,this.c.groupName).changes;
      if (inserted) this.activate(this.topic(id),m.id);
    });
  }
  async onMessage(m) {
    if (m.senderType !== 'user' || !this.c.organizers.includes(m.user) || !m.id || !m.chat) return;
    const privateChat = m.chatType === 'p2p';
    if (!privateChat && (m.chatType !== 'group' || m.chat !== this.c.groupId)) return;
    const incoming = m.text.trim();
    const edit = /^\/改问题\s+(\S+)\s+([\s\S]+)$/u.exec(incoming);
    if (privateChat && edit && validText(edit[2],1800)) {
      this.tx(() => {
        const first = this.db.prepare('INSERT OR IGNORE INTO edits VALUES(?)').run(m.id).changes;
        if (first) this.db.prepare("UPDATE topics SET question=?,version=version+1,card=NULL,status='preview' WHERE id=? AND owner=? AND pchat=? AND status IN ('preview','review','edit')").run(edit[2].trim(),edit[1],m.user,m.chat);
      });
      await this.flush(); return;
    }
    if (!/^\/讨论(?:\s|$)/u.test(incoming)) return;
    const spec = this.split(incoming);
    if (!spec) {
      await this.channel.dm(m.user,'用法：/讨论 姓名1,姓名2 问题。可选：'+this.c.workers.map(w=>w.alias).join('、')+'。问题最多 1800 字符。',key('help',m.id)); return;
    }
    if (!privateChat) { this.openGroupQuestion(m,spec.aliases,spec.question); return; }
    this.tx(() => {
      const id = key('topic',m.id).slice(0,16);
      const created = this.db.prepare('INSERT OR IGNORE INTO topics(id,origin,owner,pchat,participants,question,groupId,groupName,status) VALUES(?,?,?,?,?,?,?,?,?)').run(id,m.id,m.user,privateChat?m.chat:null,JSON.stringify(spec.aliases),spec.question,this.c.groupId,this.c.groupName,privateChat?'preview':'active').changes;
      if (created && !privateChat) this.activate(this.topic(id),m.id);
    });
    await this.flush();
  }
  async onAction(a) {
    const t = this.topic(a.id);
    if (!t || !this.c.organizers.includes(a.user) || t.status!=='review' || t.owner!==a.user || t.pchat!==a.chat || t.card!==a.message || t.version!==a.version) return;
    if (!['send','edit','discard'].includes(a.action)) return;
    const status = {send:'approved',edit:'edit',discard:'discarded'}[a.action];
    this.db.prepare('UPDATE topics SET status=? WHERE id=?').run(status,t.id);
    if (status==='edit') await this.channel.dm(t.owner,'请在本私聊发送：/改问题 '+t.id+' 新的完整问题');
    await this.flush();
  }
  listLocal(alias) {
    // Open IDs are scoped to the receiving Feishu app. Never export local
    // identities to workers that trust a different Feishu app.
    return this.db.prepare("SELECT j.id,t.groupName AS 'group',t.question,t.owner AS requesterOpenId,t.requesterTenant FROM jobs j JOIN topics t ON t.id=j.topic WHERE j.alias=? AND j.state='open' ORDER BY j.rowid").all(alias);
  }
  list(alias) {
    return this.db.prepare("SELECT j.id,t.groupName AS 'group',t.question FROM jobs j JOIN topics t ON t.id=j.topic WHERE j.alias=? AND j.state='open' ORDER BY j.rowid").all(alias);
  }
  decide(alias,id,action,data) {
    const j = this.db.prepare('SELECT * FROM jobs WHERE id=? AND alias=?').get(id,alias);
    if (!j) throw problem(404,'unknown job');
    if (action==='discard') {
      if (!['open','discarded'].includes(j.state)) throw problem(409,'already decided');
      this.db.prepare("UPDATE jobs SET state='discarded' WHERE id=?").run(id);
      return {status:'discarded'};
    }
    if (!Number.isSafeInteger(data?.version) || data.version<1 || !validText(data?.body,3500)) throw problem(400,'invalid approval');
    if (j.state !== 'open') {
      if (j.version === data.version && j.body === data.body) return {status:j.state};
      throw problem(409,'conflicting approval');
    }
    this.db.prepare("UPDATE jobs SET state='approved',version=?,body=? WHERE id=?").run(data.version,data.body,id);
    return {status:'approved'};
  }
  // Feishu deduplicates a send UUID for one hour. Stop automatic replay well before that.
  async deliver(kind,id,fn) {
    const token=kind+id;
    if (this.busy.has(token)) return;
    this.busy.add(token);
    try { await fn(); }
    catch { console.error('Delivery pending',kind,id); }
    finally { this.busy.delete(token); }
  }
  canRetry(table,col,row) {
    if (row.attempted!==null && this.clock()-row.attempted>=50*60*1000) {
      this.db.prepare(`UPDATE ${table} SET ${col}='check_delivery' WHERE id=?`).run(row.id);
      return false;
    }
    this.db.prepare(`UPDATE ${table} SET attempted=COALESCE(attempted,?) WHERE id=?`).run(this.clock(),row.id);
    return true;
  }
  async flush() {
    for (const t of this.db.prepare("SELECT * FROM topics WHERE status IN ('preview','approved')").all()) {
      await this.deliver('topic',t.id,async()=>{
        const fresh = this.topic(t.id);
        if (fresh.status!==t.status || fresh.version!==t.version) return;
        const names = JSON.parse(t.participants).join('、');
        if (t.status==='preview') {
          const card = await this.channel.review(t.owner,{id:t.id,version:t.version,group:t.groupName,question:'征询 '+names,body:t.question,title:'确认发起讨论',sendLabel:'发起讨论'},key('preview',t.id,t.version));
          if (!card) throw Error('missing card receipt');
          this.db.prepare("UPDATE topics SET card=?,status='review' WHERE id=? AND version=? AND status='preview'").run(card,t.id,t.version);
          return;
        }
        if (!this.canRetry('topics','status',t)) return;
        const root = await this.channel.post(t.groupId,'征询 '+names+'\n'+t.question,key('post',t.id,t.version));
        if (!root) throw Error('missing message receipt');
        this.tx(()=>this.activate(t,root));
      });
    }
    for (const j of this.db.prepare("SELECT j.*, t.root FROM jobs j JOIN topics t ON t.id=j.topic WHERE j.state='approved'").all()) {
      await this.deliver('job',j.id,async()=>{
        const fresh = this.db.prepare("SELECT * FROM jobs WHERE id=? AND state='approved'").get(j.id);
        if (!fresh) return;
        if (this.allowPublish && !this.allowPublish(fresh)) {
          // A previous attempt without a receipt could have reached Feishu.
          // Do not publish another version until delivery has been reconciled.
          this.db.prepare("UPDATE jobs SET state=? WHERE id=? AND state='approved'").run(fresh.attempted===null?'open':'check_delivery',fresh.id);
          return;
        }
        if (!this.canRetry('jobs','state',fresh)) return;
        const receipt = await this.channel.reply(j.root,fresh.alias+'已确认\n'+fresh.body,key('publish',fresh.id,fresh.version));
        if (!receipt) throw Error('missing message receipt');
        this.db.prepare("UPDATE jobs SET state='published',sent=? WHERE id=?").run(receipt,j.id);
      });
    }
  }
}

function createRelay(host, credentials) {
  const aliases = credentials.map(({alias,token})=>({alias,digest:hash(token)}));
  return http.createServer(async(req,res)=>{
    const send = (status,obj) => {res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(obj));};
    try {
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
      const owner = bearer && aliases.find(w => timingSafeEqual(w.digest,hash(bearer[1])));
      if (!owner) throw problem(401,'authentication required');
      if (req.method==='GET' && req.url==='/v1/jobs') return send(200,{jobs:host.list(owner.alias)});
      const path = /^\/v1\/jobs\/([0-9a-f-]{36})\/(approve|discard)$/.exec(req.url);
      if (req.method!=='POST' || !path) throw problem(404,'unknown route');
      let chunks=[],bytes=0;
      for await (const buf of req) {
        bytes+=buf.length;
        if (bytes>24000) throw problem(413,'too large');
        chunks.push(buf);
      }
      let body;
      try { body=JSON.parse(Buffer.concat(chunks).toString()); } catch { throw problem(400,'invalid JSON'); }
      const result=host.decide(owner.alias,path[1],path[2],body);
      send(200,result);
      void host.flush().catch(()=>console.error('Publication requires retry'));
    } catch(e) { send(e.status||500,{error:e.status?e.message:'internal error'}); }
  });
}
module.exports = {Host,createRelay};
