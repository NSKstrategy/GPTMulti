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
import { render, startPicker, lastSidebar, historyPages, pickerTab } from '../.agents/skills/gptmulti/scripts/panel.mjs'
import { register, selection, managedCodex, destinations, prepareInbox, inspectProject } from '../.agents/skills/gptmulti/scripts/sidebar.mjs'
import { taskManager } from '../.agents/skills/gptmulti/scripts/tasks.mjs'
import { clean } from '../.agents/skills/gptmulti/scripts/clean.mjs'
import { cleanView } from '../.agents/skills/gptmulti/scripts/clean-view.mjs'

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
test('an unassigned chat supports an approved prompt and reply in its own scope only',async()=>{
  const cfg={...c,project:'none',only:chat},params={chat,title,approved:true,text:message}
  const q=request(cfg,'send',params,randomUUID(),120)
  const unassigned={...row,projectId:null}
  const before=page(anchor),after=page(turn,anchor)
  before.thread.projectId=after.thread.projectId=null
  const v=await simulate(q,[{threads:[row,unassigned],nextCursor:null},before,{threadId:chat},after])
  assert.equal(v.calls.filter(x=>x.tool==='send_message_to_thread').length,1)
  assert.deepEqual(v.calls[2].arguments,{threadId:chat,prompt:message})
  assert.equal(v.proof.arrival,'confirmed')
  assert.equal(v.data.answer,turn.items[1].text)
  assert.throws(()=>request({...cfg,project:'all',only:undefined},'send',params,randomUUID(),120),/DIRECTORY_ONLY/)
  assert.throws(()=>request(cfg,'send',{...params,approved:false},randomUUID(),120),/EXPLICIT_PERMISSION/)
  const moved=await simulate(q,[list])
  assert(!moved.calls.some(x=>x.tool==='send_message_to_thread'))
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
  assert.equal(cli('clean').permanentDeletes,0)
  assert(!fs.existsSync(path.join(root,'.gptmulti')))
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
  const priv=path.join(root,'.gptmulti'),file=path.join(priv,'test.json')
  const original=fs.readFileSync(file,'utf8')
  const cleanup=(...args)=>JSON.parse(spawnSync(process.execPath,
    ['.agents/skills/gptmulti/scripts/clean.mjs',...args],{cwd:root,encoding:'utf8',windowsHide:true}).stdout)
  const reset=['reset','--profile','test']
  const approve=plan=>['--approved','--confirm',plan.confirm]
  const other=path.join(priv,'other.json')
  const alternate=JSON.stringify({...JSON.parse(original),profile:'other',relay:randomUUID()})
  fs.writeFileSync(other,alternate)
  const before=fs.readdirSync(priv)
  assert.equal(cleanup().profiles.length,2)
  const scratch=temporaryRoot(t)
  const preview=(...args)=>JSON.parse(spawnSync(process.execPath,
    ['.agents/skills/gptmulti/scripts/cli.mjs','clean',...args,'--inline','--lang','ja'],
    {cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,ORCA_CHAT_SCRATCH_DIR:scratch}}).stdout)
  const view=p=>{
    const name=/^::orca-visual\{file="(clean-[a-f0-9-]+\.html)"\}$/.exec(p.visual)[1]
    return fs.readFileSync(path.join(scratch,name),'utf8')
  }
  const inventory=view(preview('list'))
  assert(inventory.includes('現在の設定')&&inventory.includes('other.json'))
  const plan=preview(...reset)
  const html=view(plan)
  assert(html.includes('設定を退避')&&html.includes('完全削除 0 件'))
  assert(!html.includes(plan.confirm)&&!html.includes(c.relay))
  assert.equal(preview(...reset,...approve(plan)).error,'PREVIEW_ONLY')
  assert.equal(fs.readdirSync(scratch).length,2)
  assert.equal(plan.preview,true)
  assert.equal(plan.permanentDeletes,0)
  assert.equal(plan.source,fs.realpathSync.native(file))
  assert.deepEqual(fs.readdirSync(priv),before)
  assert.equal(cleanup(...reset,'--approved').error,'PREVIEW_REQUIRED')
  assert.equal(cleanup(...reset,'--confirm',plan.confirm).error,'PREVIEW_REQUIRED')
  assert.equal(cleanup(...reset,'--approved','--confirm','1000000000000-'+hash('x')).error,'PREVIEW_EXPIRED')
  fs.writeFileSync(file,original+' ')
  assert.equal(cleanup(...reset,...approve(plan)).error,'PREVIEW_CHANGED')
  fs.writeFileSync(file,original)
  const busy=new DatabaseSync(path.join(home,'queue_1.sqlite'))
  busy.prepare('INSERT INTO queued_items VALUES (?)').run(c.relay)
  assert.throws(()=>clean(root,[...reset,...approve(plan)]),/RELAY_BUSY_OR_UNKNOWN/)
  busy.prepare('DELETE FROM queued_items WHERE thread_id=?').run(c.relay)
  busy.close()
  const ledger=new Ledger(path.join(priv,'ledger.sqlite'))
  const id=randomUUID()
  ledger.reserve({id,relay:c.relay,op:'read',offset:0,digest:'x',fingerprint:'x'})
  ledger.update(id,'uncertain',{})
  assert.throws(()=>clean(root,[...reset,...approve(plan)]),/PENDING_REQUEST/)
  ledger.update(id,'completed',{})
  ledger.close()
  assert.equal(fs.readFileSync(file,'utf8'),original)
  assert.equal(cli('clean',...reset,...approve(plan)).verified,true)
  assert(!fs.existsSync(file))
  assert.equal(cli('setup','--profile','test').step,'relay')
  assert.equal(fs.readFileSync(plan.destination,'utf8'),original)
  assert.equal(cleanup().backups[0].target,plan.backup)
  const restore=['restore','--profile','test','--target',plan.backup]
  fs.writeFileSync(other,JSON.stringify({...JSON.parse(original),profile:'other'}))
  assert.throws(()=>clean(root,restore),/RELAY_ALREADY_BOUND/)
  fs.writeFileSync(other,alternate)
  const undo=clean(root,restore)
  fs.writeFileSync(plan.destination,original+' ')
  assert.throws(()=>clean(root,[...restore,...approve(undo)]),/BACKUP_CHANGED/)
  fs.writeFileSync(plan.destination,original)
  assert.equal(cli('clean',...restore,...approve(undo)).verified,true)
  assert.equal(cleanup(...restore,...approve(undo)).error,'PROFILE_EXISTS')
  assert.equal(fs.readFileSync(file,'utf8'),original)
  assert.equal(fs.readFileSync(other,'utf8'),alternate)
  assert.equal(fs.readFileSync(plan.destination,'utf8'),original)
  assert.equal(cli('history').requests[0].id,id)
})

test('cleanup preview renders text only in three languages and omits approval data',()=>{
  const p={preview:true,permanentDeletes:0,action:'hide',undo:'show',workspace:'Demo',profile:'demo',
    confirm:randomUUID(),expires:Date.now()+20000,project:{name:'Project',path:'Folder',
      workspaces:[{name:'</li><script>throw 1</script>'},{name:'Planning'}]}}
  for(const [lang,title] of [['ja','プロジェクトを非表示'],['en','Hide project'],['zh','隐藏项目']]){
    const html=cleanView(p,lang)
    assert(html.includes(title)&&html.includes('Planning'))
    assert(html.includes('&lt;script&gt;')&&!html.includes(p.confirm))
    assert.doesNotMatch(html,/<(?:script|form|button|iframe|a)\b/i)
    assert.match(html,/default-src 'none'/)
  }
  assert.throws(()=>cleanView({...p,preview:false}),/PREVIEW_ONLY/)
  assert.throws(()=>cleanView({...p,permanentDeletes:1}),/PREVIEW_ONLY/)
})

test('cleanup rejects bulk actions, missing scopes, path input and foreign locks',t=>{
  const root=temporaryRoot(t)
  const call=(...args)=>clean(root,args,()=>assert.fail('unexpected runtime'))
  assert.equal(call().preview,true)
  assert(!fs.existsSync(path.join(root,'.gptmulti')))
  assert.throws(()=>call('purge'),/INVALID_ACTION/)
  assert.throws(()=>call('reset'),/BAD_PROFILE/)
  assert.throws(()=>call('reset','--profile','..'),/BAD_PROFILE/)
  assert.throws(()=>call('reset','--profile','demo','--profile','demo'),/REPEATED_ARGUMENT/)
  assert.throws(()=>call('reset','--profile','demo','--all'),/INVALID_ARGUMENTS/)
  assert.throws(()=>call('hide','--profile','demo','--target','../work'),/INVALID_TARGET/)
  const priv=path.join(root,'.gptmulti'),lock=path.join(priv,'maintenance.lock')
  fs.mkdirSync(priv)
  fs.writeFileSync(lock,'another operation')
  assert.throws(()=>call('reset','--profile','demo'),/MAINTENANCE_LOCKED/)
  assert.equal(fs.readFileSync(lock,'utf8'),'another operation')
})

test('cleanup will not traverse a redirected private directory',t=>{
  const root=temporaryRoot(t),other=temporaryRoot(t)
  try {fs.symlinkSync(other,path.join(root,'.gptmulti'),process.platform==='win32'?'junction':'dir')}
  catch(e) {
    if(e.code==='EPERM')return t.skip('This sandbox denies creating test junctions')
    throw e
  }
  assert.throws(()=>clean(root,['reset','--profile','demo']),/UNSAFE_DIRECTORY/)
  assert.deepEqual(fs.readdirSync(other),[])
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
  assert.equal(bundle.length,12)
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

const boardRows=()=>[
  {id:randomUUID(),title:'同名',project:c.project,projectTitle:'試験 A',state:'active',unread:true},
  {id:randomUUID(),title:'同名',project:c.project,projectTitle:'試験 A',state:'idle',unread:false},
  {id:randomUUID(),title:'単独',project:'none',projectTitle:null,state:'unknown',unread:true}
]
test('sidebar only lists ChatGPT metadata with independent status and unread flags',async()=>{
  const query=request({...c,project:'all'},'sidebar',{cursor:'offset'},randomUUID())
  const reports=[{projects:[{projectId:c.project,projectKind:'chatgpt',label:'試験 A'}]},
    {threads:[{...row,status:'active',isUnread:true},{...row,id:randomUUID(),projectId:null}],nextCursor:'more'}]
  const {calls,data}=await simulate(query,reports)
  assert.deepEqual(calls.map(x=>x.tool),['list_projects','list_threads'])
  assert.equal(calls[1].arguments.cursor,'offset')
  assert.equal(data.nextCursor,'more')
  assert.equal(data.chats[0].projectTitle,'試験 A')
  assert.equal(data.chats[0].state,'active')
  assert.equal(data.chats[0].unread,true)
  assert.equal(data.chats[1].project,'none')
  assert(!JSON.stringify(data).includes('summary'))
  const scoped=await simulate({...query,project:c.project,only:row.id},reports)
  assert.equal(scoped.data.chats.length,1)
  assert.equal(scoped.calls[1].arguments.projectId,c.project)
  const sendInjected=await simulate(query,reports,x=>{x[1].tool='send_message_to_thread'})
  assert(!sendInjected.data)
})
test('invalid or ambiguous selection refuses the entire batch before any write',t=>{
  const rows=boardRows(),root=temporaryRoot(t)
  assert.equal(selection(rows,[1,3]).length,2)
  for(const list of [[0],[4],[1,1],[],['2'],[1.2]]) {
    assert.throws(()=>register(root,'demo',rows,list,()=>assert.fail('no Orca call')),
      /INVALID_SELECTION/)
  }
  assert.deepEqual(fs.readdirSync(root),[])
  assert.throws(()=>selection([{...rows[0],projectTitle:null}],[1]),/INCOMPLETE_CHAT/)
  assert.throws(()=>selection([{...rows[0],id:'bad'}],[1]),/INCOMPLETE_CHAT/)
})
test('picker treats title markup and replacement syntax as data and hides service identifiers',()=>{
  const rows=boardRows()
  rows[0].title='</script><script>throw 42</script>$&'
  const page=render({id:randomUUID(),created:Date.now(),rows},{lang:'ja'})
  assert(!page.includes('<script>throw'))
  assert(!page.includes(rows[0].id))
  assert(!page.includes(c.project))
  const payload=JSON.parse(page.split('id="payload" type="application/json">')[1].split('</script>')[0])
  assert.equal(payload.rows[0].title,rows[0].title)
  assert.equal(payload.rows[2].allowed,true)
  assert.equal(payload.rows[2].none,true)
  assert.equal(payload.live,false)
})
test('one sidebar request follows every batch and keeps stable numbers across filters',async()=>{
  const q=request({...c,project:'all'},'sidebar',{},randomUUID())
  delete q.desktop // Replay the previous local-only protocol.
  const rows=Array.from({length:404},(_,i)=>({...row,id:randomUUID(),projectId:i<30?c.project:null,
    status:i===403?'active':'idle',isUnread:i===201,updatedAt:1000-i}))
  const batches=Array.from({length:9},(_,i)=>({threads:rows.slice(i*50,i*50+50),nextCursor:i===8?null:'next'+i}))
  const projects=[{projectKind:'chatgpt',projectId:c.project,label:'Group'}]
  const {calls,data}=await simulate(q,[{projects},...batches,{threads:[],nextCursor:null}])
  assert.equal(data.total,404)
  assert.equal(data.batches,9)
  assert.equal(data.nextCursor,null)
  assert.equal(calls.filter(x=>x.tool==='list_projects').length,1)
  assert.deepEqual(calls.slice(1,-1).map(x=>x.arguments.cursor),[undefined,...batches.slice(0,-1).map(x=>x.nextCursor)])
  assert.deepEqual(data.chats.map(x=>x.id),rows.map(x=>x.id))
  const html=render({id:q.id,total:data.total,rows:data.chats},{live:true,lang:'ja'})
  const payload=JSON.parse(html.split('id="payload" type="application/json">')[1].split('</script>')[0])
  assert.equal(payload.total,404)
  const fn=html.slice(html.indexOf('function windowOf('),html.indexOf('function changePage('))
  const view=runInNewContext(fn+';windowOf')
  assert.equal(view(payload.rows,0).last,50)
  assert.equal(view(payload.rows,1).first,51)
  const last=view(payload.rows,8)
  assert.equal(last.items.length,4)
  assert.equal(last.items[3].n,404)
  assert.equal(last.count,9)
  assert.equal(view(payload.rows.filter(x=>x.state==='active'),8).items[0].n,404)
  assert.equal(view(payload.rows.filter(x=>x.unread),0).items[0].n,202)
  assert.equal(view([],0).last,0)
  assert(!html.includes(rows[403].id))
})

test('Japanese IME input filters before or at commit, with no trailing input required',()=>{
  const html=render({rows:[],id:randomUUID()},{lang:'ja'})
  const src=html.slice(html.indexOf('function bindSearch('),html.indexOf('const resetSearch='))
  const bind=runInNewContext(src+';bindSearch')
  const field=Object.assign(new EventTarget(),{value:''}),seen=[]
  const reset=bind(field,()=>seen.push(field.value))
  const emit=(type,composing=false)=>field.dispatchEvent(Object.assign(new Event(type),{isComposing:composing}))
  field.value='画面'
  emit('input',true)
  assert.deepEqual(seen,['画面'])
  field.value='画面遷移図'
  emit('compositionend')
  assert.equal(seen.at(-1),'画面遷移図')
  emit('input')
  emit('change')
  assert.equal(seen.length,2)
  field.value=''
  reset()
  field.value='画面遷移図'
  emit('input',true)
  emit('compositionend')
  assert.deepEqual(seen,['画面','画面遷移図','','画面遷移図'])
  field.value=''
  emit('search')
  assert.equal(seen.at(-1),'')
})

test('project selection and text search include read Codex, unread filters remain explicit',()=>{
  const html=render({id:randomUUID(),rows:[],total:0},{lang:'ja'})
  const section=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)))
  const code=section('function projectChoices(','const choices=projectChoices')+
    section('function fold(','const indexByRow=')+
    section('function inProject(','const inSearch=')+
    section('const matches=','const group=')
  const projectFilter={value:''}
  const {projectChoices,matches}=runInNewContext(code+
    'const inSearch=r=>inProject(r,projectFilter.value)&&containsAll(searchText(r,""),keywords("引継"));({projectChoices,matches})',{projectFilter})
  const a={group:1,title:'引継ぎ',codex:true,unread:false,projectTitle:'Project'}
  const b={...a,group:2,codex:false,unread:true}
  const c={...a,title:'引継ぎ２',unread:true}
  assert.deepEqual(Array.from(projectChoices([a,b,c]),it=>it.count),[2,1])
  const filter=mode=>[a,b,c].filter(r=>matches(r,mode))
  assert.deepEqual(filter('all'),[a,b,c])
  assert.deepEqual(filter('unread'),[b,c])
  assert.deepEqual(filter('codex'),[c])
  projectFilter.value='1'
  assert.deepEqual(filter('all'),[a,c])
  assert.deepEqual(filter('unread'),[c])
})

test('local search matches across metadata and pages without matching the generated inbox',()=>{
  const rows=Array.from({length:105},(_,i)=>({...boardRows()[2],title:'Task '+i}))
  rows[100]={...rows[100],title:'引継ぎ２ （GPTMulti）',unread:false}
  rows[104]={...rows[104],project:'codex-'+randomUUID(),projectTitle:'改善チーム',source:'codex',title:'引継ぎ2 [a+b]'}
  const html=render({rows,total:rows.length,created:Date.now(),id:randomUUID()},{lang:'ja'})
  const data=JSON.parse(html.split('id="payload" type="application/json">')[1].split('</script>')[0])
  const fn=html.slice(html.indexOf('function fold('),html.indexOf('const indexByRow='))+
    html.slice(html.indexOf('function windowOf('),html.indexOf('function changePage('))
  const {keywords,searchText,containsAll,windowOf}=runInNewContext(fn+';({keywords,searchText,containsAll,windowOf})')
  const results=q=>data.rows.filter(r=>containsAll(searchText(r,'未所属'),keywords(q)))
  assert.equal(results('　 ').length,105)
  assert.equal(results('引継ぎ2').length,2)
  assert.equal(windowOf(results('ＧＰＴｍｕｌｔｉ　引継ぎ2'),0).items[0].n,101)
  assert.deepEqual(results('改善 コーデックス').map(r=>r.n),[])
  assert.deepEqual(results('改善　CODEX [a+b]').map(r=>r.n),[105])
  assert.deepEqual(results('未所属 chatgpt ２').filter(r=>r.unread).map(r=>r.n),[3,13,21,22,23,24,25,26,27,28,29,30,33,43,53,63,73,83,93,103])
  assert.equal(results('.*').length,0)
  assert.equal(selection(rows,[results('改善')[0].n])[0].id,rows[104].id)
})

test('search excludes nonmatching unread rows from bulk actions and keeps prior selections',()=>{
  const html=render({rows:[],total:0,id:randomUUID()},{lang:'ja'})
  const fn=html.slice(html.indexOf('const candidates=()'),html.indexOf('bulk.onclick='))
  const rows=Array.from({length:5},(_,i)=>({n:i+1,none:true,unread:true}))
  rows[4].none=false
  const selected=new Set([1])
  const candidates=runInNewContext(fn+';candidates',{cfg:{rows},mode:'unread',selected,
    available:r=>r.n!==4,inSearch:r=>r.n>=3})
  assert.deepEqual(Array.from(candidates(),r=>r.n),[3])
  assert.deepEqual([...selected],[1])
})

test('sort all matching rows before paging, keep original IDs, tie order and undated rows last',()=>{
  const rows=Array.from({length:106},(_,i)=>({...boardRows()[2],title:'Task '+(i+1),
    unread:i%2===1,updatedAt:1700000000+i}))
  const html=render({rows,total:rows.length,created:Date.now(),id:randomUUID()},{lang:'ja'})
  const data=JSON.parse(html.split('id="payload" type="application/json">')[1].split('</script>')[0])
  const code=html.slice(html.indexOf('function windowOf('),html.indexOf('function changePage('))+
    html.slice(html.indexOf('const timeOf='),html.indexOf('const formatTime='))+
    html.slice(html.indexOf('function sortRows('),html.indexOf('function drawPages('))
  const {sortRows,windowOf}=runInNewContext(code+';({sortRows,windowOf})',{projectLabel:r=>r.workspace||r.projectTitle})
  const order=(list,k,d=false)=>Array.from(sortRows(list,k,d,new Intl.Collator('ja',{numeric:true}).compare))
  const ns=items=>items.map(r=>r.n)
  const before=ns(data.rows)
  const filtered=data.rows.filter(r=>r.unread)
  const sorted=order(filtered,'date',true)
  assert.equal(windowOf(sorted,0).items[0].n,106)
  assert.deepEqual(ns(windowOf(sorted,1).items),[6,4,2])
  assert.equal(order(data.rows,'title',true)[0].n,106)
  assert.deepEqual(ns(data.rows),before)
  assert.equal(selection(rows,[sorted[0].n])[0].id,rows[105].id)
  const small=[{n:1,title:'Task 10',updatedAt:1700000000,state:'idle',workspace:'B'},
    {n:2,title:'Task 2',updatedAt:1700000000000,state:'active',codex:true,projectTitle:'A'},
    {n:3,title:'',state:'idle',unread:true,projectTitle:'C'}]
  assert.deepEqual(ns(order(small,'title')),[2,1,3])
  assert.deepEqual(ns(order(small,'title',true)),[1,2,3])
  assert.deepEqual(ns(order(small,'status')),[2,3,1])
  assert.deepEqual(ns(order(small,'type')),[1,3,2])
  assert.deepEqual(ns(order(small,'project')),[2,1,3])
  assert.deepEqual(ns(order(small,'date',true)),[1,2,3])
  assert.deepEqual(ns(order(small,'')),[1,2,3])
})

test('full sidebar accepts empty filtered batches but refuses incomplete or repeated evidence',async()=>{
  const q=request({...c,project:'none'},'sidebar',{},randomUUID())
  const p={projects:[]},a={threads:[row],nextCursor:'n'},b={threads:[{...row,projectId:null}],nextCursor:null}
  const first=await simulate(q,[p,a,b])
  assert.equal(first.data.total,1)
  assert.equal(first.data.chats[0].project,'none')
  assert.equal((await simulate(q,[p,a,a])).error,'CURSOR_LOOP')
  assert.equal((await simulate(q,[p,a])).error,'MISSING_EVIDENCE')
  assert.equal((await simulate(q,[p,{...b,nextCursor:'n'},b])).error,'DUPLICATE_THREAD')
  assert.equal((await simulate(q,[p,a,b],calls=>calls[2].arguments.cursor='wrong')).error,'TOOL_MISMATCH')
  assert.equal((await simulate(q,[p,{threads:[],nextCursor:null}])).data.total,0)
  const legacy={...q}
  delete legacy.full
  assert.equal((await simulate(legacy,[p,a])).data.nextCursor,'n')
  const many=Array.from({length:32},(_,i)=>({threads:[],nextCursor:'p'+i}))
  assert.equal((await simulate(q,[p,...many,b])).data.total,1)
})

test('full picker opens a three-digit row and submits stable numbers from multiple pages',async t=>{
  const rows=Array.from({length:404},()=>boardRows()[0])
  rows[403]=boardRows()[2]
  const p=await startPicker('test',n=>selection(rows,n),5000,10000,rows)
  t.after(p.cancel)
  const link=await fetch(p.url+'/chat/404',{redirect:'manual'})
  assert.equal(link.status,302)
  assert(link.headers.get('location').endsWith(rows[403].id))
  const numbers=rows.slice(0,403).map((_,i)=>i+1)
  const post=await fetch(p.url,{method:'POST',headers:{origin:new URL(p.url).origin,
    'Content-Type':'application/json'},body:JSON.stringify({numbers,cancel:false})})
  assert.equal((await post.json()).count,403)
  assert.equal((await p.result).confirmed[402].id,rows[402].id)
})

test('history pages use verified cursors, cache back/forward and reset on refresh',async()=>{
  const page=(count,cursor)=>({rows:Array(count),more:!!cursor,cursor})
  const calls=[],build=board=>({board})
  const pages=historyPages(page(50,'second'),async cursor=>{
    calls.push(cursor)
    return cursor==='second'?page(0,'third'):cursor==='third'?page(4,null):page(2,'fresh')
  },build)
  await assert.rejects(pages.move('previous'),/NO_PAGE/)
  await pages.move('next')
  assert.equal(pages.info().offset,50)
  await pages.move('next')
  assert.equal(pages.info().number,3)
  assert.equal(pages.info().offset,50)
  await assert.rejects(pages.move('next'),/NO_PAGE/)
  await pages.move('previous')
  await pages.move('next')
  await pages.move('refresh')
  assert.deepEqual(calls,['second','third',null])
  assert.deepEqual(pages.info(),{number:1,offset:0,previous:false,scope:'all'})
  const loop=historyPages({...page(2,'same'),continuation:true},async()=>page(2,'same'),build)
  assert.equal(loop.info().number,null)
  await assert.rejects(loop.move('next'),/CURSOR_LOOP/)
  assert.equal(loop.current().board.cursor,'same')
})

test('paged picker binds rows to one visit, isolates actions and prevents overlapping loads',async t=>{
  const registered=[],tracked=[],pending=Promise.withResolvers()
  const board=(n,cursor)=>({n,rows:boardRows(),created:Date.now(),more:!!cursor,cursor})
  const build=b=>({board:b,rows:b.rows,html:s=>JSON.stringify(s),
    manager:{list:()=>[],change:d=>{tracked.push([b.n,d.n]);return []}},
    apply:ns=>{registered.push([b.n,ns]);return ns}})
  const started=Promise.withResolvers()
  const pages=historyPages(board(1,'test'),cursor=>{started.resolve();return cursor?pending.promise:board(3)},build)
  const a=pages.current()
  const picker=await startPicker(a.html,a.apply,5000,20000,a.rows,a.manager,pages)
  t.after(picker.cancel)
  const get=async()=>await (await fetch(picker.url)).json()
  const post=(s,d)=>fetch(picker.url,{method:'POST',headers:{
    origin:new URL(picker.url).origin,'Content-Type':'application/json'},body:JSON.stringify({...d,pageKey:s.pageKey})})
  const first=await get()
  const next={navigate:'next'},add={cancel:false,numbers:[1]}
  assert.equal((await post(first,{...next,cursor:'hostile'})).status,400)
  assert.equal((await post(first,{navigate:'send'})).status,400)
  const go=post(first,next)
  await started.promise
  assert.equal((await post(first,next)).status,409)
  assert.equal((await post(first,add)).status,409)
  pending.resolve(board(2))
  assert.equal((await go).status,200)
  const second=await get()
  assert.equal(second.navigation.number,2)
  assert.equal((await post(first,add)).status,409)
  const open=s=>fetch(picker.url+'/chat/'+s.pageKey+'/3',{redirect:'manual'})
  assert.equal((await open(first)).status,404)
  assert.equal((await open(second)).headers.get('location'),['https:','','chatgpt.com','c',pages.current().rows[2].id].join('/'))
  assert.equal((await post(second,{action:'track',n:3})).status,200)
  assert.deepEqual(tracked,[[2,3]])
  assert.equal((await post(second,add)).status,200)
  assert.deepEqual(registered,[[2,[1]]])
  await post(second,{navigate:'previous'})
  const back=await get()
  assert.equal(back.until,first.until)
  assert.notEqual(back.pageKey,first.pageKey)
  assert.equal((await post(first,add)).status,409)
  await post(back,next)
  assert.equal((await get()).state,'done')
  await post(await get(),{navigate:'refresh'})
  const fresh=await get()
  assert.equal(fresh.state,'ready')
  assert.equal(fresh.navigation.number,1)
  assert.equal((await post(fresh,add)).status,200)
  assert.deepEqual(registered,[[2,[1]],[3,[1]]])
})

test('picker pagination renders localized controls without exposing service cursors',()=>{
  const rows=boardRows().map(r=>({...r,updatedAt:1000}))
  for(const lang of ['ja','en','zh']){
    const html=render({id:randomUUID(),rows,cursor:'opaque-private-cursor',more:true},{live:true,lang})
    assert(!html.includes('opaque-private-cursor'))
    assert(html.includes('id="paging"')&&html.includes('id="bottom"'))
    assert(html.includes('最新に更新')&&html.includes('Refresh latest')&&html.includes('刷新到最新'))
    assert.doesNotThrow(()=>new Function(html.split('<script>')[1].split('</script>')[0]))
  }
})

test('loopback rejects cross-origin updates and handles one explicit local selection',async t=>{
  const events=[]
  const picker=await startPicker('local',n=>{events.push(n);return n},3000)
  t.after(picker.cancel)
  assert.equal(await (await fetch(picker.url)).text(),'local')
  const sendPick=origin=>fetch(picker.url,{method:'POST',headers:{origin,'Content-Type':'application/json'},
    body:JSON.stringify({numbers:[1,2],cancel:false})})
  assert.equal((await sendPick('null')).status,403)
  assert.deepEqual(events,[])
  const accepted=await sendPick(new URL(picker.url).origin)
  assert.equal((await accepted.json()).count,2)
  assert.equal((await picker.result).ok,true)
  assert.deepEqual(events,[[1,2]])
})
test('cancelling the picker never applies a selection',async t=>{
  const picker=await startPicker('test',()=>assert.fail('unexpected write'),3000)
  t.after(picker.cancel)
  await fetch(picker.url,{method:'POST',headers:{origin:new URL(picker.url).origin,'Content-Type':'application/json'},
    body:JSON.stringify({numbers:[],cancel:true})})
  assert.deepEqual(await picker.result,{ok:true,cancelled:true})
})
test('follow-ups persist across lists, isolate profiles, and release only a local reference',t=>{
  const root=temporaryRoot(t),priv=path.join(root,'.gptmulti'),rows=boardRows()
  fs.mkdirSync(priv)
  const cfg={...c,profile:'catalog',project:'all',home:root,exe:path.join(root,'codex.exe'),timeout:120}
  const save=v=>fs.writeFileSync(path.join(priv,v.profile+'.json'),JSON.stringify(v))
  save(cfg)
  let verified=0
  const manager=taskManager(root,'catalog',rows,()=>verified++)
  assert.deepEqual(manager.list(),[])
  assert(!fs.existsSync(path.join(priv,'followups.sqlite')))
  assert.throws(()=>manager.change({action:'track',n:1}),/OUT_OF_SCOPE/)
  assert.throws(()=>manager.change({action:'track',n:9}),/INVALID_SELECTION/)
  const [first]=manager.change({action:'track',n:3})
  assert.equal(verified,1)
  assert.equal(first.title,rows[2].title)
  assert(!JSON.stringify(first).includes(rows[2].id))
  assert.equal(first.state,'doing')
  assert.equal(manager.change({action:'track',n:3}).length,1)
  const later=taskManager(root,'catalog')
  assert.equal(later.list()[0].ref,first.ref)
  assert.equal(later.list()[0].n,undefined)
  assert.equal(later.open(first.ref),['https:','','chatgpt.com','c',rows[2].id].join('/'))
  save({...cfg,profile:'another',relay:randomUUID()})
  const other=taskManager(root,'another')
  assert.deepEqual(other.list(),[])
  assert.throws(()=>other.open(first.ref),/TASK_CHANGED/)
  const [second]=later.change({...first,action:'waiting'})
  assert.equal(second.state,'waiting')
  assert.throws(()=>later.change({...first,action:'release'}),/TASK_CHANGED/)
  const [last]=later.change({...second,action:'done'})
  assert.equal(last.state,'done')
  assert.deepEqual(later.change({...last,action:'release'}),[])
  assert.throws(()=>later.open(first.ref),/TASK_CHANGED/)
  assert(!fs.existsSync(path.join(priv,'sidebar')))
  assert(!fs.existsSync(path.join(priv,'ledger.sqlite')))
  save({...cfg,project:'none'})
  assert.throws(()=>manager.change({action:'track',n:3}),/PROFILE_CHANGED/)
})

test('tracking is local, accepts only same-origin actions and does not consume sidebar registration',async t=>{
  const root=temporaryRoot(t),priv=path.join(root,'.gptmulti'),rows=boardRows()
  fs.mkdirSync(priv)
  fs.writeFileSync(path.join(priv,'qa.json'),JSON.stringify({...c,project:'all',home:root,exe:path.join(root,'codex.exe')}))
  const manager=taskManager(root,'qa',rows)
  const events=[]
  const picker=await startPicker(s=>JSON.stringify(s),n=>{events.push(n);return n},5000,9000,rows,manager)
  t.after(picker.cancel)
  const post=(body,origin=new URL(picker.url).origin)=>fetch(picker.url,{method:'POST',
    headers:{origin,'Content-Type':'application/json'},body:JSON.stringify(body)})
  const track={action:'track',n:3}
  assert.equal((await post(track,'null')).status,403)
  assert.equal((await post({...track,n:1})).status,409)
  assert.equal((await post({...track,numbers:[1],cancel:false})).status,400)
  const payload=await (await post(track)).json()
  assert.equal(payload.tasks.length,1)
  const task=payload.tasks[0]
  const open=await fetch(picker.url+'/task/'+task.ref,{redirect:'manual'})
  assert.equal(open.status,302)
  assert.equal(open.headers.get('location'),manager.open(task.ref))
  assert.equal((await (await fetch(picker.url)).json()).tasks[0].ref,task.ref)
  assert.deepEqual(events,[])
  assert.equal((await post({numbers:[1],cancel:false})).status,200)
  assert.equal((await post({...task,action:'release'})).status,409)
  assert.equal(manager.list().length,1)
  assert.deepEqual(events,[[1]])
})

test('open a projectless chat only by verified row number without consuming the registration',async t=>{
  const rows=boardRows()
  assert.equal(rows[2].project,'none')
  const picker=await startPicker('list',n=>n,5000,7000,rows)
  t.after(picker.cancel)
  const go=n=>fetch(picker.url+'/chat/'+n,{redirect:'manual'})
  for(const bad of ['0','1','99','3?target=other','03'])assert.equal((await go(bad)).status,404)
  const open=await go('3')
  assert.equal(open.status,302)
  assert.equal(open.headers.get('location'),['https:','','chatgpt.com','c',rows[2].id].join('/'))
  assert.equal(open.headers.get('referrer-policy'),'no-referrer')
  assert.equal(await (await fetch(picker.url)).text(),'list')
})

test('reloading the HTML after a submission shows its receipt and cannot register twice',async t=>{
  const applied=[]
  const picker=await startPicker(s=>JSON.stringify(s),n=>{applied.push(n);return n},5000,6000)
  t.after(picker.cancel)
  const view=async()=>await (await fetch(picker.url)).json()
  const post=body=>fetch(picker.url,{method:'POST',headers:{origin:new URL(picker.url).origin,
    'Content-Type':'application/json'},body:JSON.stringify(body)})
  const first=await view()
  await post({leave:true,view:first.view})
  const next=await view()
  assert.equal(first.until,next.until)
  assert.equal(next.state,'ready')
  const apply={numbers:[2],cancel:false}
  assert.equal((await post(apply)).status,200)
  assert.equal((await picker.result).ok,true)
  const after=await view()
  assert.equal(after.state,'done')
  assert.equal(after.count,1)
  assert.equal((await post(apply)).status,409)
  assert.deepEqual(applied,[[2]])
})

test('expired and cancelled forms can reload in read-only mode',async t=>{
  for(const cancelled of [false,true]){
    const picker=await startPicker(s=>s.state,()=>assert.fail('unexpected write'),cancelled?5000:0,6000)
    t.after(picker.cancel)
    const post=cancel=>fetch(picker.url,{method:'POST',headers:{origin:new URL(picker.url).origin,
      'Content-Type':'application/json'},body:JSON.stringify({numbers:cancel?[]:[1],cancel})})
    if(cancelled)await post(true)
    await picker.result
    assert.equal(await (await fetch(picker.url)).text(),cancelled?'cancelled':'expired')
    assert.equal((await post(false)).status,409)
  }
})

test('reopen picks only a completed sidebar request from the same relay',t=>{
  const root=temporaryRoot(t),priv=path.join(root,'.gptmulti')
  fs.mkdirSync(priv)
  const file=path.join(priv,'ledger.sqlite')
  const cfg={...c,home:root,exe:path.join(root,'codex.exe'),timeout:120}
  fs.writeFileSync(path.join(priv,'qa.json'),JSON.stringify(cfg))
  assert.throws(()=>lastSidebar(root,'qa'),/NO_SAVED_LIST/)
  assert(!fs.existsSync(file))
  assert.throws(()=>lastSidebar(root,'../qa'),/INVALID_REFERENCE/)
  const db=new Ledger(file)
  function add(op,relay,state){
    const id=randomUUID()
    db.reserve({id,op,relay,digest:'dummy',offset:0,fingerprint:id})
    db.update(id,state,{})
    return id
  }
  let expected
  try{
    expected=add('sidebar',c.relay,'completed')
    add('chats',c.relay,'completed')
    add('sidebar',randomUUID(),'completed')
    add('sidebar',c.relay,'failed')
  }finally{db.close()}
  assert.equal(lastSidebar(root,'qa'),expected)
})

test('Desktop follows each host to completion and reconciles recent and pinned across both sources',async t=>{
  const q=request({...c,project:'all'},'sidebar',{},randomUUID())
  assert.equal(q.desktop,true)
  const d={kind:'codex',hostId:'durable',id:randomUUID(),projectId:null,status:'idle',
    title:'Remote',isUnread:true,summary:'private',updatedAt:40}
  const shared={...d,id:randomUUID(),projectId:c.project,isUnread:false,updatedAt:30}
  const pinned={...d,id:randomUUID(),hostId:'extra',updatedAt:20}
  const archived={...d,id:randomUUID(),isArchived:true}
  const recent={threads:[d,archived],pinnedThreads:[pinned,d]}
  const page=(...threads)=>({threads,nextCursor:null})
  const replies=[{projects:[{projectId:c.project,projectKind:'chatgpt',label:'Example'}]},
    page(row,{...row,id:randomUUID(),archived:true}),recent,page(),
    {threads:[d],nextCursor:'more'},page(shared),page()]
  const {data,calls}=await simulate(q,replies)
  assert.deepEqual(calls.slice(3).map(x=>x.arguments.hostId),['local','durable','durable','extra'])
  assert.equal(calls[5].arguments.cursor,'more')
  assert(calls.every(x=>!x.arguments.archived))
  assert.deepEqual(data.coverage,{hosts:3,supplement:1,partial:false,local:0})
  assert.equal(data.total,4)
  assert.equal(data.codexUnread,2)
  assert.equal(data.chats[1].project,c.project)
  assert.equal(data.chats[1].projectTitle,'Example')
  assert.equal(data.chats[2].id,pinned.id)
  assert(!JSON.stringify(data).includes('private'))
  const board={...data,rows:data.chats,id:q.id}
  const html=render(board,{lang:'ja',live:true,checks:data.chats.map(()=>({}))})
  const payload=JSON.parse(html.split('id="payload" type="application/json">')[1].split('</script>')[0])
  assert.equal(payload.rows[0].remote,true)
  assert.equal(payload.rows[0].allowed,true)
  assert.equal(payload.rows[1].group,payload.rows[3].group)
  assert.equal(payload.rows[1].allowed,true)
  const {root,repos,mock}=mockRuntime(t)
  register(root,'demo',data.chats,[2,4],mock,()=>new Map())
  assert.equal(repos.length,1)
  assert.equal(inspectProject(path.dirname(repos[0].path),mock).workspaces.length,2)
  assert.equal((await simulate(q,replies,events=>{events[4].arguments.hostId='local'})).error,'TOOL_MISMATCH')
  assert.equal((await simulate(q,replies.slice(0,-1))).error,'MISSING_EVIDENCE')
})

test('durable history is paged even when absent from recent, failed hosts remain visibly incomplete',async()=>{
  const q=request({...c,project:'all'},'sidebar',{},randomUUID())
  const empty={threads:[],nextCursor:null},recent={threads:[],pinnedThreads:[]}
  const local={...row,kind:'codex',hostId:'local',id:randomUUID(),projectId:null,status:'systemError'}
  const replies=[{projects:[]},empty,recent,{...empty,threads:[local]},empty]
  const {data,calls}=await simulate(q,replies)
  assert.equal(calls.at(-1).arguments.hostId,'durable')
  assert.equal(data.chats[0].state,'systemError')
  const partial=await simulate(q,replies,events=>{events.at(-1).result.isError=true})
  assert.equal(partial.data.coverage.partial,true)
  assert.equal(partial.data.total,1)
  assert.equal((await simulate(q,[...replies.slice(0,-1),{threads:[local],nextCursor:null}])).error,'HOST_MISMATCH')
  const duplicate=await simulate(q,[...replies.slice(0,-1),{threads:[{...local,hostId:'durable'}],nextCursor:null}])
  assert.equal(duplicate.data.chats.length,2)
  assert.throws(()=>selection(duplicate.data.chats,[1]),/INCOMPLETE_CHAT/)
})

test('mixed picker includes read and unread local Codex and replays older snapshots without renumbering',async t=>{
  const q=request({...c,project:'all'},'sidebar',{},randomUUID())
  delete q.desktop // Previous local-only protocol.
  const id=randomUUID(),projectId=randomUUID()
  const u={id,hostId:'local',kind:'codex',projectId:null,title:'task',summary:'secret',isUnread:true,updatedAt:50}
  const replies=[{projects:[{projectKind:'local',projectId,label:'Work'}]},
    {threads:[{...row,projectId:null,isUnread:true,updatedAt:10}],nextCursor:null},
    {threads:[u,{...u,hostId:'remote'},{...u,id:randomUUID(),isUnread:false,projectId,updatedAt:20}],nextCursor:'follow'},
    {threads:[{...u,id:randomUUID(),projectId,updatedAt:30}],nextCursor:null}]
  const {calls,data}=await simulate(q,replies)
  assert.deepEqual(calls.slice(2).map(x=>x.arguments.source),['codex','codex'])
  assert.equal(data.codexUnread,2)
  assert.equal(data.codexTotal,3)
  assert.equal(data.total,4)
  assert.equal(data.chats[2].unread,false)
  assert.equal(data.chats[2].projectTitle,'Work')
  const legacy={...q,codexUnread:true}
  delete legacy.codexAll
  const prev=await simulate(legacy,replies)
  assert.equal(prev.data.codexTotal,undefined)
  assert.deepEqual(prev.data.chats,data.chats.filter(r=>r.source!=='codex'||r.unread))
  assert.equal(data.chats[0].project,'none')
  assert.equal(data.chats[1].projectTitle,'Work')
  assert.equal(selection(data.chats,[1,2,3]).length,3)
  assert(!JSON.stringify(data).includes('secret'))
  assert.equal((await simulate(q,replies.slice(0,3))).error,'MISSING_EVIDENCE')
  assert.equal((await simulate(q,[...replies.slice(0,3),{threads:[u],nextCursor:null}])).error,'DUPLICATE_THREAD')
  const picker=await startPicker('test',()=>assert.fail(),5000,6000,data.chats)
  t.after(picker.cancel)
  assert.equal((await fetch(picker.url+'/chat/1',{redirect:'manual'})).status,404)
})

test('Orca matches the current Codex handle by ID and rejects duplicate or uncertain writes',t=>{
  const root=temporaryRoot(t),dbFile=path.join(root,'orca.sqlite')
  const rows=[boardRows()[2],{...boardRows()[2],source:'codex'}]
  const db=new DatabaseSync(dbFile)
  db.exec('CREATE TABLE agent_session_records(session_id TEXT,record_json TEXT)')
  db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run('abc',JSON.stringify({
    provider:'codex',providerHandleChain:rows.map(r=>({handle:{threadId:r.id}}))}))
  db.close()
  const agent={agent:'codex',orcaSessionId:'orca_session_id:abc',workspace:'Work',kind:'chat'}
  const run=([cmd,op])=>{
    assert.equal(op,'list')
    return {truncated:false,agents:[agent],worktrees:[]}
  }
  const lookup=()=>managedCodex(run,dbFile)
  assert.equal(lookup().size,1)
  assert.deepEqual(destinations(rows,run,lookup),[{}, {block:'managed',workspace:'Work'}])
  const bad=()=>{throw Error('unavailable')}
  assert.equal(destinations(rows,run,bad)[1].block,'unknownOwner')
  assert.throws(()=>register(root,'demo',rows,[1,2],run,lookup),/ALREADY_MANAGED/)
  assert.throws(()=>register(root,'demo',rows,[2],run,bad),/ORCA_STATUS_UNKNOWN/)
  const read={...rows[1],unread:false}
  assert.equal(selection([read],[1])[0].id,read.id)
  assert.throws(()=>register(root,'demo',[read],[1],run,lookup),/ALREADY_MANAGED/)
})

test('reuse live matching pickers, replace only expired empty picker tabs',()=>{
  const board={id:randomUUID()},opts={lang:'ja'}
  const tab={loaded:true,title:'GPTMulti',browserPageId:randomUUID(),url:'http://127.0.0.1:1234/'+'a'.repeat(48)}
  const info={id:board.id,lang:'ja',until:Date.now()+10000,empty:false}
  const run=args=>args[0]==='tab'?{tabs:[tab]}:{result:JSON.stringify(info)}
  assert.equal(pickerTab(board,opts,run).current,tab.browserPageId)
  assert.equal(pickerTab(board,{running:true},run),undefined)
  info.until=Date.now()-1
  assert.equal(pickerTab(board,opts,run),undefined)
  info.empty=true
  assert.deepEqual(pickerTab(board,opts,run).target,['--page',tab.browserPageId,'--expect-url',tab.url])
  tab.url='https://example.com'
  assert.equal(pickerTab(board,opts,run),undefined)
})

test('picker can add successively without replaying a prior selection',async t=>{
  const rows=boardRows(),events=[]
  const pages=historyPages({rows,created:Date.now()},()=>assert.fail(),b=>({
    board:b,rows,html:s=>JSON.stringify(s),apply:ns=>{events.push(ns);return ns}}))
  const a=pages.current()
  const p=await startPicker(a.html,a.apply,5000,10000,rows,null,pages)
  t.after(p.cancel)
  const {pageKey}=await (await fetch(p.url)).json()
  const add=n=>fetch(p.url,{method:'POST',headers:{origin:new URL(p.url).origin,
    'Content-Type':'application/json'},body:JSON.stringify({pageKey,cancel:false,append:true,numbers:[n]})})
  assert.equal((await (await add(1)).json()).ready,true)
  assert.equal((await add(1)).status,409)
  assert.equal((await add(3)).status,200)
  assert.deepEqual((await (await fetch(p.url)).json()).added,[1,3])
  assert.deepEqual(events,[[1],[3]])
})

function mockRuntime(t){
  const root=temporaryRoot(t),repos=[],worktrees=[]
  let writes=0
  function mock(args){
    const action=args.slice(0,2).join(' ')
    const get=key=>args[args.indexOf(key)+1]
    if(action==='agent list')return {agents:[],truncated:false}
    if(action==='repo list')return {repos}
    if(action==='repo hide'||action==='repo unhide'){
      assert.deepEqual(args.slice(2),['--repo','id:example'])
      repos[0].hiddenAt=action==='repo hide'?Date.now():null
      writes++
      return {}
    }
    if(action==='repo add'){
      const dir=get('--path')
      repos.push({path:dir,kind:'git',displayName:path.basename(dir),id:'example'})
      writes++
      return {}
    }
    if(action==='repo set'){
      repos[0].externalWorktreeVisibility='show'
      writes++
      return {}
    }
    if(action==='worktree list'){
      if(!repos.length)return {worktrees,truncated:false}
      const base=path.dirname(repos[0].path)
      for(const name of fs.readdirSync(base)){
        const dir=path.join(base,name)
        if(!fs.existsSync(path.join(dir,'.git'))||worktrees.some(w=>w.path===dir))continue
        worktrees.push({id:'example::'+dir,repoId:'example',hostId:'local',path:dir})
      }
      return {worktrees,truncated:false}
    }
    if(action==='worktree set'){
      const w=worktrees.find(w=>'id:'+w.id===get('--worktree'))
      w.displayName=get('--display-name')
      w.comment=get('--comment')
      writes++
      return {}
    }
    assert.fail('unexpected operation')
  }
  return {root,repos,worktrees,mock,get writes(){return writes}}
}

test('only an explicitly linked management inbox shares setup and panel data with its host',t=>{
  const {root,repos,mock}=mockRuntime(t)
  const sub='.agents/skills/gptmulti'
  for(const name of files.filter(x=>x.startsWith(sub+'/'))){
    const dest=path.join(root,name)
    fs.mkdirSync(path.dirname(dest),{recursive:true})
    fs.copyFileSync(path.join(import.meta.dirname,'..',name),dest)
  }
  prepareInbox(root,'catalog',mock)
  const here=repos[0].path
  fs.writeFileSync(path.join(root,'.gptmulti','catalog.json'),'{}')
  const run=(cwd,command,...args)=>{
    const child=spawnSync(process.execPath,[command,...args],{cwd,encoding:'utf8',windowsHide:true})
    assert(child.stdout.trim(),child.stderr)
    return JSON.parse(child.stdout)
  }
  const cli=path.join(sub,'scripts','cli.mjs'),panel=path.join(sub,'scripts','panel.mjs')
  assert.equal(run(here,path.join(root,cli),'setup','--profile','catalog').error,'RUN_FROM_GPTMULTI_ROOT')
  const link=dir=>{
    fs.mkdirSync(path.join(dir,sub,'..'),{recursive:true})
    fs.symlinkSync(path.join(root,sub),path.join(dir,sub),process.platform==='win32'?'junction':'dir')
  }
  link(here)
  const result=run(here,cli,'setup','--profile','catalog')
  assert.equal(result.workspace,'GPTMulti')
  assert.equal(result.step,'configured')
  assert.equal(run(here,panel,'--sample').sample.startsWith(path.join(root,'.gptmulti')),true)
  assert(!fs.existsSync(path.join(here,'.gptmulti')))
  const other=path.join(root,'other','GPTMulti')
  link(other)
  assert.equal(run(other,cli,'setup').error,'RUN_FROM_GPTMULTI_ROOT')
  assert.equal(run(other,panel,'--sample').error,'RUN_FROM_GPTMULTI_ROOT')
})

test('GPTMulti inbox is local, shared by both types, and cannot take over an existing project',t=>{
  const {root,repos,worktrees,mock}=mockRuntime(t)
  repos.push({path:root,displayName:'GPTMulti'})
  assert.throws(()=>prepareInbox(root,'demo',mock),/INBOX_NAME_CONFLICT/)
  repos.pop()
  for(let i=0;i<2;i++)assert.equal(prepareInbox(root,'demo',mock).project,'GPTMulti')
  assert.equal(worktrees.length,1)
  const rows=[boardRows()[2],{...boardRows()[2],source:'codex'}]
  assert.deepEqual(register(root,'demo',rows,[1,2],mock).map(r=>r.project),['GPTMulti','GPTMulti'])
  assert.equal(repos.length,1)
  assert.equal(worktrees.length,3)
  assert.equal(inspectProject(path.dirname(repos[0].path),mock).workspaces.length,3)
  assert.equal(clean(root,[],mock).projects.length,1)
  assert(fs.existsSync(path.join(worktrees.find(w=>w.comment?.startsWith('codex:')).path,'Codex.url')))
  assert.throws(()=>register(root,'demo',rows,[2],mock),/ALREADY_MANAGED/)
})

test('local project and separate worktrees are idempotent with a mock Orca runtime',t=>{
  const rt=mockRuntime(t),{root,repos,worktrees,mock}=rt,rows=boardRows()
  assert.equal(register(root,'demo',rows,[1],mock).length,1)
  const result=register(root,'demo',rows,[2,1],mock)
  assert.deepEqual(result.map(t=>t.chat),rows.slice(0,2).map(t=>t.id))
  assert.equal(repos.length,1)
  assert.equal(worktrees.length,2)
  assert.notEqual(result[0].workspace,result[1].workspace)
  const prev=rt.writes
  assert.deepEqual(register(root,'demo',rows,[2,1],mock),result)
  assert.equal(prev,rt.writes)
  for(const w of worktrees)assert(fs.readFileSync(path.join(w.path,'ChatGPT.url'),'utf8').includes(w.comment))
  const note=path.join(worktrees[0].path,'personal.txt')
  fs.writeFileSync(note,'keep')
  const inventory=clean(root,[],mock)
  assert.equal(inventory.projects.length,1)
  const target=['--profile','demo','--target',inventory.projects[0].target]
  const toggle=(action,plan)=>clean(root,[action,...target,...(plan?['--approved','--confirm',plan.confirm]:[])],mock)
  const hide=toggle('hide')
  assert.equal(hide.affected,2)
  assert.equal(hide.stopsJobs,false)
  assert.equal(rt.writes,prev)
  const oldName=worktrees[0].displayName
  worktrees[0].displayName='changed'
  assert.throws(()=>toggle('hide',hide),/PREVIEW_CHANGED/)
  worktrees[0].displayName=oldName
  worktrees.push({...worktrees[0],id:'foreign',path:root})
  assert.throws(()=>toggle('hide',hide),/UNMANAGED_WORKSPACE/)
  worktrees.pop()
  assert.equal(rt.writes,prev)
  assert.equal(toggle('hide',hide).project.hidden,true)
  assert.throws(()=>toggle('hide',hide),/ALREADY_IN_REQUESTED_STATE/)
  assert.equal(toggle('show',toggle('show')).project.hidden,false)
  assert.equal(rt.writes,prev+2)
  assert.equal(fs.readFileSync(note,'utf8'),'keep')
  worktrees[0].comment='edited'
  assert.throws(()=>toggle('hide'),/UNMANAGED_WORKSPACE/)
  assert.throws(()=>register(root,'demo',rows,[1,2],mock),/SIDEBAR_CONFLICT/)
})

test('installed panel replays a verified listing, preserves numbering and refuses out-of-range work',async t=>{
  const root=temporaryRoot(t),home=path.join(root,'home'),scratch=path.join(root,'scratch')
  const prefix='.agents/skills/gptmulti/'
  for(const f of files.filter(x=>x.startsWith(prefix))){
    const target=path.join(root,f)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.copyFileSync(path.join(import.meta.dirname,'..',f),target)
  }
  const dir=path.join(root,'.gptmulti')
  fs.mkdirSync(dir)
  fs.mkdirSync(scratch)
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true})
  const cfg={...c,profile:'catalog',project:'all',home,exe:path.join(root,'codex.exe'),timeout:120}
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify(cfg))
  const q=request(cfg,'sidebar',{},randomUUID())
  delete q.desktop
  delete q.codexAll // Legacy verified snapshot has only ChatGPT records.
  const {calls}=await simulate(q,[{projects:[{projectId:c.project,label:'Demo',projectKind:'chatgpt'}]},
    {threads:[{...row,status:'active'},{...row,id:randomUUID(),projectId:null}],nextCursor:null}])
  const log=path.join(home,'sessions','log-'+c.relay+'.jsonl')
  const state=new DatabaseSync(path.join(home,'state_5.sqlite'))
  state.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT,originator TEXT,archived INTEGER)')
  state.prepare('INSERT INTO threads VALUES(?,?,?,0)').run(c.relay,log,'Codex Desktop')
  state.close()
  const turn_id=randomUUID(),msg=instruction(q)
  const event=(type,item)=>JSON.stringify({type:'event_msg',payload:{
    type,item,thread_id:c.relay,turn_id,turn_attribution:{turn_trigger:'queue'}}})
  fs.writeFileSync(log,[event('task_started'),event('item_completed',{type:'UserMessage',content:[{text:msg}]}),
    ...calls.map(call=>event('item_completed',call)),event('task_complete')].join('\n')+'\n')
  const db=new Ledger(path.join(dir,'ledger.sqlite'))
  db.reserve({id:q.id,op:q.op,relay:c.relay,digest:hash(msg),offset:0,fingerprint:'synthetic'})
  db.queued(q.id,'accepted')
  db.close()
  const panel=(...args)=>{
    const result=spawnSync(process.execPath,[prefix+'scripts/panel.mjs','--profile','catalog','--id',q.id,...args],
      {cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,ORCA_CHAT_SCRATCH_DIR:scratch}})
    return JSON.parse(result.stdout)
  }
  assert.match(panel('--inline','--running','--lang','ja').visual,/^::orca-visual/)
  const page=fs.readFileSync(path.join(scratch,fs.readdirSync(scratch)[0]),'utf8')
  const data=JSON.parse(page.split('id="payload" type="application/json">')[1].split('</script>')[0])
  assert.equal(data.running,true)
  assert.deepEqual(data.rows.map(x=>[x.n,x.allowed]),[[1,true],[2,true]])
  assert.equal(panel('--add','1').error,'PANEL_USAGE')
  assert.equal(panel('--approved','--add','3').error,'INVALID_SELECTION')
  assert.equal(lastSidebar(root,'catalog'),q.id)
  assert.equal(panel('--reopen','--approved','--add','1').error,'PANEL_USAGE')
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify({...cfg,project:'none'}))
  assert.equal(panel('--inline').error,'VERIFIED_SIDEBAR_REQUIRED')
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify(cfg))
  const old=new DatabaseSync(path.join(dir,'ledger.sqlite'))
  old.prepare('UPDATE requests SET created=? WHERE id=?').run(Date.now()-31*60*1000,q.id)
  old.close()
  assert.equal(panel('--approved','--add','1').error,'REFRESH_LIST')
  assert(!fs.existsSync(path.join(dir,'sidebar')))
})
