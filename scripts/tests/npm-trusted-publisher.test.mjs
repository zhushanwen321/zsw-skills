/**
 * npm-trusted-publisher 纯函数单测（node --test；fixture 全部 tmpdir 自建自删）。
 * 被测对象 = skills/self/tools/npm-trusted-publisher/lib/core.mjs（无网络、无凭据）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectPublishWorkflows,
  deriveRepoFromPackageJson,
  discoverPublicPackages,
  expandWorkspacePattern,
  isPublishable,
  isValidWorkflowFileName,
  normalizeGitUrlToOwnerRepo,
  parsePnpmWorkspacePatterns,
  parseTrustListOutput,
  readPendingChangesets,
  trustConfigMatches,
} from '../../skills/self/tools/npm-trusted-publisher/lib/core.mjs'

function makeFixture() {
  return mkdtempSync(join(tmpdir(), 'npm-trust-test-'))
}

test('isPublishable: private/缺名/正常包', () => {
  assert.equal(isPublishable({ name: '@scope/pkg' }), true)
  assert.equal(isPublishable({ name: '@scope/pkg', private: true }), false)
  assert.equal(isPublishable({ private: false }), false)
  assert.equal(isPublishable(null), false)
})

test('expandWorkspacePattern: 单层/双层/字面量', () => {
  const root = makeFixture()
  try {
    mkdirSync(join(root, 'packages', 'a'), { recursive: true })
    mkdirSync(join(root, 'packages', 'b'), { recursive: true })
    mkdirSync(join(root, 'extensions', 'x', 'sub'), { recursive: true })
    mkdirSync(join(root, 'skip-dot', 'inside'), { recursive: true })
    mkdirSync(join(root, '.hidden'), { recursive: true })
    assert.deepEqual(
      expandWorkspacePattern(root, 'packages/*').map((p) => p.slice(root.length + 1)).sort(),
      ['packages/a', 'packages/b'],
    )
    assert.deepEqual(
      expandWorkspacePattern(root, 'extensions/*/*').map((p) => p.slice(root.length + 1)),
      ['extensions/x/sub'],
    )
    assert.deepEqual(expandWorkspacePattern(root, 'apps/*'), [])
    assert.deepEqual(
      expandWorkspacePattern(root, '**').map((p) => p.slice(root.length + 1)).sort(),
      ['extensions', 'extensions/x', 'extensions/x/sub', 'packages', 'packages/a', 'packages/b', 'skip-dot', 'skip-dot/inside'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parsePnpmWorkspacePatterns: 基本列表与注释', () => {
  const yaml = [
    'packages:',
    '  - packages/*',
    "  - 'extensions/*/*'",
    '  - apps/**  # trailing comment',
    'onlyBuiltDependencies:',
    '  - esbuild',
  ].join('\n')
  assert.deepEqual(parsePnpmWorkspacePatterns(yaml), ['packages/*', 'extensions/*/*', 'apps/**'])
})

test('discoverPublicPackages: pnpm workspace + private 过滤 + 排序', () => {
  const root = makeFixture()
  try {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - apps/*\n')
    mkdirSync(join(root, 'packages', 'zzz'), { recursive: true })
    writeFileSync(join(root, 'packages', 'zzz', 'package.json'), JSON.stringify({ name: '@t/zzz', version: '1.0.0' }))
    mkdirSync(join(root, 'packages', 'aaa'), { recursive: true })
    writeFileSync(join(root, 'packages', 'aaa', 'package.json'), JSON.stringify({ name: '@t/aaa', private: true }))
    mkdirSync(join(root, 'apps', 'mmm'), { recursive: true })
    writeFileSync(join(root, 'apps', 'mmm', 'package.json'), JSON.stringify({ name: '@t/mmm', version: '2.0.0' }))
    const pkgs = discoverPublicPackages(root)
    assert.deepEqual(pkgs.map((p) => p.name), ['@t/mmm', '@t/zzz'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readPendingChangesets: frontmatter 提取 + README 忽略 + 非法行跳过', () => {
  const root = makeFixture()
  try {
    mkdirSync(join(root, '.changeset'))
    writeFileSync(join(root, '.changeset', 'README.md'), '# not a changeset')
    writeFileSync(join(root, '.changeset', 'a.md'), '---\n"@scope/one": patch\n---\n\nbody\n')
    writeFileSync(join(root, '.changeset', 'b.md'), "---\n@scope/two: 'minor'\n@scope/three: major\nnot-a-bump: something\n---\n")
    const pending = readPendingChangesets(root)
    assert.equal(pending.size, 3)
    assert.equal(pending.get('@scope/one'), 'patch')
    assert.equal(pending.get('@scope/two'), 'minor')
    assert.equal(pending.get('@scope/three'), 'major')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('normalizeGitUrlToOwnerRepo: ssh/https/git+/shorthand/非法', () => {
  assert.equal(normalizeGitUrlToOwnerRepo('git@github.com:owner/repo.git'), 'owner/repo')
  assert.equal(normalizeGitUrlToOwnerRepo('https://github.com/owner/repo.git'), 'owner/repo')
  assert.equal(normalizeGitUrlToOwnerRepo('git+ssh://git@github.com/owner/repo.git'), 'owner/repo')
  assert.equal(normalizeGitUrlToOwnerRepo('owner/repo'), 'owner/repo')
  assert.equal(normalizeGitUrlToOwnerRepo('https://gitlab.com/group/sub/repo/'), 'sub/repo')
  assert.equal(normalizeGitUrlToOwnerRepo(''), null)
  assert.equal(normalizeGitUrlToOwnerRepo('https://github.com/single'), null)
})

test('deriveRepoFromPackageJson: 字符串/对象/简写/缺失', () => {
  assert.equal(deriveRepoFromPackageJson({ repository: 'https://github.com/o1/r1.git' }), 'o1/r1')
  assert.equal(deriveRepoFromPackageJson({ repository: { url: 'git@github.com:o2/r2.git' } }), 'o2/r2')
  assert.equal(deriveRepoFromPackageJson({ repository: 'github:o3/r3' }), 'o3/r3')
  assert.equal(deriveRepoFromPackageJson({}), null)
  assert.equal(deriveRepoFromPackageJson(null), null)
})

test('detectPublishWorkflows: 只命中含 publish 命令的 workflow', () => {
  const root = makeFixture()
  try {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(root, '.github', 'workflows', 'release.yml'), 'steps:\n  - run: pnpm changeset publish\n')
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'steps:\n  - run: npm test\n')
    writeFileSync(join(root, '.github', 'workflows', 'pub2.yaml'), 'steps:\n  - run: npm publish\n')
    writeFileSync(join(root, '.github', 'workflows', 'notes.txt'), 'npm publish')
    assert.deepEqual(detectPublishWorkflows(root), ['pub2.yaml', 'release.yml'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseTrustListOutput: 多对象拼接与单对象', () => {
  const two = '{"id":"a","type":"github","file":"r.yml","repository":"o/r"}{"id":"b","type":"gitlab","project":"g/p"}'
  const cfgs = parseTrustListOutput(two)
  assert.equal(cfgs.length, 2)
  assert.equal(cfgs[0].file, 'r.yml')
  assert.equal(cfgs[1].project, 'g/p')
  assert.deepEqual(parseTrustListOutput('{"id":"c"}'), [{ id: 'c' }])
  assert.deepEqual(parseTrustListOutput(''), [])
  assert.deepEqual(parseTrustListOutput('no json here'), [])
})

test('trustConfigMatches: 维度组合判定', () => {
  const cfg = { type: 'github', repository: 'o/r', file: 'rel.yml' }
  assert.equal(trustConfigMatches(cfg, { repository: 'o/r', file: 'rel.yml' }), true)
  assert.equal(trustConfigMatches(cfg, { repository: 'o/r', file: 'dev.yml' }), false)
  assert.equal(trustConfigMatches(cfg, { repository: 'other/r', file: 'rel.yml' }), false)
  assert.equal(trustConfigMatches(cfg, { file: 'rel.yml' }), true) // repo 维度不参与
  assert.equal(trustConfigMatches(cfg, { provider: 'github', file: 'rel.yml' }), true)
  assert.equal(trustConfigMatches(cfg, { provider: 'gitlab', file: 'rel.yml' }), false)
  assert.equal(trustConfigMatches(null, {}), false)
})

test('isValidWorkflowFileName: basename + 后缀', () => {
  assert.equal(isValidWorkflowFileName('release.yml'), true)
  assert.equal(isValidWorkflowFileName('release.yaml'), true)
  assert.equal(isValidWorkflowFileName('a/b.yml'), false)
  assert.equal(isValidWorkflowFileName('release.txt'), false)
  assert.equal(isValidWorkflowFileName('release'), false)
  assert.equal(isValidWorkflowFileName(undefined), false)
})
