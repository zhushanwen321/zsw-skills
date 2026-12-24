# zsw-skills

Personal skills and agents repository.

[中文](README.md) | English

## Repository Layout

```
skills/
  self/            Original skills, grouped by domain
    dev-workflow/    Routine development workflow (includes dual-platform workflow scripts, see "Workflow Dual-Platform Build")
    code-optimize/   Code optimization
    thinking/        Complex problem solving
    prompting/       Prompts & wording
    tools/           Utilities
  external/        Collected third-party skills
agents/
  self/            Personal agents (registered via symlinks)
  external/        Reserved
scripts/           Dual-platform workflow build and validation scripts
.archived/         Retired skills and artifacts archive (three-skill lineage V1-V6, not tracked by git, local only)
```

## Skills

### dev-workflow/ — Routine Development Workflow

The three-skill lineage (tech-design / dev-flow / delivery, all generations V1-V6) is archived under `.archived/`; tree-plant is the current delivery skill and design-code-sync the calibration skill.

| Skill | Description |
|-------|-------------|
| tree-plant | Executable-spec delivery skill (7.0, a form transfer from the 6.x four-doc flow): rooting = write the two spec-directory files (`layers.mjs` layers/task-roots/do-not-touch paths/locked globs + `tests.mjs` test registry: inputs, expectations, test time limits, resources, exemption evidence, E2E rows registered first) + export the user-intent snapshot `run/intent.json` + root freezing the baseline (skeleton hashes + comment baseline + intent fingerprint); the d1 goal attack dispatches an independent attacker that reads the user's own messages and audits the deliverables against them, the report carries a companion `goal-attack-<node>.json` structured citation list, and the gate does set-cover reconciliation plus verbatim quote comparison; growth = pure layer-order execution (same-layer concurrency, resource-key mutex, layer-end integration); no new comments or docs during execution (a lexical gate intercepts them, tool directives whitelisted); pruning = one adversarial round of the nine defect checklists against the skeleton and test registry (attack orchestration lives in the host); attackers land structured lists at `run/prune-attacks/<group>.json`, the host consolidates them into `run/prune-findings.json`, and the gate reconciles the two mechanically (same id must carry the same severity; a finding reported by an attacker must not vanish from findings) + slow-test exemption fingerprint check; finish = dual-gauge final adjudication (per-case three checks: wall-clock OR limit, cpu unknown falls back to wall-only and never defaults to pass, hard timeout as absolute cap; suite fourth check: wall total <= suiteWallLimitMs) + slow-test attack queue (over the 500ms review line auto-enqueued; exemptions need the companion list `run/reviews/slow-attack.json` produced by the slow-test attacker alongside the narrative md (entries caseId / verdict / fingerprint / reason): the gate reconciles against the list, checks the entry fingerprint matches the current registry, and verifies the md verdict line carries the same value; `run/exemptions.json` is written back by the gate on root pass, and a fingerprint mismatch voids the exemption) + total-time estimate comparison; the completion proof is authoritative in `run/finish.json` (single terminal field + inputs[] per-record sha256), the human-readable view renders on demand via `status --render` and never lands on disk; the core/full tier is declared explicitly via `flowTier` in the run config (six scale thresholds validate it, upgrade-only); gates live in `cli/gate.mjs` with seven commands (root/trunk/branch/prune/finish/status/explain), and all artifacts live in the global run directory keeping the task repo zero-pollution; a single-active-run registry per worktree (checked as a root precondition, cleared by finish); the caseRunner whole-suite delegation runner is wired up. The 6.x evaluation infrastructure (`scripts/probes/tree-plant/`, `scripts/tests/frozen-6x/`) is pending rewrite for 7.0 after the form transfer |
| trellis | Delivery skill redesign (design package finalized, implementation in progress): seven aggregates + seven state machines (off-table transitions fail fast, single transition entry), derived fields never stored, cross-aggregate references only, append-only records with current values derived by query; `docs/0–4` are the single source (audit index / domain model / decision record / implementation design / procedure) |
| symbol-watchlist | Symbol watchlist generation and self-check tool (extract-backticks.mjs): extracts backticked symbols from design docs into a watchlist with self-check |
| design-code-sync | Keep code implementation and design documents in sync |
| architecture-clean-domain-design | Domain modeling and architecture analysis with DDD and hexagonal architecture as analysis lenses: ubiquitous language, bounded contexts, aggregate invariants, ring-nature mapping; records and maps only — never outputs structural transformation designs |
| workflow-authoring | Authoring and observability onboarding guide for dual-platform workflow scripts: single-source build layout, GUI lane constraints, five-step observability onboarding, check gates, and data layout |
| skill-optimize-loop | End-to-end orchestration for optimizing a skill with benchmark runs: v4 run registry with pre-write checks (the skill-optimize command: optimization goals and iterations, coordinator session, starting a run, confirming completion, message delivery, score prep, event handling) + eval prompt generation + pinned skill snapshots + level-by-path cost baselines (real termination at 120% of baseline; when the host lacks stop capabilities the run holds at stopping for item-by-item host confirmation instead of reporting stopped) + rules for analyzing score deductions (from-scratch architecture review when a defect recurs) + PreToolUse guard and pre-commit iteration verification + criteria for judging whether the task or the scoring standard itself is flawed |

Internal module `dev-workflow/conformance-plane/` — conformance control plane for design obligations (domain core of the design-code-sync-v2 engine; module map and commands in `skills/self/dev-workflow/conformance-plane/README.md`):

| Subdirectory | Description |
|--------|------|
| kernel/ | State store (append-only event JSONL + snapshot + single-writer lock), deterministic fold, evidence hash invalidation, fact schema (sole authority for the full event vocabulary) |
| extractors/ + checkers/ | Conformance-binding obligation extraction (coverage denominator counts bound obligations only), checker registry (exit contract 0/10/20), semantic cache, backlog adoption loop |
| workspace/ + changeset/ + integration/ | Real-path repo inventory, isolated worktree sandbox (zero writes to formal repos), multi-repo patch manifest, integrator as the sole write gate (apply precheck + host hooks + two-phase commit), document-proposal ruling loop |
| reports/ | Four-layer outcome derivation (scriptStatus / engineOutcome / integrationOutcome / deliveryOutcome, all computed by folding the event stream) and five-view rendering (current/final/matrix/trajectory/ledger, written to the design package `<name>/v2/`) |
| migration/ | Legacy final import (alias + manual mapping rulings + four structural validations + idempotent replay) and per-package cutover (cutover marker, legacy-final rename archive + tombstone pointer, Unarchived revival channel) |

### code-optimize/ — Code Optimization

| Skill | Description |
|-------|-------------|
| code-simplify | Simplify code: remove duplication, dead code, and cleanup of recent changes |
| code-harden | Production readiness hardening: exception tiers, retry policy, failure semantics, error-handling policy adjudication |
| code-domain-review | Diff behavior-correctness review: adversarial verification of intent, boundary conditions, error paths, side effects, and aggregate-invariant checks; embeds a review-fix-loop compatible reviewer |
| code-arch-review | Single-pass architecture walkthrough (methodology body of improve-codebase-architecture): module depth, seams, testability, and dependency-health dual views; produces candidate cards, review only |
| code-overdesign-audit | Audit over-engineering and speculative abstractions; produce actionable simplification candidates |
| architecture-decay-audit | Audit architecture decay (compensation-mechanism buildup, convoluted designs); produce an actionable decay list and repair directions |
| architecture-improve-loop | Architecture improvement loop: review, fix, re-review; land improvement candidates directly instead of only reporting |
| test-quality | Test design and layering; maximize bug-catching value per unit of effort |

### thinking/ — Complex Problem Solving

| Skill | Description |
|-------|-------------|
| rethink | Thinking framework for escaping local patch loops and re-examining the problem |
| head-on-fix | Fix problems at the root: identify the cause before acting, land the fix where the cause lives, make it non-recurring, verify before claiming done, back claims with evidence; the body does judgement and routing, execution details (detour go/no-go table, three self-checks) live in `references/execution.md` |

### prompting/ — Prompts & Wording

| Skill | Description |
|-------|-------------|
| meta-prompt-guidance | Methodology for designing, writing, and reviewing AI agent prompts |
| meta-words-guidance | Wording review: remove jargon and hard-to-parse terms; ships with adjudicated word lists and a scan script |

### tools/ — Utilities

| Skill | Description |
|-------|-------------|
| anysearch | Unified search: general web, news, URL extraction/crawl, vertical structured search (stocks/CVE/papers/patents), and batch parallel queries |
| browser-automation | Web/Electron debugging: screenshots, element inspection, UI interaction, network monitoring |
| npm-trusted-publisher | Detect publishable packages in a project and configure npm trusted publishers (GitHub Actions/GitLab/CircleCI OIDC): scans pending changesets, separates new vs published packages, idempotent npm trust; the tool itself never touches credentials — auth is handled entirely by the npm CLI config chain and environment variables |
| quota-wait | Suspend or stand by when model quota runs out; bundled CLI polls plan quota and returns on reset or deadline |
| user-memory | Record and recall user preferences and habits |
| worktree-manipulate | Single entry for bare repo + worktree workspace management |
| zsession-wait | Watch another zcode session until fully stopped (idle + all subagents / workflows / background bash finished); reports "stopped", not "succeeded" |

### external/ — Collected

| Skill | Upstream | Description |
|-------|----------|-------------|
| drawio-skill | [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill) | drawio diagrams: flowcharts, architecture, ER diagrams |
| emil-animate-designer | [emilkowalski/skills](https://github.com/emilkowalski/skills) | Routing entry for motion design methodology; 9 sub-skills vendored in `sub-skills/` |
| handoff | collected | Compress the current session into a handoff document |
| impeccable | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | Frontend interface design, polish, and review |
| improve-codebase-architecture | collected | Architecture improvement and refactoring opportunities |
| teach | collected | Interactive teaching |
| visual-explainer | collected | Self-contained HTML visual artifacts: diagrams, diff reviews, project recaps |

## Workflow Dual-Platform Build

Workflow scripts for the dev-workflow family of skills are maintained for two platforms (zcode and pi) from a single source:

- Source: `skills/self/dev-workflow/workflows/src/`, one `*.shared.ts` shared body plus per-platform shell templates per script pair
- Artifacts: zcode side `workflows/*.dwf.ts`, pi side `workflows/pi/*.js`

Validation scripts under `scripts/` run in pre-commit (with `core.hooksPath` pointing at `.githooks/`) when staged changes touch workflow sources or artifacts:

| Script | Description |
|--------|-------------|
| build-workflows.mjs | Build dual-platform artifacts from `workflows/src/` |
| check-workflow-parity.mjs | Reconciliation check between zcode/pi artifacts |
| check-workflow-types.mjs | Run tsc strict over zcode artifacts against the platform facade declaration (`wf-facade.d.ts`) |

## Agents

Skill-embedded agents are registered in `agents/self/` via symlinks. The single source of truth lives inside the owning skill's directory; do not duplicate copies here. `agents/external/` is reserved.
