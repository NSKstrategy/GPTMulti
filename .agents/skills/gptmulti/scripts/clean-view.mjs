// Read-only HTML for Orca Chat. No script, approval code, relay ID or action URL.
import path from 'node:path'
import { fail } from './local.mjs'

const copy={
  ja:{
    header:'クリーン',list:'対象を選ぶ',reset:'設定を退避',restore:'設定を復元',hide:'プロジェクトを非表示',show:'プロジェクトを再表示',
    preview:'確認用',zero:'完全削除 0 件',profiles:'現在の設定',backups:'退避した設定',projects:'左ペインの登録記録',
    empty:'この作業場所に対象はありません。',skipped:'確認できなかった項目',location:'操作元',folder:'対象フォルダー',profile:'設定名',
    source:'元のファイル',destination:'保存先',project:'対象プロジェクト',children:'配下のチャット',undo:'元に戻すには',
    resetNote:'次回は同じ名前で初期設定できます。左ペインの登録はそのままです。',
    restoreNote:'退避した設定をコピーします。同名の設定があれば上書きせずに停止します。',
    hideNote:'配下の全項目が左ペイン、プロジェクト一覧、作業場所の切替候補から隠れます。実行中の処理は続きます。',
    showNote:'配下の全項目が左ペイン、プロジェクト一覧、作業場所の切替候補に戻ります。',
    kept:'残るもの',items:'ChatGPT・Codexの会話、作業ファイル、Git、処理履歴、他の設定、Skill本体',
    choose:'対象と希望する操作をチャットで伝えてください。次に変更内容を確認できます。',
    confirm:'実行する場合は、この操作をチャットで承認してください。',until:'確認期限',sample:'見本'
  },
  en:{
    header:'Cleanup',list:'Select an item',reset:'Back up settings',restore:'Restore settings',hide:'Hide project',show:'Show project',
    preview:'Preview',zero:'0 permanent deletions',profiles:'Active settings',backups:'Backups',projects:'Sidebar records',
    empty:'No items in this workspace.',skipped:'Items we could not verify',location:'Current workspace',folder:'Project folder',profile:'Profile',
    source:'Source',destination:'Destination',project:'Project',children:'Affected workspaces',undo:'Undo with',
    resetNote:'You can set up this profile again. Sidebar entries stay in place.',
    restoreNote:'The backup is copied. An existing profile with this name will block the restore.',
    hideNote:'All workspaces in this project disappear from the sidebar, project list and workspace switcher. Jobs keep running.',
    showNote:'All workspaces in this project return to the sidebar, project list and workspace switcher.',
    kept:'Kept',items:'ChatGPT and Codex chats, files, Git, request history, other profiles and the skill',
    choose:'Tell the chat which item and action you want to preview.',
    confirm:'Approve this action in chat to proceed.',until:'Expires',sample:'Sample'
  },
  zh:{
    header:'清理',list:'选择项目',reset:'备份当前配置',restore:'恢复配置',hide:'隐藏项目',show:'重新显示项目',
    preview:'预览',zero:'永久删除 0 项',profiles:'当前配置',backups:'已备份的配置',projects:'侧边栏登记记录',
    empty:'当前工作区没有可操作的项目。',skipped:'无法确认的项目数',location:'当前工作区',folder:'项目文件夹',profile:'配置名称',
    source:'原文件',destination:'保存位置',project:'项目',children:'受影响的工作区',undo:'撤销操作',
    resetNote:'下次可用原名称重新设置。侧边栏的登记记录保持不变。',
    restoreNote:'将复制备份。如存在同名配置，则会停止恢复，不会覆盖。',
    hideNote:'该项目的所有工作区都将从侧边栏、项目列表和工作区切换器中隐藏。正在运行的任务会继续。',
    showNote:'该项目的所有工作区都会重新出现在侧边栏、项目列表和工作区切换器中。',
    kept:'保留内容',items:'ChatGPT 和 Codex 的对话、工作文件、Git、请求记录、其他配置和技能',
    choose:'请在聊天中说明要预览的项目和操作。',
    confirm:'如需执行，请在聊天中确认此操作。',until:'确认截止时间',sample:'示例'
  }
}

const esc=s=>String(s).replace(/[\p{Cc}\p{Cf}]/gu,' ').replaceAll('&','&amp;')
  .replaceAll('<','&lt;').replaceAll('>','&gt;')
const row=(label,value)=>'<div class="row"><dt>'+esc(label)+'</dt><dd><bdi>'+esc(value)+'</bdi></dd></div>'
const group=(title,items)=>items.length?'<section><h2>'+esc(title)+' <span>'+items.length+
  '</span></h2><ul>'+items.map(i=>'<li><bdi>'+esc(i)+'</bdi></li>').join('')+'</ul></section>':''

export function cleanView(p,lang='ja',{sample=false}={}) {
  if(!Object.hasOwn(copy,lang) || p.preview!==true || p.permanentDeletes!==0)fail('PREVIEW_ONLY')
  const t=copy[lang],a=p.action??'list'
  if(!['list','reset','restore','hide','show'].includes(a))fail('INVALID_ACTION')
  const date=value=>new Date(value).toLocaleString(lang,{dateStyle:'short',timeStyle:'medium'})
  let content='<dl>'+row(t.location,p.workspace)
  if(a==='list') {
    content+='</dl>'+group(t.profiles,p.profiles.map(v=>v.profile+'  ·  '+path.basename(v.file)))+
      group(t.backups,p.backups.map(v=>v.profile+'  ·  '+date(v.saved)))+
      group(t.projects,p.projects.map(v=>v.folder+'  ·  '+v.profile))
    if(p.skipped)content+='<p>'+t.skipped+' ('+p.skipped+')</p>'
    else if(!p.profiles.length&&!p.backups.length&&!p.projects.length)content+='<p>'+t.empty+'</p>'
  } else {
    content+=row(t.profile,p.profile)
    if(p.project)content+=row(t.project,p.project.name)+row(t.folder,p.project.path)+'</dl>'+
      group(t.children,p.project.workspaces.map(w=>w.name||path.basename(w.path)))
    else content+=row(t.source,p.source)+row(t.destination,p.destination)+'</dl>'
    content+='<p class="impact">'+t[a+'Note']+'</p><dl>'+row(t.undo,t[p.undo])+'</dl>'
  }
  const next=a==='list'?(p.profiles.length+p.projects.length+p.backups.length?t.choose:''):
    (sample?'':t.confirm+' '+t.until+' '+esc(date(p.expires)))
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<title>GPTMulti · ${t.header}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--ink:#18263a;--quiet:#526578;--border:#dbe3eb;--sub:#f4f7fa;--green:#08644e;--mint:#e3f6ee}
@media(prefers-color-scheme:dark){:root{--bg:#141a21;--ink:#eff6ff;--quiet:#b0c1d5;--border:#364553;--sub:#202b37;--green:#89eec7;--mint:#143d35}}
*{box-sizing:border-box}body{margin:0;padding:14px;background:var(--sub);color:var(--ink);font:14px/1.6 system-ui,sans-serif}
main{max-width:720px;margin:auto;border:1px solid var(--border);border-radius:16px;padding:clamp(16px,4vw,28px);background:var(--bg)}
header,h1{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}header,dt,footer{color:var(--quiet);font-size:13px}
small,h2 span{padding:3px 10px;border-radius:20px;background:var(--sub);font:600 12px system-ui;color:var(--quiet)}
h1{font-size:21px;line-height:1.35;margin:12px 0 20px}.safe{background:var(--mint);color:var(--green);padding:6px 12px}
dl,p{margin:12px 0}.row{display:grid;grid-template-columns:minmax(96px,24%) 1fr;border-top:1px solid var(--border);padding:9px 0;gap:12px}dd{margin:0;overflow-wrap:anywhere}
h2{font-size:14px;margin:16px 0 6px}h2 span{margin-left:5px}ul{list-style:none;padding:0;margin:0}li{display:flex;gap:10px;align-items:baseline;overflow-wrap:anywhere;padding:4px 0}
li:before{content:"";height:7px;width:7px;flex:none;border-radius:50%;background:#5687ca}
.impact{padding:12px 14px;background:var(--sub);border-radius:9px}.keep{padding:12px 14px;color:var(--green);background:var(--mint);border-radius:9px}
footer{margin-top:16px}footer:empty{display:none}@media(max-width:420px){body{padding:4px}.row{display:block}dt{margin-bottom:4px}}
</style></head><body><main>
<header><strong>GPTMulti　/　${t.header}</strong><small>${sample?t.sample:t.preview}</small></header>
<h1>${t[a]} <small class="safe">${t.zero}</small></h1>
${content}
<div class="keep"><strong>${t.kept}</strong><br>${t.items}</div>
<footer>${next}</footer></main></body></html>`
}
