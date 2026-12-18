/**
 * npm-trusted-publisher 纯函数库（无副作用，可单测导入）。
 *
 * 职责边界：本模块只做磁盘读取与文本解析；一切 npm 网络调用与凭据解析
 * 都在 bin 层经 spawn npm 完成——本工具自身零凭据读写，不接触任何 env token。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/** 判断 package.json 内容是否为可发布包（private !== true 且有合法 name） */
export function isPublishable(pkg) {
  if (!pkg || typeof pkg !== 'object') return false
  if (pkg.private === true) return false
  return typeof pkg.name === 'string' && pkg.name.length > 0
}

/**
 * 展开 workspace glob 到含 package.json 的候选目录。
 * 支持单层星号、双层星号、多级星号与字面量段；跳过点开头目录。
 */
export function expandWorkspacePattern(root, pattern) {
  const segs = pattern.split('/').filter((s) => s.length > 0)
  const results = []
  const walk = (dir, i) => {
    if (i === segs.length) {
      results.push(dir)
      return
    }
    const seg = segs[i]
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (seg === '*') walk(full, i + 1)
      else if (seg === '**') {
        walk(full, i + 1)
        walk(full, i)
      } else if (seg === entry.name) walk(full, i + 1)
    }
  }
  walk(root, 0)
  return results
}

/**
 * 解析 pnpm-workspace.yaml 的 packages 列表（朴素行解析，覆盖常见
 * `packages:` + `- <glob>` 形态；不支持锚点/别名等高级 YAML）。
 */
export function parsePnpmWorkspacePatterns(yamlText) {
  const patterns = []
  let inPackages = false
  for (const rawLine of yamlText.split('\n')) {
    const line = rawLine.replace(/\t/g, '  ')
    if (/^packages:\s*(#.*)?$/.test(line)) {
      inPackages = true
      continue
    }
    if (inPackages) {
      if (/^\S/.test(line)) inPackages = false
      else {
        const m = line.match(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/)
        if (m) patterns.push(m[1])
      }
    }
  }
  return patterns
}

/** 读取项目的 workspace 包发现模式：pnpm-workspace.yaml 优先，其次 npm workspaces，缺省 = 根自身 */
export function workspacePatternsOf(root) {
  const pnpmWs = join(root, 'pnpm-workspace.yaml')
  if (existsSync(pnpmWs)) {
    const patterns = parsePnpmWorkspacePatterns(readFileSync(pnpmWs, 'utf8'))
    if (patterns.length > 0) return { source: 'pnpm-workspace.yaml', patterns }
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const ws = pkg.workspaces
    const patterns = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : []
    if (patterns.length > 0) return { source: 'package.json workspaces', patterns }
  } catch {
    /* 无 package.json */
  }
  return { source: 'root-only', patterns: ['.'] }
}

/** 发现项目内全部可发布包（private !== true），按 name 排序 */
export function discoverPublicPackages(root) {
  const { patterns } = workspacePatternsOf(root)
  const seen = new Set()
  const out = []
  for (const pattern of patterns) {
    for (const dir of expandWorkspacePattern(root, pattern)) {
      const pkgPath = join(dir, 'package.json')
      if (!existsSync(pkgPath) || seen.has(dir)) continue
      seen.add(dir)
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (isPublishable(pkg)) out.push({ name: pkg.name, version: pkg.version ?? '0.0.0', dir })
      } catch {
        /* 坏 package.json 跳过 */
      }
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

/**
 * 读取 .changeset/*.md frontmatter 里的待发布包。
 * 返回 Map<包名, bump>；README.md 忽略。
 */
export function readPendingChangesets(root) {
  const pending = new Map()
  const dir = join(root, '.changeset')
  if (!existsSync(dir)) return pending
  let files
  try {
    files = readdirSync(dir)
  } catch {
    return pending
  }
  for (const file of files) {
    if (!file.endsWith('.md') || file.toLowerCase() === 'readme.md') continue
    let text
    try {
      text = readFileSync(join(dir, file), 'utf8')
    } catch {
      continue
    }
    const fm = text.match(/^---\s*\n([\s\S]*?)\n---/)
    if (!fm) continue
    for (const line of fm[1].split('\n')) {
      if (line.trimStart().startsWith('#')) continue
      const m = line.match(/^\s*["']?([A-Za-z0-9@/._-]+)["']?\s*:\s*["']?(major|minor|patch)["']?\s*$/)
      if (m) pending.set(m[1], m[2])
    }
  }
  return pending
}

/** 把 git URL 归一化为 owner/repo；识别不了的返回 null */
export function normalizeGitUrlToOwnerRepo(input) {
  if (typeof input !== 'string' || input.length === 0) return null
  let url = input.trim()
  if (url.startsWith('git+')) url = url.slice(4)
  let path = null
  // 形态一：protocol://host/path（可选 .git）
  const urlForm = url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/]+)\/(.+)$/i)
  // 形态二：scp 形态 user@host:path
  const scpForm = url.match(/^[^/@]+@[^:/]+:(.+)$/)
  if (urlForm) path = urlForm[2]
  else if (scpForm) path = scpForm[1]
  else if (!url.includes('://') && !url.includes('@')) path = url.replace(/^\//, '')
  else return null
  if (!path) return null
  path = path.replace(/\.git\/?$/, '')
  const segs = path.split('/').filter(Boolean)
  let owner
  let repo
  if (urlForm || scpForm) {
    // host 后路径至少两段，取末两段（兼容 GitLab 嵌套 group）
    if (segs.length < 2) return null
    ;[owner, repo] = segs.slice(-2)
  } else {
    // 裸路径只接受严格 owner/repo 两段
    if (segs.length !== 2) return null
    ;[owner, repo] = segs
  }
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null
  return `${owner}/${repo}`
}

/** 从 package.json 的 repository 字段推导 owner/repo（字符串 / {url} / github: 简写） */
export function deriveRepoFromPackageJson(pkg) {
  if (!pkg) return null
  const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  if (typeof raw !== 'string') return null
  const shorthand = raw.match(/^github[:/]([\w.-]+)\/([\w.-]+)$/)
  if (shorthand) return `${shorthand[1]}/${shorthand[2].replace(/\.git$/, '')}`
  return normalizeGitUrlToOwnerRepo(raw)
}

/**
 * 扫描 .github/workflows/ 下疑似发布 workflow 的文件名（内容含 publish 命令）。
 * 返回文件 basename 列表；无目录或读不了返回 []。
 */
export function detectPublishWorkflows(root) {
  const dir = join(root, '.github', 'workflows')
  if (!existsSync(dir)) return []
  const publishRe = /(^|[^\w-])(npm|pnpm|yarn|bun)\s+publish\b|\bchangesets?\s+publish\b/
  const hits = []
  let files
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  for (const file of files) {
    if (!file.endsWith('.yml') && !file.endsWith('.yaml')) continue
    try {
      if (publishRe.test(readFileSync(join(dir, file), 'utf8'))) hits.push(file)
    } catch {
      /* 读不了的跳过 */
    }
  }
  return hits.sort()
}

/**
 * 解析 `npm trust list <pkg> --json` 的输出。
 * 该输出可能是多个 JSON 对象直接拼接（每条 trusted 配置一个对象，无分隔符），
 * 用括号配对逐个提取。
 */
export function parseTrustListOutput(text) {
  const configs = []
  let i = 0
  while (i < text.length) {
    const start = text.indexOf('{', i)
    if (start === -1) break
    let depth = 0
    let inStr = false
    let esc = false
    let end = -1
    for (let j = start; j < text.length; j++) {
      const c = text[j]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}') {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end === -1) break
    try {
      const obj = JSON.parse(text.slice(start, end + 1))
      if (obj && typeof obj === 'object') configs.push(obj)
    } catch {
      /* 不可解析片段跳过 */
    }
    i = end + 1
  }
  return configs
}

/** 判断一条 trusted 配置是否匹配 repo/file/env（undefined 维度不参与判定） */
export function trustConfigMatches(cfg, { repository, file, environment, provider }) {
  if (!cfg || typeof cfg !== 'object') return false
  if (provider && cfg.type && cfg.type !== provider) return false
  if (repository !== undefined && cfg.repository !== repository) return false
  if (file !== undefined && cfg.file !== file) return false
  if (environment !== undefined && (cfg.environment ?? null) !== environment) return false
  return true
}

/** basename 校验：workflow 文件名不允许带路径，必须 .yml/.yaml 结尾 */
export function isValidWorkflowFileName(file) {
  return typeof file === 'string' && file === basename(file) && /\.(ya?ml)$/i.test(file)
}
