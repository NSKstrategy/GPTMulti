import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { hash, projectId, uuid } from './protocol.mjs'
import { fail } from './local.mjs'

const key = id => hash(id).slice(0,16)
const normalize = p => path.normalize(path.resolve(p)).toLowerCase()
const same = (a,b) => typeof a==='string' && normalize(a)===normalize(b)
const safeName = value => Array.from(String(value??'').replace(/[\p{Cc}\p{Cf}]/gu,' ')
  .replace(/\s+/g,' ').trim()).slice(0,100).join('')
export const urlFor = id => ['https:','','chatgpt.com','c',id].join('/')

const inbox='GPTMulti'
const codexGroup=p=>typeof p==='string'&&p.startsWith('codex-')&&uuid.test(p.slice(6))
const isCodex=row=>row.source==='codex'
const refUrl=row=>isCodex(row)?['codex:','','threads',row.id].join('/'):urlFor(row.id)
const shortcut=codex=>codex?'Codex.url':'ChatGPT.url'
const branchName=(id,codex)=>'chat-'+key(codex?'codex:'+id:id)

export function selectable(row) {
  if(row.ambiguous||!uuid.test(row.id)||!safeName(row.title))return false
  if(!isCodex(row)&&row.source!==undefined&&row.source!=='chatgpt')return false
  if(row.project==='none')return row.projectTitle==null
  return (projectId.test(row.project)||(isCodex(row)&&codexGroup(row.project)))&&!!safeName(row.projectTitle)
}

export function selection(rows,numbers) {
  if (!Array.isArray(numbers) || !numbers.length || new Set(numbers).size!==numbers.length)
    fail('INVALID_SELECTION')
  return [...numbers].sort((a,b)=>a-b).map(n=>{
    if (!Number.isSafeInteger(n) || n<1 || n>rows.length) fail('INVALID_SELECTION')
    const row = rows[n-1]
    if (!selectable(row)) fail('INCOMPLETE_CHAT')
    return row
  })
}

function orcaCommand(args) {
  // Pin calls to the local runtime. Never accept a host, a selector or a path from the visual.
  const env = {...process.env}
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_ENVIRONMENT
  const exe = env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT?'orca-dev':'orca.exe')
  return [exe,[...args,'--json'],{encoding:'utf8',windowsHide:true,timeout:45000,
    maxBuffer:8*1024*1024,shell:false,env}]
}

export function orca(args) {
  return orcaResult(spawnSync(...orcaCommand(args)))
}

// Navigation waits for the HTTP response served by this same Node process.
export async function orcaBrowser(args) {
  const result=await new Promise(resolve=>execFile(...orcaCommand(args),
    (err,stdout)=>resolve({stdout,status:err?1:0})))
  return orcaResult(result)
}

function orcaResult(p){
  let data
  try {data=JSON.parse(p.stdout)} catch {fail('ORCA_UNAVAILABLE')}
  if (p.status!==0 || !data?.ok || !data.result) {
    const code=String(data?.error?.code??'')
    fail(/^[a-z_]+$/i.test(code)?'ORCA_'+code.toUpperCase():'ORCA_FAILED')
  }
  return data.result
}

// Each managed project has an independent local repository with a single empty commit.
// Additional checkouts avoid launching terminals, agents or workspace startup tasks.
function git(dir,...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)))
  const devNull=process.platform==='win32'?'NUL':'/dev/null'
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:devNull,GIT_TERMINAL_PROMPT:'0'})
  const p=spawnSync('git',['-C',dir,'-c','core.hooksPath='+devNull,'-c','core.longpaths=true',
    '-c','core.fsmonitor=false',...args],{env,shell:false,windowsHide:true,timeout:20000,encoding:'utf8'})
  if (p.status!==0) fail('LOCAL_GIT_FAILED')
  return p.stdout.trim()
}
function stat(p) {
  const s=fs.lstatSync(p,{throwIfNoEntry:false})
  if (s?.isSymbolicLink()) fail('UNSAFE_SIDEBAR_PATH')
  return s
}
function directory(parent,name) {
  const p=path.join(parent,name)
  if (!stat(p)) fs.mkdirSync(p,{mode:0o700})
  if (!stat(p)?.isDirectory() || !same(fs.realpathSync.native(p),p)) fail('UNSAFE_SIDEBAR_PATH')
  return p
}
function readJson(p) {
  if (!stat(p)?.isFile()) fail('UNMANAGED_PROJECT')
  return JSON.parse(fs.readFileSync(p,'utf8'))
}
function createFile(p,text) {
  fs.writeFileSync(p,text,{flag:'wx',mode:0o600})
}
function createOrMatch(p,text) {
  if (!stat(p)) createFile(p,text)
  if (!stat(p)?.isFile() || fs.readFileSync(p,'utf8')!==text) fail('SIDEBAR_CONFLICT')
}
// Match live Orca identities, never titles, directory names or old journal hits.
// Read only the provider ID on the current handle for each listed Codex agent.
export function managedCodex(run=orca,file=path.join(process.env.APPDATA||'', 'orca','agent-session-domain.db')){
  const listing=run(['agent','list'])
  if(listing.truncated!==false||!Array.isArray(listing.agents))fail('ORCA_STATUS_UNKNOWN')
  const agents=listing.agents.filter(a=>a.agent==='codex')
  const managed=new Map()
  if(!agents.length)return managed
  if(!path.isAbsolute(file)||!stat(file)?.isFile())fail('ORCA_STATUS_UNKNOWN')
  const db=new DatabaseSync(file,{readOnly:true,timeout:1500})
  try{
    const lookup=db.prepare("SELECT json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId') AS thread FROM agent_session_records WHERE session_id=? AND json_extract(record_json,'$.provider')='codex'")
    for(const a of agents){
      if(!a.orcaSessionId)fail('ORCA_STATUS_UNKNOWN')
      const id=lookup.get(a.orcaSessionId.replace(/^orca_session_id:/,''))?.thread
      if(!uuid.test(id))fail('ORCA_STATUS_UNKNOWN')
      if(managed.has(id))fail('ORCA_STATUS_UNKNOWN')
      managed.set(id,{workspace:safeName(a.workspace),session:a.orcaSessionId,kind:a.kind,
        state:a.state,title:safeName(a.title)})
    }
  }finally{db.close()}
  return managed
}

export function destinations(rows,run=orca,lookup=managedCodex){
  let links,managed
  try{
    const data=run(['worktree','list','--limit','10000'])
    if(data.truncated===false&&Array.isArray(data.worktrees))
      links=new Set(data.worktrees.map(w=>w.comment).filter(Boolean))
  }catch{}
  if(rows.some(isCodex)){
    try{managed=lookup(run)}catch{}
  }
  return rows.map(row=>{
    if(isCodex(row)&&managed?.has(row.id))return {block:'managed',workspace:managed.get(row.id).workspace}
    if(links?.has(refUrl(row)))return {block:'registered'}
    if(isCodex(row)&&(!managed||!links))return {block:'unknownOwner'}
    return {}
  })
}

function folderName(first) {
  if(first.project==='none')return inbox
  const name=Array.from(safeName(first.projectTitle).replace(/[<>:"/\\|?*]/g,'_'))
    .slice(0,38).join('').replace(/[. ]+$/g,'')
  return (codexGroup(first.project)?'Codex - ':'GPT - ')+(name||'Project')+' ['+key(first.project).slice(0,6)+']'
}
export function managedProject(parent) {
  const m=readJson(path.join(parent,'project.json'))
  if(m.project==='none'){
    if(m.first!==null||m.folder!==inbox||path.basename(parent)!==key('none'))fail('UNMANAGED_PROJECT')
    return m
  }
  const codex=codexGroup(m.project)
  if ((!projectId.test(m.project)&&!codex) || path.basename(parent)!==key(m.project) ||
      !uuid.test(m.first) || typeof m.folder!=='string' ||
      !m.folder.startsWith(codex?'Codex - ':'GPT - ') || /[\\/:<>|?*\p{Cc}\p{Cf}]/u.test(m.folder) ||
      !m.folder.endsWith(' ['+key(m.project).slice(0,6)+']')) fail('UNMANAGED_PROJECT')
  return m
}
// An explicitly linked inbox runs the original installation, with the original
// ledger and sidebar. Keep Orca's cwd at the inbox so new tabs open there.
export function controllerWorkspace(root){
  const host=fs.realpathSync.native(root),here=fs.realpathSync.native(process.cwd())
  if(!path.relative(host,here))return here
  const parent=path.dirname(here)
  const profile=path.basename(path.dirname(parent))
  const expected=path.join(host,'.gptmulti','sidebar',profile,key('none'),inbox)
  if(!/^[a-z][a-z0-9-]{0,39}$/.test(profile)||path.relative(expected,here))
    fail('RUN_FROM_GPTMULTI_ROOT')
  const sub=path.join('.agents','skills','gptmulti')
  const entry=path.join(here,sub)
  if(!fs.lstatSync(entry,{throwIfNoEntry:false})?.isSymbolicLink()||
     path.relative(path.join(host,sub),fs.realpathSync.native(entry))||
     managedProject(parent).project!=='none'||!stat(path.join(here,'.git'))?.isDirectory())
    fail('RUN_FROM_GPTMULTI_ROOT')
  return here
}

function prepare(base,items) {
  const first=items[0]??{project:'none'}, parent=directory(base,key(first.project))
  const marker=path.join(parent,'project.json')
  if (!stat(marker)) {
    if (fs.readdirSync(parent).length) fail('UNMANAGED_PROJECT')
    createFile(marker,JSON.stringify({project:first.project,first:first.project==='none'?null:first.id,folder:folderName(first)}))
  }
  const m=managedProject(parent)
  if (m.project!==first.project) fail('UNMANAGED_PROJECT')
  const main=directory(parent,m.folder)
  if (!stat(path.join(main,'.git'))) {
    if (fs.readdirSync(main).length) fail('UNMANAGED_PROJECT')
    git(main,'init','--quiet','--template=','--initial-branch=main')
    git(main,'-c','user.name=GPTMulti','-c','user.email=gptmulti@localhost',
      'commit','--allow-empty','--no-gpg-sign','-qm','Local chat references')
    createFile(path.join(directory(path.join(main,'.git'),'info'),'exclude'),'*\n')
  }
  if (!stat(path.join(main,'.git'))?.isDirectory() || !same(git(main,'rev-parse','--show-toplevel'),main)
      || git(main,'remote')) fail('UNMANAGED_PROJECT')
  const targets=items.map(row=>{
    const branch=branchName(row.id,isCodex(row))
    const dir=m.first===row.id ? main : path.join(parent,branch)
    if (!stat(dir)) git(main,'worktree','add','--quiet','-b',branch,dir,'HEAD')
    if (!stat(dir)?.isDirectory() || !same(git(dir,'rev-parse','--show-toplevel'),dir) ||
        !same(git(dir,'rev-parse','--path-format=absolute','--git-common-dir'),path.join(main,'.git')))
      fail('UNMANAGED_PROJECT')
    const url=refUrl(row)
    createOrMatch(path.join(dir,shortcut(isCodex(row))),'[InternetShortcut]\r\nURL='+url+'\r\n')
    return {dir,url,title:safeName(row.title)+' ['+key(row.id).slice(0,6)+']',id:row.id}
  })
  return {main,targets}
}

function one(rows,match,code) {
  if (!Array.isArray(rows)) fail('ORCA_SCHEMA')
  const hits=rows.filter(match)
  if (hits.length!==1) fail(code)
  return hits[0]
}
function bind(project,run,done) {
  const {main,targets}=project
  const listing=()=>{
    const result=run(['repo','list'])
    if(result.truncated)fail('INCOMPLETE_ORCA_LIST')
    return result.repos
  }
  const matches=r=>same(r.path,main)
  const existing=listing()
  if (!Array.isArray(existing)) fail('ORCA_SCHEMA')
  if (!existing.some(matches)){
    if(path.basename(main)===inbox&&existing.some(r=>r.displayName?.toLowerCase()===inbox.toLowerCase()))
      fail('INBOX_NAME_CONFLICT')
    run(['repo','add','--kind','git','--path',main])
  }
  const repo=one(listing(),matches,'REPO_NOT_CONFIRMED')
  if (repo.kind!=='git' || repo.hiddenAt!=null || !repo.id) fail('CHECK_MANAGED_PROJECT')
  const ref='id:'+repo.id
  if (targets.some(t=>t.dir!==main) && repo.externalWorktreeVisibility!=='show')
    run(['repo','set','--repo',ref,'--external-worktree-visibility','show'])
  const list=()=>{
    const result=run(['worktree','list','--repo',ref,'--limit','10000'])
    if (result.truncated) fail('INCOMPLETE_ORCA_LIST')
    return result.worktrees
  }
  const find=(all,t)=>one(all,w=>w.repoId===repo.id && w.hostId==='local' && !w.isArchived &&
    w.id && same(w.path,t.dir),'WORKSPACE_NOT_CONFIRMED')
  const before=list()
  if(path.basename(main)===inbox){
    const home=find(before,{dir:main})
    if(home.comment||repo.displayName!==inbox)fail('CHECK_MANAGED_PROJECT')
  }
  for (const t of targets) {
    const w=find(before,t)
    if (w.comment && w.comment!==t.url) fail('SIDEBAR_CONFLICT')
    if (w.comment!==t.url)
      run(['worktree','set','--worktree','id:'+w.id,'--display-name',t.title,'--comment',t.url])
    t.expected=w.comment===t.url?w.displayName:t.title
  }
  const after=list()
  for (const t of targets) {
    const w=find(after,t)
    if (w.displayName!==t.expected || w.comment!==t.url) fail('REGISTRATION_NOT_CONFIRMED')
    done.push({chat:t.id,project:repo.displayName,workspace:w.displayName})
  }
}

// A visibility change affects every workspace. Reject partial or mixed ownership.
export function inspectProject(parent,run=orca) {
  const m=managedProject(parent)
  const main=path.join(parent,m.folder)
  if(!stat(main)?.isDirectory() || !stat(path.join(main,'.git'))?.isDirectory() ||
     !same(fs.realpathSync.native(main),main) || git(main,'remote')) fail('UNMANAGED_PROJECT')
  const listing=run(['repo','list'])
  if(listing.truncated) fail('INCOMPLETE_ORCA_LIST')
  const repo=one(listing.repos,r=>same(r.path,main),'REPO_NOT_CONFIRMED')
  if(repo.kind!=='git' || !repo.id || (repo.hostId && repo.hostId!=='local') ||
     listing.repos.filter(r=>r.id===repo.id).length!==1) fail('CHECK_MANAGED_PROJECT')
  const result=run(['worktree','list','--repo','id:'+repo.id,'--limit','10000'])
  if(result.truncated!==false || !Array.isArray(result.worktrees)) fail('INCOMPLETE_ORCA_LIST')
  const seen=new Set()
  const workspaces=result.worktrees.map(w=>{
    if(!w.id||w.repoId!==repo.id||w.hostId!=='local'||w.isArchived)fail('UNMANAGED_WORKSPACE')
    if(m.project==='none'&&same(w.path,main)){
      if(w.comment||seen.has(null))fail('UNMANAGED_WORKSPACE')
      seen.add(null)
      return {id:w.id,name:safeName(w.displayName),path:main}
    }
    const id=String(w.comment).split('/').at(-1)
    const codex=w.comment===refUrl({source:'codex',id})
    if(!uuid.test(id)||(!codex&&w.comment!==urlFor(id))||
       (codexGroup(m.project)&&!codex))fail('UNMANAGED_WORKSPACE')
    const ref=codex?'codex:'+id:id
    if(seen.has(ref))fail('UNMANAGED_WORKSPACE')
    seen.add(ref)
    const dir=id===m.first?main:path.join(parent,branchName(id,codex))
    const link=path.join(dir,shortcut(codex))
    if(!same(w.path,dir) || !stat(dir)?.isDirectory() || !same(fs.realpathSync.native(dir),dir) ||
       !stat(path.join(dir,'.git')) || !stat(link)?.isFile() ||
       fs.readFileSync(link,'utf8')!=='[InternetShortcut]\r\nURL='+w.comment+'\r\n' ||
       !same(git(dir,'rev-parse','--path-format=absolute','--git-common-dir'),path.join(main,'.git')))
      fail('UNMANAGED_WORKSPACE')
    return {id:w.id,name:safeName(w.displayName),path:dir}
  }).sort((a,b)=>a.path.localeCompare(b.path))
  if((!seen.has(m.first)&&!seen.has('codex:'+m.first)) || fs.readdirSync(parent).length!==workspaces.length+1)
    fail('INCOMPLETE_ORCA_LIST')
  return {repoId:repo.id,name:safeName(repo.displayName),path:main,hidden:repo.hiddenAt!=null,workspaces}
}

export function register(root,profile,rows,numbers,run=orca,lookup=managedCodex) {
  return addGroups(root,profile,selection(rows,numbers),run,lookup)
}

// Explicit provisioning is optional. Normal registration creates the inbox lazily.
export function prepareInbox(root,profile,run=orca){
  addGroups(root,profile,[],run,managedCodex)
  return {ok:true,project:inbox}
}

function addGroups(root,profile,picked,run,lookup){
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(profile)) fail('BAD_PROFILE')
  const groups=new Map()
  if(!picked.length)groups.set('none',[])
  for (const row of picked) {
    if (!groups.has(row.project)) groups.set(row.project,[])
    groups.get(row.project).push(row)
  }
  const priv=directory(fs.realpathSync.native(root),'.gptmulti')
  const base=directory(directory(priv,'sidebar'),profile)
  const lock=path.join(base,'register.lock')
  if(stat(lock))fail('REGISTRATION_LOCKED')
  createFile(lock,String(process.pid))
  const done=[]
  try {
    if(picked.some(isCodex)){
      const checks=destinations(picked,run,lookup)
      for(const {block} of checks){
        if(block==='unknownOwner')fail('ORCA_STATUS_UNKNOWN')
        if(block==='managed'||block==='registered')fail('ALREADY_MANAGED')
      }
    }
    for(const items of groups.values())bind(prepare(base,items),run,done)
    return done
  } catch(e) {
    e.confirmed=done
    throw e
  } finally {fs.unlinkSync(lock)}
}
