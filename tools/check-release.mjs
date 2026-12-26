// Check an explicit public file set. Never print matched values or scan private files.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname,'..')
export const files = Object.freeze([
  '.agents/skills/gptmulti/GUIDE.md',
  '.agents/skills/gptmulti/LICENSE',
  '.agents/skills/gptmulti/SKILL.md',
  '.agents/skills/gptmulti/scripts/cli.mjs',
  '.agents/skills/gptmulti/scripts/clean.mjs',
  '.agents/skills/gptmulti/scripts/clean-view.mjs',
  '.agents/skills/gptmulti/scripts/local.mjs',
  '.agents/skills/gptmulti/scripts/protocol.mjs',
  '.agents/skills/gptmulti/scripts/panel.mjs',
  '.agents/skills/gptmulti/scripts/picker.html',
  '.agents/skills/gptmulti/scripts/sidebar.mjs',
  '.agents/skills/gptmulti/scripts/tasks.mjs',
  '.gitignore',
  'AGENTS.md',
  'GUIDE.md',
  'LICENSE',
  'README.md',
  'docs/openai-desktop.md',
  'tests/gptmulti.test.mjs',
  'tools/check-release.mjs',
])

const patterns = {
  uuid: /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i,
  project: /g-p-[0-9a-f]{16,}/i,
  email: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i,
  absolutePath: /(?:\b[a-z]:[\\/]|\/(?:Users|home)\/[^/\s]+\/|\\\\[^\\/\s]+\\[^\\/\s]+\\)/i,
  credential: /(?:-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{16,}|Bearer\s+[\w.=+-]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|https?:\/\/[^\s/]+:[^\s/]+@)/i,
  assignment: /(?:api[_-]?key|access[_-]?token|cookie|password|client[_-]?secret|authorization)["']?\s*[:=]\s*["']?[^\s"'<>]{6,}/i,
  conversation: /(?:chatgpt\.com\/(?:c|g)\/|codex:\/\/threads\/|rollout-\d{4}-\d{2}-\d{2}|"(?:payload_json|last_agent_message)"\s*:)/i,
  binary: /\0/
}
export function findings(source) {
  return Object.keys(patterns).filter(key=>patterns[key].test(source))
}

// Orca shares the directory, including files that Git may ignore.
export function verifySkill(dir) {
  const prefix = '.agents/skills/gptmulti/'
  const expected = new Set(files.filter(p=>p.startsWith(prefix)).map(p=>p.slice(prefix.length)))
  function walk(folder,base='') {
    if (fs.lstatSync(folder).isSymbolicLink()) throw Error('Link')
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name = base+entry.name
      const file = path.join(folder,entry.name)
      if (entry.isDirectory() && name==='scripts') walk(file,'scripts/')
      else if (!entry.isFile() || !expected.delete(name) || fs.statSync(file).size > 1024*1024)
        throw Error('Unexpected package entry')
    }
  }
  walk(dir)
  if (expected.size) throw Error('Incomplete package')
}

function verify() {
  verifySkill(path.join(root,'.agents/skills/gptmulti'))
  const errors = []
  const git = args => execFileSync('git',['--no-optional-locks',...args],
    {cwd:root,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']})
  if (fs.existsSync(path.join(root,'.git'))) {
    const split = args => git(['ls-files','-z',...args]).split('\0').filter(Boolean)
    const visible = new Set(split(['--cached','--others','--exclude-standard']))
    if (visible.size !== files.length || files.some(name=>!visible.has(name)))
      errors.push('Unexpected Git file set. Review the index and ignore rules locally.')
    for (const line of split(['--stage'])) {
      const [entry,name] = line.split('\t')
      const [mode,oid,stage] = entry.split(' ')
      if (!files.includes(name) || !/^100(644|755)$/.test(mode) || stage !== '0') {
        errors.push('Unexpected index entry.')
        continue
      }
      const categories = findings(git(['cat-file','blob',oid]))
      if (categories.length) errors.push([name,'index',...categories].join(' '))
    }
  }
  for (const name of files) {
    let current = root
    for (const part of name.split('/')) {
      current = path.join(current,part)
      if (fs.lstatSync(current).isSymbolicLink()) throw Error('Link')
    }
    const stat = fs.statSync(current)
    if (!stat.isFile() || stat.size > 1024*1024) throw Error('Unexpected file')
    const content = new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(current))
    const categories = findings(content)
    if (categories.length) errors.push([name,...categories].join(' '))
  }
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  } else {
    console.log(files.join('\n'))
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  try { verify() } catch {
    console.error('Release check failed. Check files, links, encoding, and Git access.')
    process.exitCode = 1
  }
}
