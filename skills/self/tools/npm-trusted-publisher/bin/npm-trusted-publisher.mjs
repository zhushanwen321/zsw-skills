#!/usr/bin/env node
/**
 * npm-trusted-publisher —— 检测项目公开包并配置 npm trusted publisher 的本机 CLI。
 *
 * 凭据边界：本工具自身零凭据读写——不读环境变量 token、不读 ~/.npmrc，
 * 一切鉴权由 npm CLI 自身的配置链完成（登录态 / 2FA / .npmrc 里的
 * `${NPM_TOKEN}` 环境变量插值都由 npm 解析）。
 *
 * 子命令见 --help。
 */
import { execFile as execFileCb, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import {
  deriveRepoFromPackageJson,
  detectPublishWorkflows,
  discoverPublicPackages,
  isValidWorkflowFileName,
  normalizeGitUrlToOwnerRepo,
  parseTrustListOutput,
  readPendingChangesets,
  trustConfigMatches,
} from '../lib/core.mjs'

const execFile = promisify(execFileCb)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const MIN_NPM_FOR_TRUST = '11.15.0' // npm trust 命令的最低版本（官方文档口径）

function usage() {
  console.log(`npm-trusted-publisher —— 检测项目公开包并配置 npm trusted publisher

用法:
  npm-trusted-publisher scan [dir] [--json] [--all-check] [--registry <url>]
  npm-trusted-publisher trust (<pkg>... | --pending | --all) [dir] [trust 选项]
  npm-trusted-publisher list (<pkg>... | --pending | --all) [dir] [--json]
  npm-trusted-publisher revoke <pkg> --id <id>

trust 选项:
  --provider <github|gitlab|circleci>   CI 提供方（默认 github）
  --repo <owner/repo>                   GitHub 仓库（缺省从 package.json repository 或 git remote origin 推导）
  --file <wf.yml>                       workflow 文件名（basename，可多次；github 缺省自动探测发布 workflow）
  --env <name>                          GitHub/GitLab environment（可选）
  --project <group/proj>                GitLab 项目（gitlab 必填）
  --org-id <uuid> --project-id <uuid>   CircleCI 必填项
  --pipeline-definition-id <uuid>
  --vcs-origin <provider/owner/repo>
  --context-id <uuid>                   CircleCI 可选，可多次
  --allow-stage-publish                 只允许 npm stage publish（默认给 --allow-publish）
  --dry-run                             只打印将执行的命令，不写入

通用:
  --registry <url>    仅 scan 使用（默认走 npm 自身配置）
  -h, --help          帮助

凭据边界: 本工具不读取、不存储任何 token；登录态由 npm 自身管理
（npm login；.npmrc 可用 \${NPM_TOKEN} 环境变量插值）。`)
}

function fail(msg, code = 1) {
  console.error(msg)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = {
    help: false,
    json: false,
    allCheck: false,
    pending: false,
    all: false,
    dryRun: false,
    allowStagePublish: false,
    provider: 'github',
    repo: null,
    files: [],
    env: null,
    project: null,
    orgId: null,
    projectUuid: null,
    pipelineDefId: null,
    vcsOrigin: null,
    contextIds: [],
    registry: null,
    id: null,
    command: null,
    dir: null,
    pkgs: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (opts.command === null && !a.startsWith('-')) {
      opts.command = a
      continue
    }
    switch (a) {
      case '-h': case '--help': opts.help = true; break
      case '--json': opts.json = true; break
      case '--all-check': opts.allCheck = true; break
      case '--pending': opts.pending = true; break
      case '--all': opts.all = true; break
      case '--dry-run': opts.dryRun = true; break
      case '--allow-stage-publish': opts.allowStagePublish = true; break
      case '--provider': opts.provider = argv[++i]; break
      case '--repo': case '--repository': opts.repo = argv[++i]; break
      case '--file': opts.files.push(argv[++i]); break
      case '--env': case '--environment': opts.env = argv[++i]; break
      case '--project': opts.project = argv[++i]; break
      case '--org-id': opts.orgId = argv[++i]; break
      case '--project-id': opts.projectUuid = argv[++i]; break
      case '--pipeline-definition-id': opts.pipelineDefId = argv[++i]; break
      case '--vcs-origin': opts.vcsOrigin = argv[++i]; break
      case '--context-id': opts.contextIds.push(argv[++i]); break
      case '--registry': opts.registry = argv[++i]; break
      case '--id': opts.id = argv[++i]; break
      default:
        if (a.startsWith('-')) fail(`未知选项: ${a}（--help 查看用法）`, 2)
        else if (opts.pkgs.length === 0 && !opts.dir && looksLikeDir(a)) opts.dir = a
        else opts.pkgs.push(a)
    }
  }
  if (opts.provider !== undefined && !['github', 'gitlab', 'circleci'].includes(opts.provider)) {
    fail(`--provider 只支持 github | gitlab | circleci，收到: ${opts.provider}`, 2)
  }
  return opts
}

function looksLikeDir(candidate) {
  return candidate === '.' || candidate === '..' || candidate.startsWith('/') || candidate.startsWith('./') || existsSync(candidate)
}

function npmVersionArray() {
  const r = spawnSync('npm', ['-v'], { encoding: 'utf8' })
  if (r.status !== 0) return null
  return r.stdout.trim().split('.').map((n) => Number.parseInt(n, 10))
}

function npmSupportsTrust() {
  const v = npmVersionArray()
  if (!v) return false
  const need = MIN_NPM_FOR_TRUST.split('.').map((n) => Number.parseInt(n, 10))
  for (let i = 0; i < 3; i++) {
    if ((v[i] ?? 0) !== need[i]) return (v[i] ?? 0) > need[i]
  }
  return true
}

async function npmViewVersion(name, registry) {
  const args = ['view', name, 'version', '--json']
  if (registry) args.push('--registry', registry)
  try {
    const { stdout } = await execFile('npm', args, { encoding: 'utf8', timeout: 30000 })
    const version = JSON.parse(stdout)
    return { state: 'published', latest: typeof version === 'string' ? version : null }
  } catch (err) {
    const text = `${err?.stderr ?? ''}${err?.stdout ?? ''}${err?.message ?? ''}`
    if (text.includes('E404')) return { state: 'unpublished' }
    return { state: 'unknown', detail: text.split('\n').filter(Boolean).slice(-1).join(' ').trim() }
  }
}

async function pool(items, limit, fn) {
  const results = new Array(items.length)
  let idx = 0
  async function worker() {
    while (idx < items.length) {
      const i = idx++
      results[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function whoami() {
  try {
    const { stdout } = await execFile('npm', ['whoami'], { encoding: 'utf8', timeout: 20000 })
    return { user: stdout.trim() || null }
  } catch (err) {
    const detail = `${err?.stderr ?? ''}`.split('\n').filter(Boolean).slice(-1)[0] ?? ''
    return { user: null, error: detail.trim() }
  }
}

async function listTrusted(pkg) {
  try {
    const { stdout } = await execFile('npm', ['trust', 'list', pkg, '--json'], {
      encoding: 'utf8',
      timeout: 30000,
    })
    return { ok: true, configs: parseTrustListOutput(stdout ?? '') }
  } catch (err) {
    const detail = `${err?.stderr ?? err?.message ?? ''}`.split('\n').filter(Boolean).slice(-2).join(' ')
    return { ok: false, error: detail.trim(), configs: [] }
  }
}

/** 构造一条 npm trust <provider> 创建命令（不做幂等判定） */
function trustCreateArgs(pkg, opts, file) {
  const args = ['trust', opts.provider, pkg]
  if (opts.provider === 'github') {
    args.push('--repo', opts.repo)
    if (file) args.push('--file', file)
    if (opts.env) args.push('--environment', opts.env)
  } else if (opts.provider === 'gitlab') {
    args.push('--project', opts.project)
    if (file) args.push('--file', file)
    if (opts.env) args.push('--environment', opts.env)
  } else {
    args.push(
      '--org-id', opts.orgId,
      '--project-id', opts.projectUuid,
      '--pipeline-definition-id', opts.pipelineDefId,
      '--vcs-origin', opts.vcsOrigin,
    )
    for (const ctx of opts.contextIds) args.push('--context-id', ctx)
  }
  args.push(opts.allowStagePublish ? '--allow-stage-publish' : '--allow-publish', '--yes')
  return args
}

function resolveRoot(opts) {
  return resolvePath(opts.dir ?? process.cwd())
}

function resolvePkgsBySelection(opts, root) {
  if (opts.pkgs.length > 0) return { pkgs: opts.pkgs.map((name) => ({ name })), pending: new Map() }
  if (!opts.pending && !opts.all) fail('需要显式包名，或用 --pending / --all 选择（--help 查看用法）', 2)
  const all = discoverPublicPackages(root)
  if (all.length === 0) fail(`未发现任何可发布包（private !== true）: ${root}`, 1)
  const pending = readPendingChangesets(root)
  const selected = opts.pending
    ? all.filter((p) => pending.has(p.name))
    : all
  if (selected.length === 0) {
    if (opts.pending) console.log('没有 pending changeset 的包（.changeset/ 为空或不存在）')
    process.exit(0)
  }
  return { pkgs: selected, pending }
}

function deriveRepoForProvider(opts, root) {
  if (opts.provider === 'circleci') {
    const missing = ['orgId', 'projectUuid', 'pipelineDefId', 'vcsOrigin'].filter((k) => !opts[k])
    if (missing.length > 0) fail(`circleci 需要以下选项: ${missing.map((k) => '--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())).join(' ')}（--help 查看用法）`, 2)
    return
  }
  if (opts.provider === 'gitlab' && !opts.project) {
    fail('gitlab 需要 --project <group/proj>（--help 查看用法）', 2)
  }
  if (opts.files.length === 0) {
    if (opts.provider !== 'github') fail(`${opts.provider} 必须显式提供 --file`, 2)
    const detected = detectPublishWorkflows(root)
    if (detected.length === 1) {
      opts.files = [detected[0]]
      console.log(`[auto] 检测到发布 workflow: ${detected[0]}`)
    } else if (detected.length === 0) {
      fail('.github/workflows/ 下未探测到含 publish 命令的 workflow；请用 --file 显式指定（只写文件名，不带路径）', 2)
    } else {
      fail(`探测到多个发布 workflow，请用 --file 指定其一（可多次）:\n  ${detected.join('\n  ')}`, 2)
    }
  }
  for (const file of opts.files) {
    if (!isValidWorkflowFileName(file)) fail(`--file 只能是 .yml/.yaml 文件名（不能带路径）: ${file}`, 2)
  }
  if (opts.provider === 'github' && !opts.repo) {
    let derived = null
    const pkgPath = join(root, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        derived = deriveRepoFromPackageJson(JSON.parse(readFileSync(pkgPath, 'utf8')))
      } catch { /* ignore */ }
    }
    if (!derived) {
      const r = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' })
      if (r.status === 0) derived = normalizeGitUrlToOwnerRepo(r.stdout.trim())
    }
    if (!derived) fail('无法确定 GitHub 仓库：请用 --repo <owner/repo> 显式指定，或在项目 package.json repository 字段 / git remote origin 中提供', 2)
    opts.repo = derived
    console.log(`[auto] 仓库推导: ${derived}`)
  }
}

async function cmdScan(opts) {
  const root = resolveRoot(opts)
  if (!existsSync(join(root, 'package.json'))) fail(`目录不像项目根（无 package.json）: ${root}`, 2)
  const pkgs = discoverPublicPackages(root)
  if (pkgs.length === 0) fail('未发现任何可发布包（private !== true）', 1)
  const pending = readPendingChangesets(root)

  const statuses = await pool(pkgs, 8, (p) => npmViewVersion(p.name, opts.registry))
  const rows = pkgs.map((p, i) => {
    const status = statuses[i]
    return {
      name: p.name,
      version: p.version,
      registry: status.state,
      latest: status.latest ?? null,
      unknownDetail: status.detail ?? null,
      pending: pending.get(p.name) ?? null,
    }
  })

  const auth = await whoami()
  const checkSet = opts.allCheck
    ? rows.filter((r) => r.registry === 'published')
    : rows.filter((r) => r.registry === 'published' && r.pending)
  const trustStatus = {}
  if (auth.user && checkSet.length > 0) {
    await pool(checkSet, 4, async (r) => {
      trustStatus[r.name] = await listTrusted(r.name)
    })
  }

  const unpublished = rows.filter((r) => r.registry === 'unpublished')
  const unknown = rows.filter((r) => r.registry === 'unknown')
  const pendingRows = rows.filter((r) => r.pending)

  if (opts.json) {
    console.log(JSON.stringify({
      dir: root,
      totalPublic: rows.length,
      pending: pendingRows,
      unpublished: unpublished.map(({ name, version }) => ({ name, version })),
      unknown,
      loggedInAs: auth.user,
      trustStatus,
    }, null, 2))
    return
  }

  console.log(`项目: ${root}`)
  console.log(`可发布包: ${rows.length} | pending changeset: ${pendingRows.length} | registry 未发布: ${unpublished.length} | 状态未知: ${unknown.length}`)
  console.log(`npm 登录: ${auth.user ?? `未登录${auth.error ? `（${auth.error}）` : ''}`}`)
  if (pendingRows.length > 0) {
    console.log('\npending changeset:')
    for (const r of pendingRows) {
      const t = trustStatus[r.name]
      const trustLine = !auth.user
        ? 'trusted: 未登录未查询'
        : t?.ok
          ? (t.configs.length > 0
            ? `trusted: ${t.configs.map((c) => `${c.type ?? '?'}:${c.file ?? '-'}@${c.repository ?? c.project ?? '-'}`).join(', ')}`
            : 'trusted: 未配置')
          : `trusted: 查询失败（${t?.error ?? '?'}）`
      const regLine = r.registry === 'published' ? `registry latest=${r.latest}` : `registry ${r.registry}`
      console.log(`  ${r.name}  (${r.pending}, 本地 v${r.version}, ${regLine}) — ${trustLine}`)
    }
  } else {
    console.log('\npending changeset: 无')
  }
  if (unpublished.length > 0) {
    console.log('\nregistry 未发布的包（trusted publisher 要求包已存在，先完成首次发布）:')
    for (const r of unpublished) console.log(`  ${r.name}  本地 v${r.version}`)
  }
  if (unknown.length > 0) {
    console.log('\nregistry 状态未知:')
    for (const r of unknown) console.log(`  ${r.name}  ${r.unknownDetail ?? ''}`)
  }
  const unpublishedPending = pendingRows.filter((r) => r.registry === 'unpublished')
  if (unpublishedPending.length > 0) {
    console.log('\n下一步: 先完成上列新包的首次发布（token 首发不受影响），然后重跑本命令确认，再执行 trust 配置')
  } else if (pendingRows.length > 0 && auth.user) {
    const unconfigured = pendingRows.some((r) => (trustStatus[r.name]?.configs ?? []).length === 0)
    if (unconfigured) console.log(`\n下一步: npm-trusted-publisher trust --pending ${root}`)
  }
}

async function cmdTrust(opts) {
  const root = resolveRoot(opts)
  if (!npmSupportsTrust()) {
    fail(`npm trust 命令需要 npm >= ${MIN_NPM_FOR_TRUST}；升级: npm i -g npm@latest（Node 版本不满足时可钉 11.x 末版）`, 1)
  }
  deriveRepoForProvider(opts, root)
  const { pkgs } = resolvePkgsBySelection(opts, root)

  const auth = await whoami()
  if (!auth.user && !opts.dryRun) {
    fail(`需要 npm 登录态（whoami 失败${auth.error ? `: ${auth.error}` : ''}）。请先在交互终端运行 npm login（账号需开启 2FA）`, 1)
  }

  if (opts.dryRun) {
    console.log('[dry-run] 以下命令不实际执行:')
    for (const p of pkgs) {
      const filesForPkg = opts.provider === 'circleci' ? [null] : opts.files
      for (const file of filesForPkg) {
        console.log(`  npm ${trustCreateArgs(p.name, opts, file).join(' ')}`)
      }
    }
    return
  }

  console.log(`登录身份: ${auth.user} | provider: ${opts.provider}${opts.repo ? ` | repo: ${opts.repo}` : ''}${opts.project ? ` | project: ${opts.project}` : ''}`)
  console.log('提示: 首条命令会要求 2FA；网页提示里勾「跳过 2FA 5 分钟」后，后续命令可免 OTP 批量跑完。\n')

  let created = 0
  let failed = 0
  for (const p of pkgs) {
    const listResult = await listTrusted(p.name)
    const existing = listResult.ok ? listResult.configs : []
    if (opts.provider === 'circleci') {
      if (existing.some((c) => c.type === 'circleci')) {
        console.log(`跳过 ${p.name}（已存在 circleci 配置）`)
        continue
      }
      console.log(`${p.name} → npm ${trustCreateArgs(p.name, opts, null).join(' ')}`)
      const r = spawnSync('npm', trustCreateArgs(p.name, opts, null), { stdio: 'inherit' })
      sleep(2000)
      if (r.status === 0) {
        created++
        console.log(`  ✓ ${p.name}`)
      } else {
        failed++
        console.error(`  ✗ ${p.name} — exit ${r.status}`)
      }
      continue
    }
    const entity = opts.provider === 'github' ? opts.repo : opts.project
    const missingFiles = opts.files.filter(
      (file) => !existing.some((c) => trustConfigMatches(c, { repository: entity, file, provider: opts.provider })),
    )
    if (missingFiles.length === 0) {
      console.log(`跳过 ${p.name}（${opts.files.join(', ')} 已配置）`)
      continue
    }
    for (const file of missingFiles) {
      console.log(`${p.name} → npm ${trustCreateArgs(p.name, opts, file).join(' ')}`)
      const r = spawnSync('npm', trustCreateArgs(p.name, opts, file), { stdio: 'inherit' })
      sleep(2000)
      if (r.status === 0) {
        created++
        console.log(`  ✓ ${p.name} (${file})`)
      } else {
        failed++
        console.error(`  ✗ ${p.name} (${file}) — exit ${r.status}`)
      }
    }
  }

  console.log(`\n新建 ${created} 条${failed > 0 ? `，失败 ${failed} 条（见上方输出）` : ''}。`)
  if (created > 0) {
    console.log('注意: 新配置必须在 2 天内完成一次成功发布（发布走对应 workflow 且发布线开启 OIDC），否则配置过期只能删除重建。')
  }
  if (failed > 0) process.exitCode = 1
}

async function cmdList(opts) {
  const root = resolveRoot(opts)
  const { pkgs } = resolvePkgsBySelection(opts, root)
  if (!npmSupportsTrust()) fail(`npm trust 命令需要 npm >= ${MIN_NPM_FOR_TRUST}`, 1)
  const auth = await whoami()
  if (!auth.user) fail('需要 npm 登录态（whoami 失败），请先 npm login', 1)
  const report = {}
  let configured = 0
  for (const p of pkgs) {
    const result = await listTrusted(p.name)
    report[p.name] = result.ok ? result.configs : { error: result.error }
    if (!opts.json) {
      if (!result.ok) console.log(`${p.name}: 查询失败（${result.error}）`)
      else if (result.configs.length === 0) console.log(`${p.name}: 无 trusted 配置`)
      else {
        configured++
        console.log(`${p.name}:`)
        for (const c of result.configs) {
          console.log(`  - type=${c.type} id=${c.id ?? '-'} repo=${c.repository ?? c.project ?? '-'} file=${c.file ?? '-'}${c.environment ? ` env=${c.environment}` : ''}`)
        }
      }
    }
  }
  if (opts.json) console.log(JSON.stringify(report, null, 2))
  else console.log(`\n${pkgs.length} 个包中 ${configured} 个已配置。`)
}

async function cmdRevoke(opts) {
  if (!opts.id) fail('revoke 需要 --id <trust-id>（先用 list 查询）', 2)
  if (opts.pkgs.length !== 1) fail('revoke 一次只处理一个包', 2)
  if (!npmSupportsTrust()) fail(`npm trust 命令需要 npm >= ${MIN_NPM_FOR_TRUST}`, 1)
  const r = spawnSync('npm', ['trust', 'revoke', opts.pkgs[0], '--id', opts.id], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error(`revoke 失败（exit ${r.status}）`)
    process.exitCode = 1
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.command) {
    usage()
    process.exitCode = opts.help ? 0 : 2
    return
  }
  switch (opts.command) {
    case 'scan': return cmdScan(opts)
    case 'trust': return cmdTrust(opts)
    case 'list': return cmdList(opts)
    case 'revoke': return cmdRevoke(opts)
    default: fail(`未知命令: ${opts.command}（--help 查看用法）`, 2)
  }
}

main().catch((err) => {
  console.error(err?.stack ?? String(err))
  process.exit(1)
})
