// Local follow-up list for one GPTMulti installation. Never enqueue a prompt.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { hash,uuid } from './protocol.mjs'
import { fail,readConfig } from './local.mjs'
import { urlFor } from './sidebar.mjs'

const label=value=>Array.from(String(value??'').replace(/[\p{Cc}\p{Cf}]/gu,' ')
  .replace(/\s+/g,' ').trim()).slice(0,160).join('')
const states=['doing','waiting','done']

export function taskManager(root,profile,rows=[],verify=()=>{}) {
  if(typeof profile!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(profile))fail('BAD_PROFILE')
  const priv=path.join(fs.realpathSync.native(root),'.gptmulti')
  const file=path.join(priv,'followups.sqlite')
  function config(){
    if(!fs.lstatSync(priv).isDirectory()||path.relative(priv,fs.realpathSync.native(priv)))fail('UNSAFE_DIRECTORY')
    const cfg=path.join(priv,profile+'.json')
    if(!fs.lstatSync(cfg).isFile())fail('BAD_CONFIG')
    return readConfig(cfg,profile)
  }
  const c=config()
  const scope=hash(JSON.stringify([profile,c.relay,c.project,c.only]))
  const numbers=new Map(rows.flatMap((r,i)=>r.source==='codex'?[]:[[r.id,i+1]]))
  function access(mode,fn){
    if(JSON.stringify(config())!==JSON.stringify(c))fail('PROFILE_CHANGED')
    const stat=fs.lstatSync(file,{throwIfNoEntry:false})
    if(stat&&(!stat.isFile()||stat.nlink!==1))fail('UNSAFE_FILE')
    if(!stat&&mode==='list')return []
    if(!stat&&mode!=='track')fail('TASK_CHANGED')
    const db=new DatabaseSync(file,{readOnly:['list','open'].includes(mode),timeout:2000})
    try{
      if(mode==='track')db.exec("CREATE TABLE IF NOT EXISTS followups ("+
        "scope TEXT, chat TEXT, ref TEXT PRIMARY KEY, title TEXT, state TEXT, revision INTEGER, updated INTEGER, UNIQUE(scope,chat))")
      return fn(db)
    } finally { db.close() }
  }
  function list(){
    return access('list',db=>db.prepare('SELECT * FROM followups WHERE scope=? ORDER BY updated DESC,rowid DESC').all(scope)
      .map(r=>{
        if(!uuid.test(r.ref)||!uuid.test(r.chat)||!states.includes(r.state))fail('BAD_TASK')
        return {ref:r.ref,title:label(r.title),state:r.state,revision:r.revision,n:numbers.get(r.chat)}
      }))
  }
  function open(ref){
    if(!uuid.test(ref))fail('INVALID_TASK')
    return access('open',db=>{
      const r=db.prepare('SELECT chat FROM followups WHERE scope=? AND ref=?').get(scope,ref)
      if(!r||!uuid.test(r.chat))fail('TASK_CHANGED')
      return urlFor(r.chat)
    })
  }
  function change(data){
    const {action,n,ref,revision}=data
    if(action==='track'){
      if(!Number.isSafeInteger(n)||n<1||n>rows.length)fail('INVALID_SELECTION')
      const row=rows[n-1]
      if(row.source==='codex'||!['all','none'].includes(c.project)||row.project!=='none'||!uuid.test(row.id)||
         !label(row.title)||(c.only&&row.id!==c.only))fail('OUT_OF_SCOPE')
      verify()
      access('track',db=>db.prepare("INSERT INTO followups VALUES (?,?,?,?,'doing',1,?) "+
        "ON CONFLICT(scope,chat) DO NOTHING").run(scope,row.id,randomUUID(),label(row.title),Date.now()))
    }else{
      if(!states.includes(action)&&action!=='release')fail('INVALID_ACTION')
      if(!uuid.test(ref)||!Number.isSafeInteger(revision))fail('INVALID_TASK')
      access('edit',db=>{
        const result=action==='release'
          ? db.prepare('DELETE FROM followups WHERE scope=? AND ref=? AND revision=?').run(scope,ref,revision)
          : db.prepare('UPDATE followups SET state=?,revision=revision+1,updated=? WHERE scope=? AND ref=? AND revision=?')
            .run(action,Date.now(),scope,ref,revision)
        if(!result.changes)fail('TASK_CHANGED')
      })
    }
    return list()
  }
  return {list,open,change}
}
