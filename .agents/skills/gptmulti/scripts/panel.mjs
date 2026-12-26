import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID,randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { spawnSync,execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { fail,readConfig } from './local.mjs'
import { uuid } from './protocol.mjs'
import { controllerWorkspace,selectable,register,selection,orca,orcaBrowser,urlFor,prepareInbox,destinations,managedCodex } from './sidebar.mjs'
import { taskManager } from './tasks.mjs'

const root=path.resolve(import.meta.dirname,'../../../..')
const age=30*60*1000
const errorCode=e=>/^[A-Z_]+$/.test(e.code)?e.code:'PANEL_FAILED'
// Resolve only the checked profile's saved relay. Do not enqueue a new request
// just to redisplay a result, and never store a second copy of the chat list.
export function lastSidebar(workspace,profile){
  if(typeof profile!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(profile))fail('INVALID_REFERENCE')
  const priv=path.join(workspace,'.gptmulti')
  const c=readConfig(path.join(priv,profile+'.json'),profile)
  const file=path.join(priv,'ledger.sqlite')
  if(!fs.existsSync(file))fail('NO_SAVED_LIST')
  const db=new DatabaseSync(file,{readOnly:true,timeout:1500})
  try {
    const row=db.prepare("SELECT id FROM requests WHERE relay=? AND op='sidebar' AND state='completed' "+
      "ORDER BY created DESC,rowid DESC LIMIT 1").get(c.relay)
    if(!row)fail('NO_SAVED_LIST')
    return row.id
  } finally {db.close()}
}

function snapshot(profile,id,allowPast=false){
  if (!uuid.test(id) || !/^[a-z][a-z0-9-]{0,39}$/.test(profile)) fail('INVALID_REFERENCE')
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'cli.mjs'),'result','--profile',profile,'--id',id],
    {windowsHide:true,encoding:'utf8',maxBuffer:16*1024*1024,timeout:30000})
  let result
  try {result=JSON.parse(r.stdout)} catch {fail('RESULT_UNAVAILABLE')}
  if (r.status!==0 || result.op!=='sidebar' || result.state!=='completed' ||
      !result.proof?.relayDone || result.id!==id || result.profile!==profile ||
      !Array.isArray(result.untrustedData?.chats)) fail('VERIFIED_SIDEBAR_REQUIRED')
  if (!Number.isSafeInteger(result.created) || (!allowPast && Date.now()-result.created>=age) ||
      result.created>Date.now()) fail('REFRESH_LIST')
  const {chats:rows,nextCursor:cursor,total}=result.untrustedData
  if(total!==undefined&&(total!==rows.length||cursor!==null||result.continuation))fail('INCOMPLETE_PAGE')
  return {id,created:result.created,rows,total,coverage:result.untrustedData.coverage,codexUnread:result.untrustedData.codexUnread,codexTotal:result.untrustedData.codexTotal,more:!!cursor,cursor,continuation:result.continuation===true}
}

// Navigation accepts a direction only. Cursors, scope, verified snapshots and
// page-specific action handlers never come from the browser.
export function historyPages(initial,load,build,scope='all'){
  let index=0,pages=[build(initial)]
  const current=()=>pages[index]
  function info(){
    const standalone=pages[0].board.continuation
    return {previous:index>0,number:standalone?null:index+1,scope,
      offset:standalone?null:pages.slice(0,index).reduce((n,p)=>n+p.board.rows.length,0)}
  }
  async function move(direction){
    if(direction==='previous'&&index>0)return pages[--index]
    if(direction==='refresh'){
      const first=build(await load(null))
      pages=[first]
      index=0
      return first
    }
    if(direction!=='next'||!current().board.more)fail('NO_PAGE')
    if(!pages[index+1]){
      const cursor=current().board.cursor
      if(typeof cursor!=='string'||!/^[a-zA-Z0-9_=+./:-]{1,4096}$/.test(cursor))fail('INVALID_CURSOR')
      const next=await load(cursor)
      if(next.cursor&&pages.some(p=>p.board.cursor===next.cursor))fail('CURSOR_LOOP')
      pages.push(build(next))
    }
    return pages[++index]
  }
  return {current,info,move}
}

function pageLoader(profile,config){
  const check=()=>{
    const actual=readConfig(path.join(root,'.gptmulti',profile+'.json'),profile)
    if(JSON.stringify(actual)!==JSON.stringify(config))fail('PROFILE_CHANGED')
  }
  return async cursor=>{
    check()
    const id=randomUUID()
    const args=[path.join(import.meta.dirname,'cli.mjs'),'sidebar','--profile',profile,'--id',id]
    if(cursor)args.push('--cursor='+cursor)
    // The normal CLI handles relay readiness, locking, request proof and scope.
    let output
    try{
      output=await promisify(execFile)(process.execPath,args,{windowsHide:true,
        maxBuffer:16*1024*1024,timeout:((config.timeout||120)+45)*1000})
    }catch(e){output=e}
    let value
    try{value=JSON.parse(output.stdout)}catch{fail('PAGE_UNAVAILABLE')}
    if(value.state!=='completed'||value.id!==id)fail(value.error||'PAGE_UNAVAILABLE')
    check()
    return snapshot(profile,id)
  }
}

export function render(board,{lang,live=false,demo=false,running=false,session,checks=[]}={}) {
  const data={lang,live,demo,running,session,tasksOnly:!!board.tasksOnly,id:board.id,created:board.created,more:board.more,total:board.total,coverage:board.coverage,codexUnread:board.codexUnread,codexTotal:board.codexTotal,rows:[]}
  const groups=new Map()
  for(const [index,r] of board.rows.entries()){
    if(!groups.has(r.project))groups.set(r.project,groups.size+1)
    const state=['active','idle','notLoaded','systemError'].includes(r.state)?r.state:'unknown'
    const codex=r.source==='codex'
    const {block,workspace}=checks[index]??(codex?{block:'unknownOwner'}:{})
    const remote=codex&&!!r.hostId&&r.hostId!=='local'
    const chatProject=!!r.project?.startsWith('g-p-')
    data.rows.push({n:index+1,codex,remote,chatProject,block:r.ambiguous?'ambiguous':block,workspace,group:groups.get(r.project),projectTitle:String(r.projectTitle||''),
      title:String(r.title||''),updatedAt:Number.isFinite(r.updatedAt)?r.updatedAt:null,state,unread:typeof r.unread==='boolean'?r.unread:null,none:r.project==='none',allowed:!block&&selectable(r),
      canOpen:live&&!codex&&r.project==='none'&&typeof r.id==='string'&&uuid.test(r.id)})
  }
  const payload=JSON.stringify(data).replaceAll('<','\\u003c')
  const page=fs.readFileSync(path.join(import.meta.dirname,'picker.html'),'utf8')
    .replace('__PAYLOAD__',()=>payload)
  if(Buffer.byteLength(page)>=(live?16*1024*1024:512*1024))fail('PANEL_TOO_LARGE')
  return page
}

// Neither GET nor reload renews the write deadline. Tab reuse must preserve
// any pending selection, including rows checked on other pages.
export function pickerTab(board,options,run=orca){
  let tabs
  try{tabs=run(['tab','list','--worktree','current']).tabs}catch{return}
  if(!Array.isArray(tabs))return
  let spare
  for(const tab of tabs){
    if(!tab.loaded||tab.title!=='GPTMulti'||!uuid.test(tab.browserPageId)||
       !/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/.test(tab.url))continue
    const target=['--page',tab.browserPageId,'--expect-url',tab.url]
    const expression=`(()=>{
      const p=JSON.parse(document.getElementById('payload').textContent)
      if(!p.live||p.tasksOnly||!p.session)return null
      const count=document.getElementById('count').textContent
      return {id:p.id,lang:p.lang,running:p.running,until:p.session.until,
        empty:/ 0$/.test(count)&&!document.querySelector('input:checked')}
    })()`
    try{
      const {result}=run(['eval',...target,'--expression',expression])
      const info=typeof result==='string'?JSON.parse(result):result
      if(!uuid.test(info?.id)||!Number.isSafeInteger(info.until))continue
      if(info.until>Date.now()){
        if(info.id===board.id&&info.lang===options.lang&&!!info.running===!!options.running)
          return {current:tab.browserPageId}
      }else if(info.empty&&(!spare||tab.active))spare={target,page:tab.browserPageId}
    }catch{} // Unknown or changing tabs are never replaced.
  }
  return spare
}

export async function startPicker(html,apply,ttl=10*60*1000,viewMs=age,rows=[],manager=null,pages=null){
  const route='/'+randomBytes(24).toString('hex')
  const reloadable=typeof html==='function'
  const opened=Date.now(),viewUntil=opened+viewMs
  let until=opened+Math.max(0,Math.min(ttl,viewMs)),moving=false
  let session={until,viewUntil,state:'ready',count:0,view:0}
  function activate(page){
    if(!page.session)page.session={until:Math.min(Date.now()+10*60*1000,page.board.created+age,viewUntil),
      viewUntil,state:'ready',count:0,view:0}
    session=page.session
    session.navigation=pages.info()
    session.pageKey=randomUUID()
    ;({html,apply,rows,manager}=page)
    until=session.until
    used=session.state!=='ready'
    clearTimeout(timer)
    if(!used)timer=setTimeout(expire,Math.max(0,until-Date.now()))
  }
  let finish,used=false,closed=false,timer,endTimer,leaveTimer
  const result=new Promise(resolve=>{finish=resolve})
  function stop(){
    if(closed)return
    closed=true
    clearTimeout(timer)
    clearTimeout(leaveTimer)
    clearTimeout(endTimer)
    server.close()
    if(!used)finish({ok:false,error:'PICKER_CLOSED'})
  }
  function expire(){
    if(used)return
    used=true
    session.state='expired'
    finish({ok:false,error:'PICKER_CLOSED'})
    if(!reloadable)stop()
  }
  const server=createServer(async(req,res)=>{
    const reply=(status,body,mime='application/json')=>{
      res.writeHead(status,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store',
        'X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
      res.end(body)
    }
    if (closed || req.headers.host!==host) return reply(404,'{}')
    if(req.method==='GET' && manager && req.url.startsWith(route+'/task/')){
      try{
        const url=manager.open(req.url.slice(route.length+6))
        res.writeHead(302,{Location:url,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
        return res.end()
      }catch{return reply(404,'{}')}
    }
    // Only a verified, unassigned row can open a chat. No URL or ID from the page.
    const chatPath=route+'/chat/'+(pages?session.pageKey+'/':'')
    if(req.method==='GET' && req.url.startsWith(chatPath)){
      const n=req.url.slice(chatPath.length)
      const row=/^[1-9]\d{0,8}$/.test(n)?rows[Number(n)-1]:null
      if(row?.source==='codex'||row?.project!=='none'||typeof row.id!=='string'||!uuid.test(row.id))return reply(404,'{}')
      res.writeHead(302,{Location:urlFor(row.id),'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
      return res.end()
    }
    if (req.url!==route) return reply(404,'{}')
    if(Date.now()>=until)expire()
    if (req.method==='GET') {
      clearTimeout(leaveTimer)
      session.view++
      try{
        const page=reloadable?html({...session,tasks:manager?.list()}):html
        return reply(200,page,'text/html')
      }catch(e){return reply(409,JSON.stringify({error:errorCode(e)}))}
    }
    if (req.method!=='POST' || req.headers.origin!==origin ||
        req.headers['content-type']!=='application/json')return reply(403,'{}')
    let body
    try {
      let text=''
      for await (const chunk of req) {
        text+=chunk
        if(text.length>Math.max(1024,rows.length*10+256))return reply(413,'{}')
      }
      body=JSON.parse(text)
      if(!body||typeof body!=='object')return reply(400,'{}')
      if(pages&&body.pageKey!==session.pageKey)return reply(409,JSON.stringify({error:'PAGE_CHANGED'}))
      if(moving||session.state==='pending')return reply(409,JSON.stringify({error:'PAGE_BUSY'}))
      if(body.navigate!==undefined){
        if(!pages||!['next','previous','refresh'].includes(body.navigate)||
           Object.keys(body).length!==2)return reply(400,'{}')
        if(closed||Date.now()>=viewUntil)return reply(409,'{}')
        moving=true
        clearTimeout(leaveTimer)
        try{
          const page=await pages.move(body.navigate)
          if(closed)return reply(409,'{}')
          activate(page)
          return reply(200,JSON.stringify({ok:true}))
        }catch(e){return reply(409,JSON.stringify({error:errorCode(e)}))}
        finally{moving=false}
      }
      if(reloadable && body.leave===true && body.view===session.view){
        // A tab refresh also sends pagehide. A following GET cancels shutdown.
        clearTimeout(leaveTimer)
        leaveTimer=setTimeout(stop,30000)
        return reply(200,'{}')
      }
      if (body.action!==undefined){
        if(!manager||body.cancel!==undefined||body.numbers!==undefined)return reply(400,'{}')
        if(Date.now()>=until)expire()
        if(used||closed)return reply(409,JSON.stringify({ok:false,error:'PICKER_CLOSED'}))
        try{return reply(200,JSON.stringify({ok:true,tasks:manager.change(body)}))}
        catch(e){return reply(409,JSON.stringify({ok:false,error:errorCode(e)}))}
      }
      if (typeof body.cancel!=='boolean' || !Array.isArray(body.numbers) ||
          !body.numbers.every(Number.isSafeInteger))return reply(400,'{}')
    }catch {return reply(400,'{}')}
    if(Date.now()>=until)expire()
    if(used||closed)return reply(409,JSON.stringify({ok:false,error:'PICKER_CLOSED'}))
    const append=pages&&body.append===true&&!body.cancel
    if(append&&body.numbers.some(n=>session.added?.includes(n)))
      return reply(409,JSON.stringify({ok:false,error:'ALREADY_MANAGED'}))
    used=true
    session.state='pending'
    clearTimeout(timer)
    let output
    try {
      output=body.cancel?{ok:true,cancelled:true}:{ok:true,confirmed:await apply(body.numbers)}
    }catch(e){output={ok:false,error:errorCode(e),confirmed:e.confirmed??[]}}
    session.state=!output.ok?'failure':output.cancelled?'cancelled':'done'
    session.count=output.confirmed?.length??0
    if(session.state==='done'){
      session.added=[...(session.added||[]),...body.numbers]
      if(append&&!closed&&Date.now()<until){
        used=false
        session.state='ready'
        timer=setTimeout(expire,until-Date.now())
      }
    }
    reply(output.ok?200:409,JSON.stringify({ok:output.ok,error:output.error,count:session.count,
      ready:session.state==='ready'}))
    finish(output)
    if(!reloadable)stop()
  })
  server.requestTimeout=15000
  server.headersTimeout=10000
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port,origin='http://'+host
  if(reloadable)endTimer=setTimeout(stop,viewMs)
  if(pages)activate(pages.current())
  else timer=setTimeout(expire,Math.max(0,until-Date.now()))
  return {url:origin+route,result,cancel:stop}
}

export function savePreview(html,sample,prefix='chats'){
  if(!['chats','clean'].includes(prefix) || Buffer.byteLength(html)>=512*1024)fail('PANEL_USAGE')
  const dir=sample?path.join(root,'.gptmulti','preview'):process.env.ORCA_CHAT_SCRATCH_DIR
  if(!dir || !path.isAbsolute(dir))fail('NO_CHAT_SCRATCH')
  if(sample)fs.mkdirSync(dir,{recursive:true})
  const file=prefix+'-'+randomUUID()+'.html'
  fs.writeFileSync(path.join(dir,file),html,{flag:'wx',mode:0o600})
  return sample?{sample:path.join(dir,file)}:{visual:'::orca-visual{file="'+file+'"}'}
}
function sample(){
  const projects=['g-p-'+'a'.repeat(32),'g-p-'+'b'.repeat(32),'none']
  const names=['Project A','Project B',null]
  return {created:Date.now(),rows:['Design review','Implementation','Progress','Planning','Notes'].map((title,n)=>{
    const i=Math.floor(n/2)
    return {id:randomUUID(),project:projects[i],projectTitle:names[i],title,state:n%2?'idle':'active',unread:n===1}
  })}
}
async function main(){
  controllerWorkspace(root)
  const {values:v,tokens}=parseArgs({tokens:true,options:Object.fromEntries(
    ['id','profile','add','lang','approved','inline','open','reopen','sample','running','tasks','list-tasks','inbox','targets'].map(k=>[k,{type:
      ['id','profile','add','lang'].includes(k)?'string':'boolean'}]))})
  if (tokens.length!==Object.keys(v).length || [v.inline,v.open,v.reopen,v.add!==undefined,v.sample,v.tasks,v['list-tasks'],v.inbox,v.targets].filter(Boolean).length!==1 ||
      ((v.tasks||v['list-tasks']||v.inbox)&&(v.id!==undefined||v.running))||
      !!v.approved!==(v.add!==undefined||!!v.inbox) || (v.lang && !['ja','en','zh'].includes(v.lang)))fail('PANEL_USAGE')
  if(v.targets){
    if(!/^[a-z][a-z0-9-]{0,39}$/.test(v.profile??'')||v.running)fail('PANEL_USAGE')
    const c=readConfig(path.join(root,'.gptmulti',v.profile+'.json'),v.profile)
    if(c.project!=='all'||c.only)fail('OUT_OF_SCOPE')
    const page=v.id?snapshot(v.profile,v.id,true):null
    const targets=[]
    for(const [id,a] of managedCodex()){
      const n=page?.rows.findIndex(r=>r.source==='codex'&&r.id===id)
      if(a.kind==='chat'&&id!==c.relay&&(!page||n>=0))targets.push({...a,n:page?n+1:undefined})
    }
    return {profile:v.profile,untrustedData:targets}
  }
  if(v.inbox){
    if(!/^[a-z][a-z0-9-]{0,39}$/.test(v.profile??''))fail('BAD_PROFILE')
    const c=readConfig(path.join(root,'.gptmulti',v.profile+'.json'),v.profile)
    if(!['all','none'].includes(c.project))fail('OUT_OF_SCOPE')
    return prepareInbox(root,v.profile)
  }
  if (v.sample)return savePreview(render(sample(),{lang:v.lang,demo:true,running:v.running}),true)
  if(v['list-tasks'])return {profile:v.profile,untrustedData:taskManager(root,v.profile).list()}
  if(v.reopen && v.id===undefined)v.id=lastSidebar(root,v.profile)
  const board=v.tasks?{id:randomUUID(),created:Date.now(),rows:[],tasksOnly:true}:snapshot(v.profile,v.id,v.reopen===true)
  function build(page){
    const verify=()=>{
      if(v.tasks||JSON.stringify(snapshot(v.profile,page.id))!==JSON.stringify(page))fail('REFRESH_LIST')
    }
    return {board:page,rows:page.rows,manager:taskManager(root,v.profile,page.rows,verify),
      html:session=>render(page,{lang:v.lang,live:true,running:v.running,session,
        checks:page.tasksOnly?[]:destinations(page.rows)}),
      apply:numbers=>{
        selection(page.rows,numbers)
        verify()
        return register(root,v.profile,page.rows,numbers)
      }}
  }
  if (v.add!==undefined){
    if(!/^[1-9]\d{0,8}(,[1-9]\d{0,8})*$/.test(v.add))fail('INVALID_SELECTION')
    return {ok:true,confirmed:build(board).apply(v.add.split(',').map(Number))}
  }
  if(v.inline)return savePreview(render(board,{lang:v.lang,running:v.running,
    checks:board.codexUnread===undefined?[]:destinations(board.rows)}),false)
  const tab=v.tasks?null:pickerTab(board,v)
  if(tab?.current){
    orca(['tab','switch','--page',tab.current,'--focus'])
    return {ok:true,reused:true,id:board.id}
  }
  const remaining=board.created+age-Date.now()
  const config=readConfig(path.join(root,'.gptmulti',v.profile+'.json'),v.profile)
  const scope=config.only?'single':config.project==='all'?'all':config.project==='none'?'none':'project'
  const pages=v.tasks?null:historyPages(board,pageLoader(v.profile,config),build,scope)
  const first=pages?pages.current():build(board)
  const picker=await startPicker(first.html,first.apply,Math.min(10*60*1000,remaining),age,
    first.rows,first.manager,pages)
  try{
    if(tab?.target){
      await orcaBrowser(['goto',...tab.target,'--url',picker.url])
      await orcaBrowser(['tab','switch','--page',tab.page,'--focus'])
    }else await orcaBrowser(['tab','create','--url',picker.url,'--focus'])
    console.error('PICKER_OPEN '+board.id)
  }catch(e){picker.cancel();throw e}
  if(v.tasks)return {ok:true,view:'tasks',profile:v.profile}
  if(remaining<=0)return {ok:true,readOnly:true,id:board.id}
  return await picker.result
}

if (import.meta.main || (process.argv[1] && path.resolve(process.argv[1])===import.meta.filename)) {
  try{
    const out=await main()
    console.log(JSON.stringify(out))
    if(out.ok===false)process.exitCode=1
  }catch(e){
    console.log(JSON.stringify({error:errorCode(e),confirmed:e.confirmed??[]}))
    process.exitCode=1
  }
}
