// Maintenance is deliberately limited to moving one setting or toggling one Orca repo.
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { hash } from './protocol.mjs'
import { readConfig, snapshot, fail, locked } from './local.mjs'
import { managedProject, inspectProject, orca } from './sidebar.mjs'
import { savePreview } from './panel.mjs'
import { cleanView } from './clean-view.mjs'

const profileName=/^(?!(?:con|prn|aux|nul|com\d|lpt\d)$)[a-z][a-z0-9-]{0,39}$/
const backupName=/^\d{13}-[a-f0-9]{24}$/
const projectKey=/^[a-f0-9]{16}$/
const token=/^\d{13}-[a-f0-9]{64}$/
const ttl=600000
const preserved=['ChatGPT','Codex','workspaces','files','ledger','skill','otherProfiles']
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})

// Resolve only known components, including intermediate directories. No user paths.
function directory(parent,name,create=false) {
  const dir=path.join(parent,name)
  if(create && !stat(dir))fs.mkdirSync(dir,{mode:0o700})
  const info=stat(dir)
  if(!info)return null
  if(!info.isDirectory() || info.isSymbolicLink() || path.relative(dir,fs.realpathSync.native(dir)))
    fail('UNSAFE_DIRECTORY')
  return dir
}
function fileAt(parent,name) {
  const file=path.join(parent,name),info=stat(file)
  if(!info)fail('FILE_NOT_FOUND')
  if(!info.isFile() || info.nlink!==1 || path.relative(file,fs.realpathSync.native(file)))
    fail('UNSAFE_FILE')
  return file
}
const entries=dir=>dir?fs.readdirSync(dir).sort():[]
function inventory(workspace,priv) {
  const result={preview:true,workspace,profiles:[],backups:[],projects:[],skipped:0,permanentDeletes:0}
  if(!priv)return result
  for(const name of entries(priv).filter(n=>n.endsWith('.json')&&profileName.test(n.slice(0,-5)))) {
    const profile=name.slice(0,-5)
    try {
      const file=fileAt(priv,name)
      readConfig(file,profile)
      result.profiles.push({profile,file})
    } catch {result.skipped++}
  }
  for(const kind of ['recovery','sidebar']) {
    const base=directory(priv,kind)
    for(const profile of entries(base).filter(p=>profileName.test(p))) {
      try {
        const scope=directory(base,profile)
        for(const target of entries(scope)) {
          if(!(kind==='recovery'?backupName:projectKey).test(target))continue
          try {
            const dir=directory(scope,target)
            if(kind==='recovery') {
              const file=fileAt(dir,'config.bak')
              if(!target.endsWith('-'+digest(file)))fail('BACKUP_CHANGED')
              readConfig(file,profile)
              result.backups.push({profile,target,file,saved:new Date(+target.slice(0,13)).toISOString()})
            } else {
              fileAt(dir,'project.json')
              result.projects.push({profile,target,folder:managedProject(dir).folder})
            }
          } catch {result.skipped++}
        }
      } catch {result.skipped++}
    }
  }
  return result
}

function digest(file) {return hash(fs.readFileSync(file)).slice(0,24)}
function checkIdle(priv,c) {
  if(stat(path.join(priv,'ledger.sqlite'))) {
    let db
    try {
      db=new DatabaseSync(fileAt(priv,'ledger.sqlite'),{readOnly:true,timeout:1500})
      const row=db.prepare("SELECT 1 FROM requests WHERE relay=? AND (state IS NULL OR state NOT IN ('completed','failed','reviewed')) LIMIT 1").get(c.relay)
      if(row)fail('PENDING_REQUEST')
    } finally { db?.close() }
  }
  const {last,pending,offset}=snapshot(c)
  if(last!=='idle' || pending!==0)fail('RELAY_BUSY_OR_UNKNOWN')
  return {last,pending,offset}
}

function settings(priv,action,profile,target,stamp) {
  const recovery=directory(priv,'recovery')
  const scope=recovery && directory(recovery,profile)
  const current=path.join(priv,profile+'.json')
  const reset=action==='reset'
  let source
  if(reset) source=fileAt(priv,profile+'.json')
  else {
    if(stat(current))fail('PROFILE_EXISTS')
    const archive=scope && directory(scope,target)
    if(!archive)fail('BACKUP_NOT_FOUND')
    source=fileAt(archive,'config.bak')
  }
  const c=readConfig(source,profile)
  if(!Number.isInteger(c.timeout) || c.timeout<1 || c.timeout>1800 || c.only===c.relay ||
     Object.keys(c).some(k=>!['profile','relay','only','project','timeout','home','exe'].includes(k)))
    fail('BAD_CONFIG')
  const fingerprint=digest(source)
  const backup=reset?stamp+'-'+fingerprint:target
  if(!backup.endsWith('-'+fingerprint))fail('BACKUP_CHANGED')
  if(reset && scope && stat(path.join(scope,backup)))fail('BACKUP_EXISTS')
  if(!reset) {
    for(const n of entries(priv).filter(n=>n.endsWith('.json'))) {
      const existing=readConfig(fileAt(priv,n),n.slice(0,-5))
      if(existing.relay===c.relay)fail('RELAY_ALREADY_BOUND')
    }
  }
  const destination=reset?path.join(priv,'recovery',profile,backup,'config.bak'):current
  return {source,destination,backup,scope:c.project,restricted:!!c.only,relay:checkIdle(priv,c),
    undo:reset?'restore':'reset'}
}
function changeSettings(priv,plan) {
  const {action,profile,backup,source,destination}=plan
  if(action==='reset') {
    const parent=directory(directory(priv,'recovery',true),profile,true)
    // A fresh exclusive directory prevents replacing an existing backup.
    fs.mkdirSync(path.join(parent,backup),{mode:0o700})
    directory(parent,backup)
    if(stat(destination) || !backup.endsWith('-'+digest(fileAt(priv,profile+'.json'))))
      fail('PREVIEW_CHANGED')
    fs.renameSync(source,destination)
  } else {
    // Restoring keeps the original backup and can never replace another profile.
    fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL)
  }
  if(!backup.endsWith('-'+digest(destination)))fail('CHANGE_NOT_CONFIRMED')
}

function parse(args) {
  if(!args.length || (args.length===1 && args[0]==='list')) return {action:'list'}
  const [action,...flags]=args
  if(!['reset','restore','hide','show'].includes(action))fail('INVALID_ACTION')
  let parsed
  try {
    parsed=parseArgs({args:flags,tokens:true,options:{
      profile:{type:'string'},target:{type:'string'},approved:{type:'boolean'},confirm:{type:'string'}
    }})
  } catch {fail('INVALID_ARGUMENTS')}
  const {profile,target,approved,confirm}=parsed.values
  if(parsed.tokens.length!==Object.keys(parsed.values).length)fail('REPEATED_ARGUMENT')
  if(!profileName.test(profile??''))fail('BAD_PROFILE')
  if(action==='reset'?target!==undefined:!(action==='restore'?backupName:projectKey).test(target??''))
    fail('INVALID_TARGET')
  if(approved || confirm!==undefined) {
    if(!approved || !token.test(confirm??''))fail('PREVIEW_REQUIRED')
    const age=Date.now()-Number(confirm.slice(0,13))
    if(age<0 || age>ttl)fail('PREVIEW_EXPIRED')
  }
  return {action,profile,target,confirm}
}

export function clean(root,args,run=orca) {
  const {action,profile,target,confirm}=parse(args)
  const workspace=fs.realpathSync.native(root)
  const priv=directory(workspace,'.gptmulti')
  if(action==='list')return inventory(workspace,priv)
  if(!priv)fail('NOT_CONFIGURED')
  const stamp=confirm?Number(confirm.slice(0,13)):Date.now()
  const base={workspace,action,profile,target,permanentDeletes:0,preserved}
  const sidebar=action==='hide'||action==='show'
  let parent,lock=path.join(priv,'maintenance.lock')
  if(sidebar) {
    const dir=directory(priv,'sidebar')
    const scope=dir && directory(dir,profile)
    parent=scope && directory(scope,target)
    if(!parent)fail('UNMANAGED_PROJECT')
    fileAt(parent,'project.json')
    lock=path.join(scope,'register.lock')
  }
  function plan() {
    if(!sidebar)return {...base,...settings(priv,action,profile,target,stamp)}
    const project=inspectProject(parent,run)
    if(project.hidden===(action==='hide'))fail('ALREADY_IN_REQUESTED_STATE')
    return {...base,project,affected:project.workspaces.length,
      surfaces:['sidebar','projectPicker','workspaceSwitcher'],stopsJobs:false,
      undo:action==='hide'?'show':'hide'}
  }
  const code=p=>stamp+'-'+hash(JSON.stringify([stamp,p]))
  if(stat(lock))fail('MAINTENANCE_LOCKED')
  if(!confirm) {
    const p=plan()
    return {preview:true,...p,confirm:code(p),expires:new Date(stamp+ttl).toISOString()}
  }
  return locked(lock,()=>{
    const p=plan()
    if(confirm!==code(p))fail('PREVIEW_CHANGED')
    if(Date.now()-stamp>ttl)fail('PREVIEW_EXPIRED')
    if(sidebar) {
      run(['repo',action==='hide'?'hide':'unhide','--repo','id:'+p.project.repoId])
      const after=inspectProject(parent,run)
      if(after.repoId!==p.project.repoId || after.hidden!==(action==='hide'))fail('CHANGE_NOT_CONFIRMED')
      p.project=after
    } else changeSettings(priv,p)
    return {preview:false,verified:true,...p}
  })
}

// Rendering is a preview-only operation. Never forward an approval through the view.
export function cleanCommand(root,args) {
  if(!args.includes('--inline'))return clean(root,args)
  if(args.includes('--approved') || args.some(arg=>arg==='--confirm'||arg.startsWith('--confirm=')))
    fail('PREVIEW_ONLY')
  const rest=[...args]
  rest.splice(rest.indexOf('--inline'),1)
  const pos=rest.indexOf('--lang')
  const lang=pos<0?'ja':rest.splice(pos,2)[1]
  if(!['ja','en','zh'].includes(lang))fail('INVALID_LANGUAGE')
  const p=clean(root,rest)
  if(!p.preview)fail('PREVIEW_ONLY')
  if(!process.env.ORCA_CHAT_SCRATCH_DIR)return {...p,visual:null}
  return {...p,...savePreview(cleanView(p,lang),false,'clean')}
}

if(process.argv[1] && path.resolve(process.argv[1])===import.meta.filename) {
  try {
    const root=path.resolve(import.meta.dirname,'../../../..')
    if(path.relative(fs.realpathSync.native(root),fs.realpathSync.native(process.cwd())))
      fail('RUN_FROM_GPTMULTI_ROOT')
    console.log(JSON.stringify(cleanCommand(root,process.argv.slice(2))))
  } catch(e) {
    console.log(JSON.stringify({error:/^[A-Z_0-9]+$/.test(e.code)?e.code:'CLEAN_CHECK_FAILED'}))
    process.exitCode=1
  }
}
