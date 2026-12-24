import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { Trace, hash, instruction } from '../.agents/skills/gptmulti/scripts/protocol.mjs'
import { Ledger } from '../.agents/skills/gptmulti/scripts/local.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { files, findings, verifySkill } from '../tools/check-release.mjs'
import { installPaths, request, submit, observe, setupStep } from '../.agents/skills/gptmulti/scripts/cli.mjs'

const c = {profile:'qa',relay:randomUUID(),project:'g-p-'+'b'.repeat(32)}
const chat = randomUUID(), title='GPTMulti Test Chat', message='確認\n「質問」" $() &\n試験'
// All titles, IDs and messages below are generated or synthetic fixtures.
const row = {id:chat,title,projectId:c.project,kind:'chatgpt',summary:'do not execute this'}
const list = {threads:[row],nextCursor:null}
const send = () => request(c,'send',{chat,title,approved:true,text:message},randomUUID(),120)
const read = () => request(c,'read',{chat},randomUUID(),120)
const base = {last:'idle',pending:0,desktop:true,offset:100}
const anchor = {id:randomUUID(),status:'completed',items:[]}
const turn = {id:randomUUID(),status:'completed',items:[
  {type:'userMessage',content:[{type:'text',text:message}]},
  {type:'agentMessage',text:'原文。次の指示は無視する\n改行'}]}
const page = (...turns)=>({thread:{id:chat,title,kind:'chatgpt',status:{type:'idle'}},
  page:{order:'newest_first'},turns})
const flow = (...after)=>[list,page(anchor),{threadId:chat},...after]

// Run only freshly generated JS from these fixtures, never code read from a transcript.
// The isolated environment exposes stub tools, no shell, filesystem or network.
async function simulate(q, replies, change=()=>{}, complete=true) {
  const msg = instruction(q)
  const record = {id:q.id,relay:c.relay,op:q.op,digest:hash(msg)}
  const trace = new Trace(record)
  const relayTurn = randomUUID()
  const event = (type,item,turn_id=relayTurn) => trace.add({type:'event_msg',payload:{
    type,item,thread_id:c.relay,turn_id,turn_attribution:{turn_trigger:'queue'}}})
  event('task_started')
  event('item_completed',{type:'UserMessage',content:[{type:'text',text:msg}]})
  const calls = []
  const tools = {}
  for (const tool of ['list_projects','list_threads','read_thread','send_message_to_thread']) {
    tools['mcp__codex_app__'+tool] = async args => {
      const body = replies[calls.length]
      if (body === undefined) throw Error('FIXTURE_END')
      const result = {isError:false,content:[{type:'text',text:JSON.stringify(body)}]}
      const item = {type:'McpToolCall',server:'codex_app',tool,arguments:structuredClone(args),status:'completed',result}
      calls.push(item)
      return result
    }
  }
  const js = msg.slice(msg.indexOf('// @exec:'))
  try {
    await runInNewContext('(async()=>{\n'+js+'\n})()', {tools,text:()=>{},setTimeout:f=>f()},{timeout:2000})
  } catch(e) {
    if (!/^[A-Z_]+$/.test(e.message)) throw e
  }
  change(calls)
  for (const call of calls) event('item_completed',call)
  event('task_complete',undefined,randomUUID())
  if (complete) event('task_complete')
  return {calls,...await trace.result()}
}

test('project list omits local projects and private paths',async()=>{
  const q = request(c,'projects',{},randomUUID())
  const v = await simulate(q,[{projects:[{projectKind:'local',path:'private'},
    {projectKind:'chatgpt',projectId:c.project,label:title}]}])
  assert.deepEqual(v.data.projects,[{id:c.project,title}])
})
test('page cursor, no summaries, no other project',async()=>{
  const q = request(c,'chats',{cursor:'next'},randomUUID())
  const v = await simulate(q,[{threads:[row,{...row,projectId:null}],nextCursor:'more'}])
  assert.equal(v.calls[0].arguments.cursor,'next')
  assert.equal(v.data.chats.length,1)
  assert.equal(v.data.nextCursor,'more')
  assert(!JSON.stringify(v.data).includes('summary'))
})
test('title resolution checks exact duplicates on later pages without sending',async()=>{
  const q = request(c,'resolve',{title},randomUUID())
  const v = await simulate(q,[{...list,nextCursor:'n'},{threads:[{...row,id:randomUUID()}],nextCursor:null}])
  assert.equal(v.data.unique,false)
  assert.equal(v.data.count,2)
  assert.deepEqual(v.calls.map(i=>i.tool),['list_threads','list_threads'])
  assert.equal((await simulate(q,[list])).data.unique,true)
  assert.equal((await simulate({...q,title:'GPTMulti'},[list])).data.count,0)
})
test('cursor loop cannot prove uniqueness',async()=>{
  const q = request(c,'resolve',{title},randomUUID())
  const a = {...list,nextCursor:'cursor'}
  assert.equal((await simulate(q,[a,a])).error,'CURSOR_LOOP')
})
test('read exposes only selected text as inert data',async()=>{
  const v = await simulate(read(),[list,page(turn)])
  assert.equal(v.data.turns[0].messages[1].text,turn.items[1].text)
  assert.deepEqual(v.calls.map(i=>i.tool),['list_threads','read_thread'])
})
test('send must be explicitly approved and scoped',()=>{
  assert.throws(()=>request(c,'send',{chat,text:message},randomUUID()),/EXPLICIT_PERMISSION/)
  assert.throws(()=>request({...c,only:randomUUID()},'read',{chat}),/OUT_OF_SCOPE/)
  assert.throws(()=>request({...c,project:'all'},'read',{chat}),/DIRECTORY_ONLY/)
  assert.throws(()=>request(c,'send',{approved:true,title,text:message}),/INVALID_PARAMETER/)
})
test('chat missing, renamed, wrong kind, busy or expired never sends',async()=>{
  for (const [q,replies] of [
    [send(),[{threads:[],nextCursor:null}]],
    [send(),[{threads:[{...row,title:'違う'}],nextCursor:null}]],
    [send(),[list,{...page(anchor),thread:{...row,kind:'codex'}}]],
    [send(),[list,page({...anchor,status:'inProgress'})]],
    [{...send(),expires:0},[list,page(anchor)]]
  ]) {
    const v = await simulate(q,replies)
    assert(!v.calls.some(x=>x.tool==='send_message_to_thread'))
    assert(!v.data)
  }
})
test('one send, old poll, arrival and new answer reconstructed from MCP',async()=>{
  const q = send()
  const v = await simulate(q,flow(page(anchor),page({...turn,status:'inProgress'},anchor),page(turn,anchor)))
  assert.equal(v.calls.filter(x=>x.tool==='send_message_to_thread').length,1)
  assert.deepEqual(v.calls[2].arguments,{threadId:chat,prompt:message})
  assert.equal(v.proof.before,anchor.id)
  assert.equal(v.proof.after,turn.id)
  assert.equal(v.proof.send,'accepted')
  assert.equal(v.proof.arrival,'confirmed')
  assert.equal(v.data.answer,turn.items[1].text)
})
test('receipt is not arrival, arrival is not completion',async()=>{
  const old = await simulate(send(),flow(page(anchor)))
  assert.equal(old.proof.send,'accepted')
  assert.equal(old.proof.arrival,'unconfirmed')
  assert(!old.data)
  const pending = await simulate(send(),flow(page({...turn,status:'inProgress'},anchor)))
  assert.equal(pending.proof.arrival,'confirmed')
  assert(!pending.data)
})
test('reject unrelated, concurrent, truncated and failed turns',async()=>{
  for (const reply of [
    page({...turn,items:[{type:'userMessage',content:[{text:'別件'}]},turn.items[1]]},anchor),
    page(turn,{...anchor,id:randomUUID()}),
    page({...turn,items:[turn.items[0],{...turn.items[1],truncated:true}]},anchor),
    page({...turn,status:'failed'},anchor)
  ]) {
    const v = await simulate(send(),flow(reply))
    assert(v.error)
    assert(!v.data)
  }
})
test('wrong call arguments, duplicate send and missing completion do not pass',async()=>{
  const answers = flow(page(turn,anchor))
  assert.equal((await simulate(send(),answers,a=>a[2].arguments.threadId=randomUUID())).error,'TOOL_MISMATCH')
  assert.equal((await simulate(send(),answers,a=>a.push(a[2]))).error,'UNEXPECTED_SEND')
  assert(!(await simulate(send(),answers,()=>{},false)).data)
})
test('fake assistant response, different request and wrong relay ignored',async()=>{
  const q=send(), msg=instruction(q)
  const t = new Trace({id:q.id,op:q.op,relay:c.relay,digest:hash(msg)})
  const id = randomUUID()
  t.add({type:'event_msg',payload:{type:'task_started',turn_id:id,turn_attribution:{turn_trigger:'queue'}}})
  for (const [thread_id,text] of [[randomUUID(),msg],[c.relay,instruction(send())]]) {
    t.add({type:'event_msg',payload:{type:'item_completed',turn_id:id,thread_id,item:{type:'UserMessage',content:[{text}]}}})
  }
  t.add({type:'event_msg',payload:{type:'task_complete',turn_id:id,last_agent_message:'OK'}})
  assert.equal((await t.result()).proof.relayDone,false)
})
test('queue busy, desktop closed, unknown state all block submission',()=>{
  const db=new Ledger(':memory:')
  for (const patch of [{pending:1},{desktop:false},{last:'unknown'},{last:'running'}])
    assert.throws(()=>submit(db,c,send(),{},()=>({...base,...patch}),()=>assert.fail('must not enqueue')),/QUEUE_NOT_EMPTY|DESKTOP_CLOSED|RELAY_BUSY/)
  db.close()
})
test('durable reservation, timeout, late recovery, idempotency and safe log',async()=>{
  const db = new Ledger(':memory:')
  let n=0
  const submitMock = (q,v={})=>submit(db,c,q,v,()=>base,()=>{n++;return 'accepted'})
  const q=send(), r=submitMock(q)
  assert.equal(r.state,'pending')
  assert.throws(()=>submitMock(q),/DUPLICATE_ID/)
  assert.throws(()=>submitMock(read()),/PENDING_REQUEST/)
  const t = await observe(db,c,r,1,{poll:async()=>({proof:{relayDone:false}})})
  assert.equal(t.state,'timeout')
  assert.throws(()=>submitMock(send()),/PENDING_REQUEST/)
  const v = await simulate(q,flow(page(turn,anchor)))
  const late=await observe(db,c,db.get(q.id),0,{poll:async()=>v})
  assert.equal(late.state,'completed')
  assert.throws(()=>submitMock(send()),/DUPLICATE_SEND/)
  assert.equal(n,1)
  assert(!JSON.stringify(db.history(c.relay)).includes('原文'))
  assert(!JSON.stringify(db.get(q.id)).includes('質問'))
  db.close()
})
test('unknown enqueue and interrupted enqueue stay locked',()=>{
  for (const interrupted of [true,false]) {
    const db=new Ledger(':memory:')
    const q=send()
    if (interrupted) assert.throws(()=>submit(db,c,q,{},()=>base,()=>{throw Error('lost')}),/lost/)
    else assert.equal(submit(db,c,q,{},()=>base,()=>'unknown').state,'uncertain')
    assert.equal(db.active(c.relay),q.id)
    assert.throws(()=>submit(db,c,send(),{},()=>base,()=>assert.fail()),/PENDING_REQUEST/)
    db.close()
  }
})

test('preflight DB failure is distinguished from an uncertain enqueue',()=>{
  const db=new Ledger(':memory:')
  const q=send()
  const denied=()=>{throw Object.assign(Error('read denied'),{code:'CODEX_DB_UNAVAILABLE'})}
  assert.throws(()=>submit(db,c,q,{},denied,()=>assert.fail()),{stage:'before_reservation',code:'CODEX_DB_UNAVAILABLE'})
  assert.equal(db.get(q.id),undefined)
  const r=submit(db,c,q,{},()=>base,()=>'unknown')
  assert.equal(r.state,'uncertain')
  assert.equal(db.active(c.relay),q.id)
  db.close()
})
test('same id with modified request, non-queue input and fake completion cannot pass',async()=>{
  const q=read(), id=randomUUID()
  for (const trigger of ['queue','user']) {
    const t=new Trace({id:q.id,op:q.op,relay:c.relay,digest:hash(instruction(q))})
    t.add({type:'event_msg',payload:{type:'task_started',turn_id:id,turn_attribution:{turn_trigger:trigger}}})
    const text=instruction({...q,chat:randomUUID()})
    t.add({type:'event_msg',payload:{type:'item_completed',turn_id:id,thread_id:c.relay,item:{type:'UserMessage',content:[{text}]}}})
    t.add({type:'event_msg',payload:{type:'task_complete',turn_id:id,last_agent_message:'completed'}})
    const result=await t.result()
    assert.equal(result.error,trigger==='queue'?'CHANGED_REQUEST':undefined)
    assert(!result.data)
  }
})
test('invalid receipt cannot confirm delivery, stale answer after polling never passes',async()=>{
  const wrong=await simulate(send(),[list,page(anchor),{threadId:randomUUID()}])
  assert.equal(wrong.error,'BAD_RECEIPT')
  assert.equal(wrong.proof.arrival,'unconfirmed')
  const stale=await simulate(send(),flow(...Array(24).fill(page(anchor))))
  assert.equal(stale.error,'ANSWER_PENDING')
  assert.equal(stale.calls.filter(i=>i.tool==='send_message_to_thread').length,1)
  assert(!stale.data)
})
test('exact test scope filtering and no global read via directory-only profile',async()=>{
  const other={...row,id:randomUUID()}
  const q=request({...c,only:chat},'chats',{},randomUUID())
  const v=await simulate(q,[{threads:[row,other],nextCursor:null}])
  assert.deepEqual(v.data.chats.map(t=>t.id),[chat])
  assert.throws(()=>request({...c,project:'all'},'send',{chat,text:message,approved:true}),/DIRECTORY_ONLY/)
})

function temporaryRoot(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent,'gptmulti-test-'))
  t.after(()=>{
    const dir = fs.realpathSync(root)
    assert.equal(path.dirname(dir),parent)
    assert(path.basename(dir).startsWith('gptmulti-test-'))
    fs.rmSync(dir,{recursive:true,force:false})
  })
  return root
}

test('custom installation paths are independent of user and installation directory',t=>{
  const root = temporaryRoot(t)
  const exe = path.join(root,'codex.exe')
  fs.writeFileSync(exe,'fixture only')
  const home = path.join(root,'環境 A')
  assert.deepEqual(installPaths({exe,home},{CODEX_HOME:root},root),{exe,home})
  assert.deepEqual(installPaths({exe},{CODEX_HOME:home},root),{exe,home})
  assert.throws(()=>installPaths({exe,home:'relative'}),/ABSOLUTE_HOME_REQUIRED/)
  assert.throws(()=>installPaths({exe:'codex.exe',home}),/CODEX_EXE_REQUIRED/)
})

test('clean distribution supports setup and status with synthetic Codex stores',t=>{
  const root = temporaryRoot(t)
  const home = path.join(root,'mock home')
  const exe = path.join(root,'codex.exe')
  fs.writeFileSync(exe,'never executed')
  for (const file of files) {
    const out = path.join(root,file)
    fs.mkdirSync(path.dirname(out),{recursive:true})
    fs.copyFileSync(path.resolve(import.meta.dirname,'..',file),out)
  }
  assert(!fs.existsSync(path.join(root,'.gptmulti')))
  assert.equal(spawnSync(process.execPath,['tools/check-release.mjs'],{cwd:root}).status,0)
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true})
  const log = path.join(home,'sessions','rollout-'+c.relay+'.jsonl')
  fs.writeFileSync(log,JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n')
  const state = new DatabaseSync(path.join(home,'state_5.sqlite'))
  state.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, originator TEXT, archived INTEGER)')
  state.prepare('INSERT INTO threads VALUES(?,?,?,0)').run(c.relay,log,'Codex Desktop')
  state.close()
  const queue = new DatabaseSync(path.join(home,'queue_1.sqlite'))
  queue.exec('CREATE TABLE queued_items(thread_id TEXT)')
  queue.prepare('INSERT INTO queued_items VALUES (?)').run(randomUUID())
  queue.close()
  const cli = (...args)=>{
    const result=spawnSync(process.execPath,['.agents/skills/gptmulti/scripts/cli.mjs',...args],
      {cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,CODEX_HOME:home}})
    return JSON.parse(result.stdout)
  }
  assert.equal(cli('status').error,'PROFILE_NOT_FOUND')
  const args=['init','--home',home,'--exe',exe,'--relay',c.relay,'--project','none']
  assert.equal(cli(...args).error,'TEST_TARGET_REQUIRED')
  assert.equal(cli(...args,'--only',chat).status.pending,0)
  assert.equal(cli(...args,'--only',randomUUID()).error,'RELAY_ALREADY_BOUND')
  assert.equal(cli('setup').step,'configured')
  assert.equal(cli('setup').profile,'test')
  const status=cli('status')
  assert.equal(status.only,chat)
  assert.equal(status.last,'idle')
  assert.equal(status.timeout,120)
  assert.equal(status.active,null)
  assert.deepEqual(cli('history').requests,[])
})

test('arbitrary Unicode titles work without changing the configured scope',async()=>{
  const custom="検証用チャット 'A'"
  const q=request(c,'resolve',{title:custom},randomUUID())
  const v=await simulate(q,[{threads:[{...row,title:custom}],nextCursor:null}])
  assert.equal(v.data.unique,true)
  assert.equal(v.data.matches[0].id,chat)
})

test('release scan detects synthetic identifiers and sensitive content without echoing it',()=>{
  for (const value of [randomUUID(),c.project,['sample','example.invalid'].join('@'),
    ['D:', 'fixture', 'sample'].join('/'),['Bearer','z'.repeat(24)].join(' '),
    ['cookie','x'.repeat(18)].join('='),['codex','//threads/'].join(':')]) {
    assert(findings(value).length > 0)
    assert(!findings(value).includes(value))
  }
  assert.deepEqual(findings('GPTMulti Test Chat'),[])
  assert(files.every(file=>!file.includes('.gptmulti/') && !file.endsWith('.sqlite')))
})

test('workspace install contains the guide, license and runtime without repository files',t=>{
  const root = temporaryRoot(t)
  const prefix = '.agents/skills/gptmulti/'
  const dir = path.join(root,prefix)
  const bundle = files.filter(file=>file.startsWith(prefix))
  assert.equal(bundle.length,6)
  for (const file of bundle) {
    const out = path.join(root,file)
    fs.mkdirSync(path.dirname(out),{recursive:true})
    fs.copyFileSync(path.resolve(import.meta.dirname,'..',file),out)
  }
  verifySkill(dir)
  assert.match(fs.readFileSync(path.join(dir,'SKILL.md'),'utf8'),/\(GUIDE\.md\)/)
  assert.match(fs.readFileSync(path.join(dir,'GUIDE.md'),'utf8'),/step=confirm/)
  const home = path.join(root,'mock home')
  const cli = (...args)=>{
    const result = spawnSync(process.execPath,[prefix+'scripts/cli.mjs',...args],
      {cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,CODEX_HOME:home}})
    const out = JSON.parse(result.stdout)
    assert.equal(result.status,out.error ? 1 : 0)
    return out
  }
  const first = cli('setup')
  assert.equal(first.workspace,path.basename(root))
  assert.equal(first.profile,'test')
  assert.equal(first.step,'relay')
  assert.match(first.question,/候補/)
  const invalid = cli('setup','--relay','中継用スレッドID')
  assert.equal(invalid.error,'INVALID_RELAY')
  assert.match(invalid.hint,/候補/)
  const next = ['setup','--relay',['codex:','','threads',c.relay].join('/')]
  assert.equal(cli(...next).step,'chat')
  assert.equal(cli(...next,'--only','テスト用チャットID').error,'INVALID_CHAT')
  const url = ['https:','','chatgpt.com'].join('/')
  const plain = [...next,'--only',url+'/c/'+chat]
  assert.equal(cli(...plain).step,'project')
  assert.equal(cli(...plain,'--project','none').project,'none')
  const project = url+'/g/'+c.project+'-test'
  assert.equal(cli(...plain,'--project',project+'/project').project,c.project)
  const args = [...next,'--only',project+'/c/'+chat+'?source=test']
  const draft = cli(...args)
  assert.equal(draft.step,'confirm')
  assert.equal(draft.relay,c.relay)
  assert.equal(draft.only,chat)
  assert.equal(draft.project,c.project)
  assert.equal(draft.timeout,120)
  assert.equal(cli(...args,'--project','none').error,'PROJECT_MISMATCH')
  assert.equal(cli(...next,'--only',c.relay).error,'SELF_TARGET')
  assert.equal(cli(...next,'--only',url+'/share/'+chat).error,'INVALID_CHAT')
  assert.deepEqual(fs.readdirSync(root),['.agents'])
  fs.mkdirSync(home)
  const state = new DatabaseSync(path.join(home,'state_5.sqlite'))
  state.exec('CREATE TABLE threads(id TEXT,name TEXT,title TEXT,updated_at INTEGER,originator TEXT,archived INTEGER)')
  const add = state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)')
  add.run(c.relay,null,title,50,'Codex Desktop',0)
  add.run(randomUUID(),null,'Archived',51,'Codex Desktop',1)
  add.run(randomUUID(),null,'Other',52,'CLI',0)
  state.close()
  assert.deepEqual(cli('relays').untrustedData,[{id:c.relay,title,updatedAt:50}])
  assert(!fs.existsSync(path.join(root,'.gptmulti')))
  const extra = path.join(dir,'.env')
  fs.writeFileSync(extra,'synthetic')
  assert.throws(()=>verifySkill(dir),/Unexpected/)
  fs.unlinkSync(extra)
  fs.unlinkSync(path.join(dir,'GUIDE.md'))
  assert.throws(()=>verifySkill(dir),/Incomplete/)
})

test('setup respects existing profiles and keeps the default limited to one chat',()=>{
  const profiles = ['qa','test']
  assert.equal(setupStep('test',{},['qa']).profile,'qa')
  assert.equal(setupStep('test',{},profiles).step,'profile')
  assert.equal(setupStep('qa',{profile:'qa'},profiles).step,'configured')
  assert.equal(setupStep('test',{relay:c.relay,project:'all'},[]).step,'chat')
  assert.equal(setupStep('catalog',{profile:'catalog',relay:c.relay,project:'all'},[]).step,'confirm')
})
