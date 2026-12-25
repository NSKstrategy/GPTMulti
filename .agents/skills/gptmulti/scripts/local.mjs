import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { Trace, uuid, projectId } from './protocol.mjs'

export function fail(code, requestId) {
  throw Object.assign(Error(code), { code, requestId })
}

export function readConfig(file,profile) {
  const c = JSON.parse(fs.readFileSync(file,'utf8'))
  if (c?.profile !== profile || !uuid.test(c.relay) ||
      (c.only !== undefined && (!uuid.test(c.only) || c.project === 'all')) ||
      typeof c.home !== 'string' || !path.isAbsolute(c.home) ||
      typeof c.exe !== 'string' || !path.isAbsolute(c.exe) || path.basename(c.exe).toLowerCase() !== 'codex.exe' ||
      (!projectId.test(c.project) && !['all','none'].includes(c.project)) ||
      (profile==='test' && !uuid.test(c.only))) fail('BAD_CONFIG')
  return c
}

// Synchronous critical section only. Never clear a lock left by another process.
export function locked(file,work) {
  const owner=String(process.pid)
  try { fs.writeFileSync(file,owner,{flag:'wx',mode:0o600}) }
  catch(e) { if(e.code==='EEXIST')fail('MAINTENANCE_LOCKED'); throw e }
  const initial=fs.lstatSync(file)
  try { return work() }
  finally {
    const now=fs.lstatSync(file,{throwIfNoEntry:false})
    if(now?.isFile() && now.ino===initial.ino && now.dev===initial.dev && fs.readFileSync(file,'utf8')===owner)
      fs.unlinkSync(file)
  }
}

// Codex stores are opened read-only, without immutable=1 (which skips the WAL).
function lookup(home, file, sql, id) {
  let db
  try {
    db = new DatabaseSync(path.join(home,file), {readOnly:true, timeout:1500})
    return db.prepare(sql).get(id)
  } catch {
    fail('CODEX_DB_UNAVAILABLE')
  } finally { db?.close() }
}

// Used only when the user asks for a shortlist. Never read message bodies.
export function recentRelays(home) {
  let db
  try {
    db = new DatabaseSync(path.join(home,'state_5.sqlite'),{readOnly:true,timeout:1500})
    return db.prepare("SELECT id,substr(coalesce(nullif(name,''),title),1,64) AS title," +
      " updated_at AS updatedAt FROM threads WHERE originator='Codex Desktop' AND archived=0" +
      " ORDER BY updated_at DESC,id LIMIT 8").all()
  } catch {
    fail('CODEX_DB_UNAVAILABLE')
  } finally { db?.close() }
}

export function locate(c) {
  const r = lookup(c.home,'state_5.sqlite',
    'SELECT rollout_path,originator,archived FROM threads WHERE id=?', c.relay)
  if (r?.originator !== 'Codex Desktop' || r.archived !== 0) fail('NOT_DESKTOP_RELAY')
  const file = fs.realpathSync.native(r.rollout_path)
  const sessions = fs.realpathSync.native(path.join(c.home,'sessions'))
  const relative = path.relative(sessions,file)
  if (relative.startsWith('..') || path.isAbsolute(relative) ||
      !path.basename(file).endsWith('-'+c.relay+'.jsonl')) fail('UNEXPECTED_ROLLOUT')
  return file
}

function block(file, start, size) {
  const fd = fs.openSync(file,'r')
  try {
    const b = Buffer.alloc(size)
    return b.subarray(0,fs.readSync(fd,b,0,size,start))
  } finally { fs.closeSync(fd) }
}

function lastState(file, size) {
  // Inspect only the tail and ignore assistant prose.
  for (const length of [16384,262144,1048576]) {
    const start = Math.max(0,size-length)
    const content = block(file,start,size-start)
    if (content.at(-1) !== 10) return 'writing'
    const lines = content.toString('utf8').split('\n')
    for (let i=lines.length-2;i>=(start ? 1 : 0);i--) {
      if (!lines[i].includes('"event_msg"')) continue
      const {type,payload} = JSON.parse(lines[i])
      if (type !== 'event_msg') continue
      if (payload.type === 'task_started') return 'running'
      if (['task_complete','turn_aborted'].includes(payload.type)) return 'idle'
    }
    if (!start) break
  }
  return 'unknown'
}

export function snapshot(c) {
  const file = locate(c)
  const offset = fs.statSync(file).size
  const last = lastState(file,offset)
  const pending = lookup(c.home,'queue_1.sqlite',
    'SELECT count(*) AS n FROM queued_items WHERE thread_id=?',c.relay).n
  const systemRoot = process.env.SystemRoot || process.env.WINDIR
  if (!systemRoot || !path.isAbsolute(systemRoot))
    return { offset, last, pending, desktop:null, listener:'unknown' }
  const task = path.join(systemRoot,'System32','tasklist.exe')
  const list = spawnSync(task,['/fo','csv','/nh','/fi','imagename eq ChatGPT.exe'],
    {windowsHide:true,encoding:'utf8',timeout:4000})
  const desktop = list.status === 0 ? /"ChatGPT\.exe"/i.test(list.stdout) : null
  return { offset, last, pending, desktop, listener:'unknown' }
}

export class Reader {
  constructor(c,record) {
    this.file = locate(c)
    this.start = this.position = record.offset
    this.trace = new Trace(record)
    this.tail = Buffer.alloc(0)
  }
  async poll() {
    const end = fs.statSync(this.file).size
    if (end < this.position) fail('ROLLOUT_CHANGED')
    while (!this.trace.done && this.position < end) {
      if (this.position - this.start > 64*1024*1024) fail('ROLLOUT_TOO_LARGE')
      const chunk = block(this.file,this.position,Math.min(131072,end-this.position))
      if (!chunk.length) break
      this.position += chunk.length
      const data = Buffer.concat([this.tail,chunk])
      let pos=0
      for (;;) {
        const i = data.indexOf(10,pos)
        if (i === -1 || this.trace.done) break
        const line = data.toString('utf8',pos,i)
        if (line.trim()) this.trace.add(JSON.parse(line))
        pos = i+1
      }
      this.tail = data.subarray(pos)
      if (this.tail.length > 8*1024*1024) fail('ROLLOUT_LINE_TOO_LARGE')
    }
    return this.trace.result()
  }
}

export function enqueue(c, message) {
  // No shell, no resume and no retry. A non-zero exit may follow a successful enqueue.
  const r = spawnSync(c.exe,['queue','--thread',c.relay,'--message',message],
    { windowsHide:true, timeout:15000, encoding:'utf8', shell:false,
      env:{...process.env,CODEX_HOME:c.home} })
  if (r.status === 0) return 'accepted'
  if (['ENOENT','EACCES','EINVAL'].includes(r.error?.code)) return 'not_started'
  return 'unknown'
}

// The only writable database belongs to GPTMulti. No prompts or responses.
export class Ledger {
  constructor(file) {
    this.db = new DatabaseSync(file,{timeout:3000})
    this.db.exec('CREATE TABLE IF NOT EXISTS requests (' +
      'id TEXT PRIMARY KEY, relay TEXT, op TEXT, digest TEXT, fingerprint TEXT, offset INTEGER,' +
      " created INTEGER, queue TEXT DEFAULT 'unknown', state TEXT DEFAULT 'reserved', proof TEXT, error TEXT);" +
      'CREATE UNIQUE INDEX IF NOT EXISTS one_active ON requests(relay) ' +
      "WHERE state IN ('reserved','pending','timeout','uncertain');" +
      'CREATE TABLE IF NOT EXISTS events (ts INTEGER, id TEXT, action TEXT, code TEXT)')
  }
  log(id,action,code=null) {
    this.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(Date.now(),id,action,code)
  }
  get(id) {
    return this.db.prepare('SELECT * FROM requests WHERE id=?').get(id)
  }
  active(relay) {
    return this.db.prepare("SELECT id FROM requests WHERE relay=? AND state IN ('reserved','pending','timeout','uncertain')").get(relay)?.id
  }
  reserve(r,repeatOf) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.get(r.id)) fail('DUPLICATE_ID',r.id)
      const active = this.active(r.relay)
      if (active) fail('PENDING_REQUEST',active)
      if (r.op === 'send') {
        const prior = this.db.prepare("SELECT id,state FROM requests WHERE fingerprint=? AND op='send' ORDER BY rowid DESC LIMIT 1").get(r.fingerprint)
        if (prior && (prior.id !== repeatOf || !['completed','failed','reviewed'].includes(prior.state)))
          fail('DUPLICATE_SEND',prior.id)
        if (!prior && repeatOf) fail('REPEAT_MISMATCH')
      }
      this.db.prepare('INSERT INTO requests(id,relay,op,digest,fingerprint,offset,created) VALUES(?,?,?,?,?,?,?)')
        .run(r.id,r.relay,r.op,r.digest,r.fingerprint,r.offset,Date.now())
      this.log(r.id,'reserved')
      this.db.exec('COMMIT')
    } catch(e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  queued(id,queue) {
    const state = {accepted:'pending',not_started:'failed',unknown:'uncertain'}[queue]
    this.db.prepare("UPDATE requests SET queue=?, state=CASE WHEN state='reserved' THEN ? ELSE state END WHERE id=?").run(queue,state,id)
    this.log(id,'queue',queue)
  }
  update(id,state,proof,error) {
    const changed = this.db.prepare("UPDATE requests SET state=?, proof=?, error=? WHERE id=? AND state IN ('reserved','pending','timeout','uncertain')")
      .run(state,JSON.stringify(proof),error??null,id).changes
    if (changed) this.log(id,state,error)
  }
  history(relay) {
    return this.db.prepare('SELECT id,op,created,queue,state,proof,error FROM requests WHERE relay=? ORDER BY rowid DESC LIMIT 12').all(relay)
      .map(r=>({...r,created:new Date(r.created).toISOString(),proof:JSON.parse(r.proof)}))
  }
  close() { this.db.close() }
}
