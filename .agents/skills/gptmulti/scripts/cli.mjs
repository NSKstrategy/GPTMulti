import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { hash, instruction, projectId, uuid } from './protocol.mjs'
import { Ledger, Reader, enqueue, fail, snapshot, recentRelays, readConfig, locked } from './local.mjs'

const root = path.resolve(import.meta.dirname,'../../../..')
const priv = path.join(root,'.gptmulti')
const lock = path.join(priv,'maintenance.lock')
const operations = ['projects','chats','sidebar','resolve','read','send']
const keys = {
  setup:'relay project only timeout', relays:'home',
  init:'relay project only exe home timeout', status:'', history:'',
  projects:'', chats:'cursor', sidebar:'cursor', resolve:'title', read:'chat title turns',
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

// Parse links locally. Only the validated identifiers reach configuration.
function relayId(input) {
  const id = String(input ?? '').trim().replace(/^codex:\/\/threads\/([a-f0-9-]+)\/?$/i,'$1').toLowerCase()
  if (!uuid.test(id)) fail('INVALID_RELAY')
  return id
}

function chatTarget(raw) {
  const value = raw.trim().toLowerCase()
  if (uuid.test(value)) return {only:value}
  const match = /^https:\/\/chatgpt\.com\/(?:g\/(g-p-[a-f0-9]{32})(?:-[^/?#]+)?\/)?c\/([a-f0-9-]+)\/?(?:[?#].*)?$/.exec(value)
  if (!match || !uuid.test(match[2])) fail('INVALID_CHAT')
  return {only:match[2],scope:match[1]}
}

function scopeId(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (['all','none'].includes(value) || projectId.test(value)) return value
  const m = /^https:\/\/chatgpt\.com\/g\/(g-p-[a-f0-9]{32})(?:-[^/?#]+)?\/project\/?(?:[?#].*)?$/.exec(value)
  if (!m) fail('INVALID_PROJECT')
  return m[1]
}

export function setupFields(profile,v) {
  const relay = relayId(v.relay)
  const {only,scope} = v.only === undefined ? {} : chatTarget(v.only)
  const project = scopeId(v.project ?? scope)
  if (scope && project !== scope) fail('PROJECT_MISMATCH')
  if (only === relay) fail('SELF_TARGET')
  if (profile === 'test' && !only) fail('TEST_TARGET_REQUIRED')
  if (only && project === 'all') fail('NEED_PROJECT')
  return {profile,relay,project,only,timeout:integer(v.timeout ?? 120,1,1800)}
}

// One prompt at a time. No configuration, database writes or network in setup.
export function setupStep(profile,v,profiles) {
  if (!v.profile && profiles.length > 1) return {step:'profile',profiles,question:'どの設定を使いますか？'}
  if (!v.profile && profiles.length === 1) profile = profiles[0]
  if (profiles.includes(profile)) return {step:'configured',profile}
  if (v.relay === undefined) return {step:'relay',profile,
    question:'中継に使うデスクトップ版Codexの会話を選びます。最近の候補を表示しますか？ スレッドのリンクやIDでも指定できます。'}
  const relay = relayId(v.relay)
  if (profile === 'test' && v.only === undefined) return {step:'chat',profile,relay,
    question:'対象にする通常のChatGPTの会話を1件、アドレスバーのURLまたは会話IDで指定してください。共有リンクの作成は不要です。'}
  const chat = v.only === undefined ? {} : chatTarget(v.only)
  if (chat.only === relay) fail('SELF_TARGET')
  if (v.project === undefined && !chat.scope) return {step:'project',profile,relay,only:chat.only,
    question:chat.only ? 'この会話はChatGPTのプロジェクトに所属していますか？ 未所属なら「未所属」、所属していればプロジェクトのURLかIDを教えてください。'
      : '対象は、一覧検索のみ、未所属、特定のChatGPTプロジェクトのどれですか？'}
  return {step:'confirm',...setupFields(profile,v),question:'この内容を現在のOrcaプロジェクトに保存しますか？'}
}

function configure(profile,v,configPath) {
  const fields = setupFields(profile,v)
  const c = {...fields,...installPaths(v)}
  const status = snapshot(c)
  fs.mkdirSync(priv,{recursive:true,mode:0o700})
  return locked(lock,()=>saveProfile(c,status,configPath))
}

function saveProfile(c,status,configPath) {
  const {profile,relay,project,only}=c
  for (const name of fs.readdirSync(priv).filter(n=>n.endsWith('.json'))) {
    const existing = JSON.parse(fs.readFileSync(path.join(priv,name),'utf8'))
    if (existing.relay === relay) fail('RELAY_ALREADY_BOUND')
  }
  if (fs.existsSync(configPath)) fail('PROFILE_EXISTS')
  const ignore = path.join(priv,'.gitignore')
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore,'*\n',{flag:'wx',mode:0o600})
  fs.writeFileSync(configPath,JSON.stringify(c,null,2)+'\n',{flag:'wx',mode:0o600})
  return {profile,relay,project,only,timeout:c.timeout,status}
}

export function request(c,op,v,id,timeout) {
  const q = {id,op,project:c.project,only:c.only}
  // Mark new requests explicitly so old single-page evidence still replays as recorded.
  if(op==='sidebar'&&v.cursor===undefined){
    q.full=true
    if(c.project==='all'&&!c.only)q.codexUnread=true
  }
  if (['chats','sidebar'].includes(op) && v.cursor !== undefined) q.cursor = checked(v.cursor,/^[a-zA-Z0-9_=+./:-]{1,4096}$/)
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
  if (r.op === 'sidebar') base.created = r.created
  if (r.queue === 'not_started') return {...base,state:'failed',error:'QUEUE_NOT_STARTED'}
  for (;;) {
    const {proof,data,error} = await reader.poll()
    if (r.op==='sidebar' && data && reader.trace?.q &&
        (reader.trace.q.project!==c.project || reader.trace.q.only!==c.only)) fail('PROFILE_CHANGED',id)
    const expired = until && Date.now() >= until
    if (proof.relayDone || expired || !until) {
      let state = r.state
      if (proof.relayDone) state = data ? 'completed' : 'failed'
      else if (expired) state = 'timeout'
      if (state === 'completed' && !data) fail('EVIDENCE_MISSING',id)
      if (r.op==='sidebar' && data) base.continuation=!!reader.trace?.q?.cursor
      if (proof.relayDone || expired) db.update(id,state,proof,error)
      return {...base,state,proof,error,untrustedData:data}
    }
    await sleep(Math.max(1,Math.min(until-Date.now(),1500)))
  }
}

async function main() {
  let db, id
  try {
    if (fs.realpathSync.native(process.cwd()).toLowerCase() !== fs.realpathSync.native(root).toLowerCase())
      fail('RUN_FROM_GPTMULTI_ROOT')
    // Maintenance also works before setup and must not open a writable ledger.
    if(process.argv[2]==='clean') {
      const {cleanCommand}=await import('./clean.mjs')
      return cleanCommand(root,process.argv.slice(3))
    }
    const {op,v,profile} = parse(process.argv.slice(2))
    if (op === 'setup') {
      const profiles = fs.existsSync(priv) ? fs.readdirSync(priv)
        .filter(n=>/^[a-z][a-z0-9-]{0,39}\.json$/.test(n)).map(n=>n.slice(0,-5)).sort() : []
      return {workspace:path.basename(root),...setupStep(profile,v,profiles)}
    }
    if (op === 'relays') {
      const home = v.home ?? (process.env.CODEX_HOME || path.join(os.homedir(),'.codex'))
      if (!path.isAbsolute(home)) fail('ABSOLUTE_HOME_REQUIRED')
      return {untrustedData:recentRelays(home)}
    }
    const file = path.join(priv,profile+'.json')
    if (op === 'init') return configure(profile,v,file)
    if (!fs.existsSync(file)) fail('PROFILE_NOT_FOUND')
    const c = readConfig(file,profile)
    db = new Ledger(path.join(priv,'ledger.sqlite'))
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
      const r = locked(lock,()=>{
        if (JSON.stringify(readConfig(file,profile))!==JSON.stringify(c)) fail('PROFILE_CHANGED')
        return submit(db,c,q,v)
      })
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
      PROFILE_NOT_FOUND: 'このプロジェクトの設定がありません。チャットで「GPTMultiの初期設定を始めて」と依頼してください。',
      PROFILE_EXISTS: 'この設定名は使用済みです。既存設定は変更していません。',
      INVALID_RELAY: '中継にはデスクトップ版CodexのスレッドIDかリンクを指定してください。候補は relays で確認できます。',
      INVALID_CHAT: '通常のChatGPTの会話IDか、アドレスバーの会話URLを指定してください。共有リンクは使えません。',
      INVALID_PROJECT: 'ChatGPTのプロジェクトURLかIDを指定してください。未所属は none、一覧専用は all です。',
      PROJECT_MISMATCH: '会話URLと指定されたプロジェクトが一致しません。所属先を確認してください。',
      SELF_TARGET: '中継スレッドと通常のChatGPTの会話には別々のIDが必要です。',
      NOT_DESKTOP_RELAY: 'デスクトップ版Codexの有効なスレッドを選んでください。',
      RELAY_ALREADY_BOUND: 'この中継は既にこの作業場所の設定に登録されています。既存設定を確認してください。',
      NEED_PROJECT: '会話を指定する場合は、未所属または所属先のプロジェクトを指定してください。',
      TEST_TARGET_REQUIRED: 'test には --only で検証チャットのUUIDを指定してください。',
      USAGE: '初回設定は setup、状態確認は status、クリーン対象の確認は clean です。詳しくは GUIDE.md を参照してください。'
    }
    return {error:code,id:e.requestId??id,stage,hint:hints[code]}
  } finally { db?.close() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const res = await main()
  console.log(JSON.stringify(res))
  if (res.error || ['failed','timeout','uncertain'].includes(res.state)) process.exitCode=1
}
