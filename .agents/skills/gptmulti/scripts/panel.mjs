import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID,randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fail,readConfig } from './local.mjs'
import { uuid } from './protocol.mjs'
import { selectable,register,selection,orca } from './sidebar.mjs'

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
    {windowsHide:true,encoding:'utf8',maxBuffer:2*1024*1024,timeout:30000})
  let result
  try {result=JSON.parse(r.stdout)} catch {fail('RESULT_UNAVAILABLE')}
  if (r.status!==0 || result.op!=='sidebar' || result.state!=='completed' ||
      !result.proof?.relayDone || result.id!==id || result.profile!==profile ||
      !Array.isArray(result.untrustedData?.chats)) fail('VERIFIED_SIDEBAR_REQUIRED')
  if (!Number.isSafeInteger(result.created) || (!allowPast && Date.now()-result.created>=age) ||
      result.created>Date.now()) fail('REFRESH_LIST')
  return {id,created:result.created,rows:result.untrustedData.chats,more:!!result.untrustedData.nextCursor}
}

export function render(board,{lang,live=false,demo=false,running=false,session}={}) {
  const data={lang,live,demo,running,session,id:board.id,created:board.created,more:board.more,rows:[]}
  const groups=new Map()
  for(const [index,r] of board.rows.entries()){
    if(!groups.has(r.project))groups.set(r.project,groups.size+1)
    const state=['active','idle','notLoaded'].includes(r.state)?r.state:'unknown'
    data.rows.push({n:index+1,group:groups.get(r.project),projectTitle:String(r.projectTitle||''),
      title:String(r.title||''),state,unread:r.unread===true,none:r.project==='none',allowed:selectable(r)})
  }
  const payload=JSON.stringify(data).replaceAll('<','\\u003c')
  const page=fs.readFileSync(path.join(import.meta.dirname,'picker.html'),'utf8')
    .replace('__PAYLOAD__',()=>payload)
  if(Buffer.byteLength(page)>=512*1024)fail('PANEL_TOO_LARGE')
  return page
}

// Only the interactive renderer keeps a read-only page available after the
// single submission. Neither GET nor reload renews the write deadline.
export async function startPicker(html,apply,ttl=10*60*1000,viewMs=age){
  const route='/'+randomBytes(24).toString('hex')
  const reloadable=typeof html==='function'
  const opened=Date.now(),until=opened+Math.max(0,Math.min(ttl,viewMs))
  const session={until,viewUntil:opened+viewMs,state:'ready',count:0,view:0}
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
    if (closed || req.headers.host!==host || req.url!==route) return reply(404,'{}')
    if(Date.now()>=until)expire()
    if (req.method==='GET') {
      clearTimeout(leaveTimer)
      session.view++
      return reply(200,reloadable?html({...session}):html,'text/html')
    }
    if (req.method!=='POST' || req.headers.origin!==origin ||
        req.headers['content-type']!=='application/json')return reply(403,'{}')
    let body
    try {
      let text=''
      for await (const chunk of req) {
        text+=chunk
        if(text.length>1024)return reply(413,'{}')
      }
      body=JSON.parse(text)
      if(reloadable && body.leave===true && body.view===session.view){
        // A tab refresh also sends pagehide. A following GET cancels shutdown.
        clearTimeout(leaveTimer)
        leaveTimer=setTimeout(stop,30000)
        return reply(200,'{}')
      }
      if (typeof body.cancel!=='boolean' || !Array.isArray(body.numbers) ||
          !body.numbers.every(Number.isSafeInteger))return reply(400,'{}')
    }catch {return reply(400,'{}')}
    if(Date.now()>=until)expire()
    if(used||closed)return reply(409,JSON.stringify({ok:false,error:'PICKER_CLOSED'}))
    used=true
    session.state='pending'
    clearTimeout(timer)
    let output
    try {
      output=body.cancel?{ok:true,cancelled:true}:{ok:true,confirmed:await apply(body.numbers)}
    }catch(e){output={ok:false,error:errorCode(e),confirmed:e.confirmed??[]}}
    session.state=!output.ok?'failure':output.cancelled?'cancelled':'done'
    session.count=output.confirmed?.length??0
    reply(output.ok?200:409,JSON.stringify({ok:output.ok,error:output.error,count:session.count}))
    finish(output)
    if(!reloadable)stop()
  })
  server.requestTimeout=15000
  server.headersTimeout=10000
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port,origin='http://'+host
  if(reloadable)endTimer=setTimeout(stop,viewMs)
  timer=setTimeout(expire,Math.max(0,until-Date.now()))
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
  if(fs.realpathSync.native(process.cwd())!==fs.realpathSync.native(root))fail('RUN_FROM_GPTMULTI_ROOT')
  const {values:v,tokens}=parseArgs({tokens:true,options:Object.fromEntries(
    ['id','profile','add','lang','approved','inline','open','reopen','sample','running'].map(k=>[k,{type:
      ['id','profile','add','lang'].includes(k)?'string':'boolean'}]))})
  if (tokens.length!==Object.keys(v).length || [v.inline,v.open,v.reopen,v.add!==undefined,v.sample].filter(Boolean).length!==1 ||
      !!v.approved!==(v.add!==undefined) || (v.lang && !['ja','en','zh'].includes(v.lang)))fail('PANEL_USAGE')
  if (v.sample)return savePreview(render(sample(),{lang:v.lang,demo:true,running:v.running}),true)
  if(v.reopen && v.id===undefined)v.id=lastSidebar(root,v.profile)
  const board=snapshot(v.profile,v.id,v.reopen===true)
  const apply=numbers=>{
    selection(board.rows,numbers)
    const check=snapshot(v.profile,v.id)
    if (JSON.stringify(check)!==JSON.stringify(board))fail('REFRESH_LIST')
    return register(root,v.profile,check.rows,numbers)
  }
  if (v.add!==undefined){
    if(!/^[1-9]\d?(,[1-9]\d?)*$/.test(v.add))fail('INVALID_SELECTION')
    return {ok:true,confirmed:apply(v.add.split(',').map(Number))}
  }
  if(v.inline)return savePreview(render(board,{lang:v.lang,running:v.running}),false)
  const remaining=board.created+age-Date.now()
  const picker=await startPicker(session=>render(board,{lang:v.lang,live:true,running:v.running,session}),
    apply,Math.min(10*60*1000,remaining))
  try{
    orca(['tab','create','--url',picker.url,'--focus'])
    console.error('PICKER_OPEN '+board.id)
  }catch(e){picker.cancel();throw e}
  if(remaining<=0)return {ok:true,readOnly:true,id:board.id}
  return await picker.result
}

if (process.argv[1] && path.resolve(process.argv[1])===import.meta.filename) {
  try{
    const out=await main()
    console.log(JSON.stringify(out))
    if(out.ok===false)process.exitCode=1
  }catch(e){
    console.log(JSON.stringify({error:errorCode(e),confirmed:e.confirmed??[]}))
    process.exitCode=1
  }
}
