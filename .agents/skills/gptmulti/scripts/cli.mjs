import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { hash, instruction, projectId, uuid } from './protocol.mjs'
import { Ledger, Reader, enqueue, fail, snapshot } from './local.mjs'

const root = path.resolve(import.meta.dirname,'../../../..')
const priv = path.join(root,'.gptmulti')
const operations = ['projects','chats','resolve','read','send']
const keys = {
  init:'relay project only exe home timeout', status:'', history:'',
  projects:'', chats:'cursor', resolve:'title', read:'chat title turns',
  send:'chat title text stdin approved repeat-of', result:'id', wait:'id timeout',
  review:'id checked'
}
function integer(input,min,max) {
  if (!/^\d+$/.test(String(input)) || +input < min || +input > max) fail('INVALID_NUMBER')
  return +input
}
function checked(value,re) {
  if (typeof value !== 'string' || !re.test(value)) fail('INVALID_PARAMETER')
  return value
}
function parse(argv) {
  const [op,...args] = argv
  if (!Object.hasOwn(keys,op)) fail('USAGE')
  const allowed = ['profile',...keys[op].split(' ').filter(Boolean)]
  if (operations.includes(op)) allowed.push('id','timeout','no-wait')
  const options = Object.fromEntries(allowed.map(k=>[k,{type:
    ['approved','checked','stdin','no-wait'].includes(k) ? 'boolean' : 'string'}]))
  let parsed
  try { parsed = parseArgs({args,options,tokens:true}) } catch { fail('INVALID_ARGUMENTS') }
  const v = parsed.values
  if (parsed.tokens.length !== Object.keys(v).length) fail('REPEATED_ARGUMENT')
  const profile = checked(v.profile ?? 'test',/^[a-z][a-z0-9-]{0,39}$/)
  if (v.id !== undefined) checked(v.id,uuid)
  if (v.timeout !== undefined) integer(v.timeout,1,1800)
  return {op,v,profile}
}

// Resolve machine-specific paths only at initialization. Existing profiles keep
// their pinned paths, even if another terminal uses a different Codex home.
export function installPaths(v, env = process.env, homeDir = os.homedir()) {
  const local = env.LOCALAPPDATA || path.join(homeDir,'AppData','Local')
  const exe = v.exe ?? path.join(local,'Programs','OpenAI','Codex','bin','codex.exe')
  const home = v.home ?? (env.CODEX_HOME || path.join(homeDir,'.codex'))
  if (!path.isAbsolute(home)) fail('ABSOLUTE_HOME_REQUIRED')
  if (!path.isAbsolute(exe) || path.basename(exe).toLowerCase() !== 'codex.exe' ||
      !fs.statSync(exe,{throwIfNoEntry:false})?.isFile()) fail('CODEX_EXE_REQUIRED')
  return {exe,home:path.resolve(home)}
}

function configure(profile,v,configPath) {
  const relay = checked(v.relay,uuid)
  const project = ['none','all'].includes(v.project) ? v.project : checked(v.project,projectId)
  const only = v.only === undefined ? undefined : checked(v.only,uuid)
  if (profile === 'test' && !only) fail('TEST_TARGET_REQUIRED')
  if (only && project === 'all') fail('NEED_PROJECT')
  const {exe,home} = installPaths(v)
  const c = {profile,relay,project,only,exe,home,timeout:integer(v.timeout ?? 120,1,1800)}
  const status = snapshot(c)
  for (const name of fs.readdirSync(priv).filter(n=>n.endsWith('.json'))) {
    const existing = JSON.parse(fs.readFileSync(path.join(priv,name),'utf8'))
    if (existing.relay === relay) fail('RELAY_ALREADY_BOUND')
  }
  fs.writeFileSync(configPath,JSON.stringify(c,null,2)+'\n',{flag:'wx',mode:0o600})
  return {profile,relay,project,only,timeout:c.timeout,status}
}

export function request(c,op,v,id,timeout) {
  const q = {id,op,project:c.project,only:c.only}
  if (op === 'chats' && v.cursor !== undefined) q.cursor = checked(v.cursor,/^[a-zA-Z0-9_=+./:-]{1,4096}$/)
  if (op === 'resolve' || v.title !== undefined) q.title = checked(v.title,/^[^\0\r\n]{1,500}$/)
  if (op === 'read' || op === 'send') {
    if (c.project === 'all') fail('DIRECTORY_ONLY')
    q.chat = checked(v.chat,uuid)
    if (c.only && q.chat !== c.only) fail('OUT_OF_SCOPE')
    if (q.chat === c.relay) fail('SELF_TARGET')
  }
  if (op === 'read') q.turns = integer(v.turns ?? 1,1,10)
  if (op === 'send') {
    if (!v.approved) fail('EXPLICIT_PERMISSION_REQUIRED')
    if (v['repeat-of'] !== undefined) checked(v['repeat-of'],uuid)
    if ((v.text !== undefined) === !!v.stdin) fail('NEED_ONE_MESSAGE')
    const text = v.stdin ? fs.readFileSync(0,'utf8').replace(/^\uFEFF/,'').replace(/\r?\n$/,'') : v.text
    if (!text.trim() || text.includes('\0') || text.length>6000) fail('BAD_MESSAGE')
    q.message = text.replaceAll('\r\n','\n')
    q.expires = Date.now()+timeout*1000
  }
  return q
}

export function submit(db,c,q,v,inspect=snapshot,queue=enqueue) {
  const text = instruction(q)
  if (text.length > 14500) fail('MESSAGE_TOO_LONG')
  let status
  try { status = inspect(c) } catch (e) {
    // No reservation or queue call was attempted by this process.
    e.stage = 'before_reservation'
    throw e
  }
  if (status.pending) fail('QUEUE_NOT_EMPTY',db.active(c.relay))
  if (status.last !== 'idle') fail('RELAY_BUSY_OR_UNKNOWN',db.active(c.relay))
  if (status.desktop === false) fail('DESKTOP_CLOSED')
  const r = {id:q.id,op:q.op,relay:c.relay,offset:status.offset,digest:hash(text),
    fingerprint:hash(JSON.stringify(q.op==='send' ? [q.chat,q.message] : [q.id]))}
  db.reserve(r,v['repeat-of'])
  const receipt = queue(c,text)
  db.queued(q.id,receipt)
  return db.get(q.id)
}

export async function observe(db,c,r,until,reader=new Reader(c,r)) {
  const id = r.id
  const base = {id,profile:c.profile,op:r.op,queue:r.queue}
  if (r.queue === 'not_started') return {...base,state:'failed',error:'QUEUE_NOT_STARTED'}
  for (;;) {
    const {proof,data,error} = await reader.poll()
    const expired = until && Date.now() >= until
    if (proof.relayDone || expired || !until) {
      let state = r.state
      if (proof.relayDone) state = data ? 'completed' : 'failed'
      else if (expired) state = 'timeout'
      if (state === 'completed' && !data) fail('EVIDENCE_MISSING',id)
      if (proof.relayDone || expired) db.update(id,state,proof,error)
      return {...base,state,proof,error,untrustedData:data}
    }
    await sleep(Math.max(1,Math.min(until-Date.now(),1500)))
  }
}

async function main() {
  let db, id
  try {
    const {op,v,profile} = parse(process.argv.slice(2))
    if (fs.realpathSync.native(process.cwd()).toLowerCase() !== fs.realpathSync.native(root).toLowerCase())
      fail('RUN_FROM_GPTMULTI_ROOT')
    fs.mkdirSync(priv,{recursive:true,mode:0o700})
    db = new Ledger(path.join(priv,'ledger.sqlite'))
    const file = path.join(priv,profile+'.json')
    if (op === 'init') return configure(profile,v,file)
    if (!fs.existsSync(file)) fail('PROFILE_NOT_FOUND')
    const c = JSON.parse(fs.readFileSync(file,'utf8'))
    if (c.profile !== profile || !uuid.test(c.relay) ||
        (c.only !== undefined && (!uuid.test(c.only) || c.project === 'all')) ||
        typeof c.home !== 'string' || !path.isAbsolute(c.home) ||
        typeof c.exe !== 'string' || !path.isAbsolute(c.exe) || path.basename(c.exe).toLowerCase() !== 'codex.exe' ||
        (!projectId.test(c.project) && !['all','none'].includes(c.project)) ||
        (profile==='test' && !uuid.test(c.only))) fail('BAD_CONFIG')
    if (op === 'history') return {profile,requests:db.history(c.relay)}
    if (op === 'status') {
      const active = db.active(c.relay)
      return {profile,relay:c.relay,project:c.project,only:c.only,timeout:c.timeout,
        ...snapshot(c),active:active??null}
    }
    id = v.id ?? (operations.includes(op) ? randomUUID() : undefined)
    if (!id) fail('REQUEST_ID_REQUIRED')
    const timeout = integer(v.timeout ?? c.timeout,1,1800)
    const until = Date.now()+1000*timeout
    if (operations.includes(op)) {
      const q = request(c,op,v,id,timeout)
      const r = submit(db,c,q,v)
      if (r.queue !== 'accepted' || v['no-wait'])
        return {id,op,profile,state:r.state,queue:r.queue}
      console.error(JSON.stringify({id,op,profile,queue:r.queue,state:r.state}))
      return await observe(db,c,r,until)
    }
    const r = db.get(id)
    if (!r || r.relay !== c.relay) fail('REQUEST_NOT_FOUND')
    if (op === 'review') {
      if (!v.checked || db.active(c.relay)!==id || Date.now()-r.created < 120000) fail('CHECK_REQUIRED')
      const s = snapshot(c)
      if (s.last !== 'idle' || s.pending) fail('CHECK_REQUIRED')
      db.update(id,'reviewed',{},'MANUAL_REVIEW')
      return {id,state:'reviewed'}
    }
    if (r.state === 'reviewed') return {id,state:'reviewed',queue:r.queue,profile}
    return await observe(db,c,r,op==='wait' ? until : 0)
  } catch(e) {
    const code = /^[A-Z_0-9]+$/.test(e.code) ? e.code : 'LOCAL_ERROR'
    try { db?.log(id??null,'error',code) } catch {}
    let stage = e.stage
    try { if (!stage && id && db?.get(id)) stage='request_exists' } catch {}
    const hints = {
      CODEX_DB_UNAVAILABLE: 'Codexの管理DBを読めません。アクセス権とバージョンを確認し、登録済みの要求は同じIDでresultまたはwaitを使ってください。',
      CODEX_EXE_REQUIRED: 'init --exe に信頼できるcodex.exeの絶対パスを指定してください。',
      ABSOLUTE_HOME_REQUIRED: 'init --home にCodexホームの絶対パスを指定してください。',
      PROFILE_NOT_FOUND: 'GUIDE.md の初期設定を確認してください。設定は配布物に含まれません。',
      TEST_TARGET_REQUIRED: 'test には --only で検証チャットのUUIDを指定してください。',
      USAGE: 'GUIDE.md を参照してください。初回設定は init、状態確認は status です。'
    }
    return {error:code,id:e.requestId??id,stage,hint:hints[code]}
  } finally { db?.close() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const res = await main()
  console.log(JSON.stringify(res))
  if (res.error || ['failed','timeout','uncertain'].includes(res.state)) process.exitCode=1
}
