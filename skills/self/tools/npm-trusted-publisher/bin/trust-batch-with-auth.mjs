#!/usr/bin/env node
/**
 * trust-batch-with-auth.mjs —— 带自动网页 OTP 认证的 npm trusted publisher 批量创建。
 *
 * 用途：npm trust 写操作要求 2FA OTP。本脚本自动走完「取 authUrl → 打印给用户打开
 * （网页勾『跳过 2FA 5 分钟』）→ 轮询 doneUrl 拿授权 → 窗口内批量创建」全流程，
 * 窗口内所有 trust 命令免 OTP。
 *
 * 用法：
 *   node trust-batch-with-auth.mjs --pkgs <file> [--repo owner/repo] [--file wf.yml]
 *     [--provider github] [--sleep-ms 2000] [--auth-url-file /tmp/url.txt]
 *
 * --pkgs 文件每行一个包名（# 开头与空行忽略）。
 * 退出码：0 全部成功/已存在；1 有失败或未获得授权。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const opt = { provider: 'github', repo: '', file: '', sleepMs: 2000, authUrlFile: '' }
let pkgsFile = ''
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--pkgs') pkgsFile = argv[++i]
  else if (a === '--repo') opt.repo = argv[++i]
  else if (a === '--file') opt.file = argv[++i]
  else if (a === '--provider') opt.provider = argv[++i]
  else if (a === '--sleep-ms') opt.sleepMs = Number(argv[++i])
  else if (a === '--auth-url-file') opt.authUrlFile = argv[++i]
  else if (a === '-h' || a === '--help') {
    console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0])
    process.exit(0)
  }
}
if (!pkgsFile) { console.error('缺少 --pkgs <file>'); process.exit(1) }
const pkgs = readFileSync(pkgsFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
if (pkgs.length === 0) { console.error('包清单为空'); process.exit(1) }

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const log = (s) => { console.log(s); if (opt.authUrlFile && s.includes('AUTH_URL:')) writeFileSync(opt.authUrlFile, s.replace('AUTH_URL:', '').trim() + '\n') }

function npm(args) {
  const r = spawnSync('npm', args, { encoding: 'utf8', timeout: 60000 })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function parseEotp(r) {
  const txt = r.stdout || r.stderr || ''
  let j = null
  try { j = JSON.parse(r.stdout) } catch {}
  const authUrl = j?.error?.authUrl || (txt.match(/https:\/\/www\.npmjs\.com\/auth\/cli\/[0-9a-f-]+/) || [])[0]
  const doneUrl = j?.error?.doneUrl || (txt.match(/https:\/\/registry\.npmjs\.org\/-\/v1\/done\?authId=[0-9a-f-]+/) || [])[0]
  return authUrl && doneUrl ? { authUrl, doneUrl } : null
}

const listCmd = (p) => npm(['trust', 'list', p, '--json'])
const hasConfig = (stdout) => /"id"/.test(stdout) && /"file"/.test(stdout)
const hasMatchingConfig = (stdout, p) => {
  if (!hasConfig(stdout)) return false
  let j = null
  try { j = JSON.parse(stdout) } catch { return true }
  const arr = Array.isArray(j) ? j : [j]
  return arr.some((c) => c && c.type === opt.provider && c.file === opt.file && (!opt.repo || c.repository === opt.repo))
}

async function pollDone(doneUrl, timeoutMs = 15 * 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(doneUrl, { headers: { Accept: 'application/json' } })
      if (res.status === 200) {
        const j = await res.json()
        if (j?.token) return j.token
      }
    } catch {}
    sleep(2000)
  }
  return null
}

// 1) 探测 2FA 免验证窗口：用第一个包做 trust list
let otpToken = null
let bypass = false
const probe = listCmd(pkgs[0])
if (!/EOTP/.test(probe.stdout + probe.stderr)) {
  bypass = true
  log('[INFO] 2FA 免验证窗口已生效（trust list 免 OTP）')
} else {
  const eotp = parseEotp(probe)
  if (!eotp) { console.error('[FAIL] EOTP 但未解析出认证链接'); process.exit(1) }
  log(`AUTH_URL: ${eotp.authUrl}`)
  console.log('[INFO] 等待浏览器认证（务必勾选「跳过 2FA 5 分钟 / skip 2FA for 5 minutes」）...')
  otpToken = await pollDone(eotp.doneUrl)
  if (!otpToken) { console.error('[FAIL] 认证超时'); process.exit(1) }
  log('[INFO] 已獲得授权 token，立即开始批量执行')
}

// 2) 批量：逐个包先 list（窗口内免 OTP）再按需创建；EOTP 失败的包自动多轮重试
let created = 0, skipped = 0, failed = 0
function processPkg(p) {
  const list = listCmd(p)
  if (!/EOTP/.test(list.stdout + list.stderr) && hasMatchingConfig(list.stdout, p)) {
    log(`SKIP ${p} (已配置)`)
    return 'skip'
  }
  let args = ['trust', opt.provider, p]
  if (opt.provider === 'github') { args.push('--repo', opt.repo); if (opt.file) args.push('--file', opt.file) }
  args.push('--allow-publish', '--yes')
  let r = npm(args)
  if (/EOTP/.test(r.stdout + r.stderr) && otpToken) {
    r = npm([...args, `--otp=${otpToken}`])
    otpToken = null
  }
  const out = r.stdout + r.stderr
  if (r.code === 0 && /Trust configuration created successfully/.test(out)) { log(`OK ${p}`); return 'ok' }
  if (/already exists|already configured|already has/i.test(out)) { log(`SKIP ${p} (已存在)`); return 'skip' }
  log(`FAIL ${p}: ${(out.split('\n').find((l) => /npm error/i.test(l)) || out.slice(-160)).trim()}`)
  return 'fail'
}
let remaining = pkgs
for (let pass = 1; pass <= 3 && remaining.length; pass++) {
  const next = []
  for (const p of remaining) {
    const r = processPkg(p)
    if (r === 'ok') created++
    else if (r === 'skip') skipped++
    else next.push(p)
    sleep(opt.sleepMs)
  }
  remaining = next
  if (remaining.length && pass < 3) log(`[INFO] 第 ${pass} 轮后仍剩 ${remaining.length} 个 EOTP 失败，自动重试...`)
}
failed = remaining.length
console.log(`=== done created=${created} skipped=${skipped} failed=${failed}`)
process.exit(failed > 0 ? 1 : 0)
