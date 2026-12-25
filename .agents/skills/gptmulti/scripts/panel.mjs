import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID,randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { spawnSync } from 'node:child_process'
import { fail } from './local.mjs'
import { uuid } from './protocol.mjs'
import { selectable,register,selection,orca } from './sidebar.mjs'

const root=path.resolve(import.meta.dirname,'../../../..')
const age=30*60*1000
const errorCode=e=>/^[A-Z_]+$/.test(e.code)?e.code:'PANEL_FAILED'
function snapshot(profile,id){
  if (!uuid.test(id) || !/^[a-z][a-z0-9-]{0,39}$/.test(profile)) fail('INVALID_REFERENCE')
  const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'cli.mjs'),'result','--profile',profile,'--id',id],
    {windowsHide:true,encoding:'utf8',maxBuffer:2*1024*1024,timeout:30000})
  let result
  try {result=JSON.parse(r.stdout)} catch {fail('RESULT_UNAVAILABLE')}
  if (r.status!==0 || result.op!=='sidebar' || result.state!=='completed' ||
      !result.proof?.relayDone || result.id!==id || result.profile!==profile ||
      !Array.isArray(result.untrustedData?.chats)) fail('VERIFIED_SIDEBAR_REQUIRED')
  if (!Number.isSafeInteger(result.created) || Date.now()-result.created>age ||
      result.created>Date.now()) fail('REFRESH_LIST')
  return {id,created:result.created,rows:result.untrustedData.chats,more:!!result.untrustedData.nextCursor}
}

export function render(board,{lang,live=false,demo=false,running=false}={}) {
  const data={lang,live,demo,running,id:board.id,created:board.created,more:board.more,rows:[]}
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

// An inline visual has no host write bridge. For the interactive tab serve one
// snapshot on loopback, accept exactly one same-origin selection, then close.
export async function startPicker(html,apply,ttl=10*60*1000){
  const route='/'+randomBytes(24).toString('hex')
  let finish,used=false
  const result=new Promise(resolve=>{finish=resolve})
  const server=createServer(async(req,res)=>{
    const reply=(status,body,mime='application/json')=>{
      res.writeHead(status,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store',
        'X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
      res.end(body)
    }
    if (req.headers.host!==host || req.url!==route || used) return reply(404,'{}')
    if (req.method==='GET') return reply(200,html,'text/html')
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
      if (typeof body.cancel!=='boolean' || !Array.isArray(body.numbers) ||
          !body.numbers.every(Number.isSafeInteger))return reply(400,'{}')
    }catch {return reply(400,'{}')}
    if(used)return reply(409,'{}')
    used=true
    clearTimeout(timer)
    let output
    try {
      output=body.cancel?{ok:true,cancelled:true}:{ok:true,confirmed:await apply(body.numbers)}
    }catch(e){output={ok:false,error:errorCode(e),confirmed:e.confirmed??[]}}
    reply(output.ok?200:409,JSON.stringify({ok:output.ok,error:output.error,count:output.confirmed?.length}))
    server.close()
    finish(output)
  })
  server.requestTimeout=15000
  server.headersTimeout=10000
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port,origin='http://'+host
  const cancel=()=>{
    if(used)return
    used=true
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    finish({ok:false,error:'PICKER_CLOSED'})
  }
  const timer=setTimeout(cancel,ttl)
  return {url:origin+route,result,cancel}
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
    ['id','profile','add','lang','approved','inline','open','sample','running'].map(k=>[k,{type:
      ['id','profile','add','lang'].includes(k)?'string':'boolean'}]))})
  if (tokens.length!==Object.keys(v).length || [v.inline,v.open,v.add!==undefined,v.sample].filter(Boolean).length!==1 ||
      !!v.approved!==(v.add!==undefined) || (v.lang && !['ja','en','zh'].includes(v.lang)))fail('PANEL_USAGE')
  if (v.sample)return savePreview(render(sample(),{lang:v.lang,demo:true,running:v.running}),true)
  const board=snapshot(v.profile,v.id)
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
  const html=render(board,{lang:v.lang,live:v.open===true,running:v.running})
  if(v.inline)return savePreview(html,false)
  const picker=await startPicker(html,apply)
  try{
    orca(['tab','create','--url',picker.url,'--focus'])
    console.error('PICKER_OPEN')
    return await picker.result
  }finally{picker.cancel()}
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
