import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { hash, projectId, uuid } from './protocol.mjs'
import { fail } from './local.mjs'

const key = id => hash(id).slice(0,16)
const normalize = p => path.normalize(path.resolve(p)).toLowerCase()
const same = (a,b) => typeof a==='string' && normalize(a)===normalize(b)
const safeName = value => Array.from(String(value??'').replace(/[\p{Cc}\p{Cf}]/gu,' ')
  .replace(/\s+/g,' ').trim()).slice(0,100).join('')
export const urlFor = id => ['https:','','chatgpt.com','c',id].join('/')

export function selectable(row) {
  return uuid.test(row.id) && projectId.test(row.project) && !!safeName(row.title) &&
    !!safeName(row.projectTitle)
}

export function selection(rows,numbers) {
  if (!Array.isArray(numbers) || !numbers.length || new Set(numbers).size!==numbers.length)
    fail('INVALID_SELECTION')
  return [...numbers].sort((a,b)=>a-b).map(n=>{
    if (!Number.isSafeInteger(n) || n<1 || n>rows.length) fail('INVALID_SELECTION')
    const row = rows[n-1]
    if (row.project==='none') fail('PROJECT_REQUIRED')
    if (!selectable(row)) fail('INCOMPLETE_CHAT')
    return row
  })
}

export function orca(args) {
  // Pin calls to the local runtime. Never accept a host, a selector or a path from the visual.
  const env = {...process.env}
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_ENVIRONMENT
  const exe = env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT?'orca-dev':'orca.exe')
  const p = spawnSync(exe,[...args,'--json'],{encoding:'utf8',windowsHide:true,timeout:45000,
    maxBuffer:8*1024*1024,shell:false,env})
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
function folderName(first) {
  const name=Array.from(safeName(first.projectTitle).replace(/[<>:"/\\|?*]/g,'_'))
    .slice(0,38).join('').replace(/[. ]+$/g,'')
  return 'GPT - '+(name||'Project')+' ['+key(first.project).slice(0,6)+']'
}
export function managedProject(parent) {
  const m=readJson(path.join(parent,'project.json'))
  if (!projectId.test(m.project) || path.basename(parent)!==key(m.project) ||
      !uuid.test(m.first) || typeof m.folder!=='string' ||
      !m.folder.startsWith('GPT - ') || /[\\/:<>|?*\p{Cc}\p{Cf}]/u.test(m.folder) ||
      !m.folder.endsWith(' ['+key(m.project).slice(0,6)+']')) fail('UNMANAGED_PROJECT')
  return m
}
function prepare(base,items) {
  const first=items[0], parent=directory(base,key(first.project))
  const marker=path.join(parent,'project.json')
  if (!stat(marker)) {
    if (fs.readdirSync(parent).length) fail('UNMANAGED_PROJECT')
    createFile(marker,JSON.stringify({project:first.project,first:first.id,folder:folderName(first)}))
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
    const branch='chat-'+key(row.id)
    const dir=m.first===row.id ? main : path.join(parent,branch)
    if (!stat(dir)) git(main,'worktree','add','--quiet','-b',branch,dir,'HEAD')
    if (!stat(dir)?.isDirectory() || !same(git(dir,'rev-parse','--show-toplevel'),dir) ||
        !same(git(dir,'rev-parse','--path-format=absolute','--git-common-dir'),path.join(main,'.git')))
      fail('UNMANAGED_PROJECT')
    const url=urlFor(row.id)
    createOrMatch(path.join(dir,'ChatGPT.url'),'[InternetShortcut]\r\nURL='+url+'\r\n')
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
  const listing=()=>run(['repo','list']).repos
  const matches=r=>same(r.path,main)
  const existing=listing()
  if (!Array.isArray(existing)) fail('ORCA_SCHEMA')
  if (!existing.some(matches)) run(['repo','add','--kind','git','--path',main])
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
    const id=String(w.comment).split('/').at(-1)
    if(!uuid.test(id) || w.comment!==urlFor(id) || seen.has(id) || !w.id ||
       w.repoId!==repo.id || w.hostId!=='local' || w.isArchived) fail('UNMANAGED_WORKSPACE')
    seen.add(id)
    const dir=id===m.first?main:path.join(parent,'chat-'+key(id))
    const link=path.join(dir,'ChatGPT.url')
    if(!same(w.path,dir) || !stat(dir)?.isDirectory() || !same(fs.realpathSync.native(dir),dir) ||
       !stat(path.join(dir,'.git')) || !stat(link)?.isFile() ||
       fs.readFileSync(link,'utf8')!=='[InternetShortcut]\r\nURL='+w.comment+'\r\n' ||
       !same(git(dir,'rev-parse','--path-format=absolute','--git-common-dir'),path.join(main,'.git')))
      fail('UNMANAGED_WORKSPACE')
    return {id:w.id,name:safeName(w.displayName),path:dir}
  }).sort((a,b)=>a.path.localeCompare(b.path))
  if(!seen.has(m.first) || fs.readdirSync(parent).length!==workspaces.length+1)
    fail('INCOMPLETE_ORCA_LIST')
  return {repoId:repo.id,name:safeName(repo.displayName),path:main,hidden:repo.hiddenAt!=null,workspaces}
}

export function register(root,profile,rows,numbers,run=orca) {
  const picked=selection(rows,numbers)
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(profile)) fail('BAD_PROFILE')
  const groups=new Map()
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
    for(const items of groups.values())bind(prepare(base,items),run,done)
    return done
  } catch(e) {
    e.confirmed=done
    throw e
  } finally {fs.unlinkSync(lock)}
}
