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
| tree-plant | Tree-shaped delivery skill (fresh line, no delivery lineage): rooting (goal breakdown → draft with options → premise fact-check in three classes fact/inference/fabrication) then growth (trunk via TDD verified on the real host → branches → leaves for exceptions/fallbacks/boundaries plus unit tests → one adversarial prune round → machine harvest); only three things are kept — fact-check, one targeted adversarial round, machine final adjudication — everything else returns to the model; ships six deterministic gates (tree-plant.mjs) and nine defect checklists distilled from historical captures; since 2.2.0 supports role split — design/verification/attack/re-review run as the "deep-review role" dispatched to the strongest reasoning tier in the environment (mapped via `subagentRoles` in `.tree-plant.json`), while the host session handles orchestration and mechanical execution (since 3.0.0 subagentRoles.deepReview is mandatory config; missing it turns root red); since 2.3.0 progressive two tiers — default starts on the light core track (upgrades to the full track when the D1 applicability table hits — question ① destructive ops yes, or ② and ③ both yes — or the trunk first run fails), with the core track ending in the lightweight `finish` adjudication; since 2.5.0 real-machine cases run concurrently — `caseConcurrency` in `.tree-plant.json` (`"auto"` adaptive by default: watches CPU/memory/disk and scales concurrency up and down; an integer pins it; `1` reverts to serial), a case that fails under concurrency is automatically re-verified in isolation (one solo rerun; passing it means passing), and the deep-review degradation registry is machine-checked point by point at harvest/finish; since 2.6.0 the delivery tree is self-contained — the full-track delivery proof carries a prune-findings summary (counts plus the registered-not-fixed list, committed with the delivery), harvest/finish machine-check that repo paths cited in the docs are tracked (citing ignored paths such as `.run/` fails the gate), format-evolution disposal is judged by content (migration implemented, or explicit no-migration plus its cost), universal failure sentences from the task statement are enumerated per call site in the design doc, and cheap platform-contract fields get implemented outright — registered trade-offs are reserved for high-cost items; since 2.7.0 the defect checklists and design table close three historical blind spots — a probe for safety evidence rewritten after it is established (re-verify the evidence against current state before the dependent action runs; attribution of the sv15 B-track cap), read-only-directory write entries injected separately at the make-directory and write-file call sites, and stream parsing flushing the residual buffer at stream end (the last record without a terminator is not dropped); unconditional protection sentences from the task statement go line by line into the switch-and-state-transition table (the state column enumerates who may rewrite the protected object, each row with a case asserting protection survives the rewrite or the action refuses); fixes gain an isomorphic-leak check (upgrade cases cover every step that breaks the invariant, and a fix at a shared call site reruns the same injection at every entry point); since 2.8.0, protection-scope sourcing and machine mutation — the options-comparison table gains a mandatory "protection-scope source" column (each candidate answers where the scope comes from and whether the experiment command can rewrite it; the default reading is the wide physical enumeration), self-reported mutation evidence for fixed prune findings is replaced by a machine-mutation record (the gate deletes the matched lines and reruns the repro until it turns red; self-reported text is no longer accepted), delivery docs carrying flow-internal ids must attach an "id mapping" section (missing mapping fails harvest), and cases are form-layered (a "form" column registers real-machine vs lightweight; trunk stays real-machine; the final adjudication reruns every case per its registered form); since 2.9.0 machine-mutation reruns are redesigned as a two-phase flow — first a baseline precheck runs each repro once with no code removed, concurrently per `caseConcurrency` (must be green, and measures the healthy duration), then protected lines are removed one finding at a time and the repro reruns globally serially (probes import across files, so two mutations on disk at once make other files' probes turn red — parallelism produced false verdicts), verdicts are binary (non-zero exit after mutation = killed, zero exit = survived and red), while a hang, an overrun of the soft cap (baseline × 2 + 20 seconds) or the budget running out is recorded as "unverified" — neither red nor green (listed in the terminal report's residual risks and in a dedicated delivery-proof section for human review), with a 540-second budget for the whole section that always finishes within about 9 minutes 10 seconds; the shared executor now terminates whole process groups (SIGTERM escalating to SIGKILL after 2 seconds, descendants all cleaned — this also fixes real-machine case timeout behavior: no orphaned processes remain and commands ignoring SIGTERM are killed within 5 seconds); the host gives the prune/harvest gates an explicit generous timeout budget (never wrap a gate in a minute-scale timeout and rerun it repeatedly); since 2.12.0 a batch of gate-tool defect fixes and de-literalized mutation — acceptance rows whose cell count mismatches the header turn red (closing the hole where an optional column went silently dead), the core track's finish trunk-form rule relaxes to "at least one trunk row real-machine" (the full track keeps every trunk row real-machine), trunk/branch allowlist items strip backticks and quote wrapping before matching (a backticked list no longer misses wholesale and forces root reruns), case timeouts are configurable (`.tree-plant.json` `caseTimeoutMs` plus an optional per-case timeout column — the 300-second hard cap that forced sessions to shrink tests or optimize probes), gate failures write every failed item to `.run/<phase>.problems.json` and print the complete list after the verdict line (the tail-missed-items blind-rerun incident cannot recur), doc path extraction is tightened (prose fragments like ".js" or "bash.js" no longer count as untracked-path citations — the sv20 incident with 18 false positives), and the acceptance-command blacklist drops substring matching (exact runner names only — the incident of renaming commands to dodge the word "mock"; mock/fake-host semantics are enforced by card-07 reconciliation and real-machine judging); since 3.0.0 the protocol is assembled to task shape — D1 produces an applicability table (three yes/no questions on destructive ops / concurrency and shared state / untrusted input, each with evidence) replacing the five-dimension self-assessment; the deep-review role is mandatory config (subagentRoles.deepReview missing turns root and the final gates red — "unconfigured = host plays every role" is abolished; dispatches carry no model tier and inherit the host's, with per-point overrides via points and an executor tier); scope checks switch to task roots plus do-not-touch paths (all branches share the root baseline, first-parent excluding upstream merge changes, per-branch file lists retired); prune findings are graded first (severity 1-4 + reproduction cost + fix waves + resource keys, severity-1 must be fixed, one regression round after all waves land); goal lists gain an acceptance-anchor column and a user-visible-results list (appearance cases must cite the baseline artifact; one manual-acceptance checkpoint after trunk passes — evidence only, no waiting); runs get names (--run/TP_RUN: config in .tree-plant/<name>.json, records in .run/tree-plant/<name>/, unknown config keys error out, occupied doc targets error out, read-only status/explain commands, an ABORTED marker makes all gates refuse, cleanliness scoped to task roots, a four-line environment inventory reusing the project's own verification entries, evidenceRoots aliases for cross-repo evidence, per-case resource-key serialization and side-effect reuse, independent caseTimeoutMs/testTimeoutMs, keyword checks in root replaced by fact checks, SIGKILL fallback for surviving process groups on exit, and SKILL.md split into a protocol core plus six reference stage cards); since 4.0.0 the full chain settles at six gates (root → trunk → branch×N → leaf → prune → harvest) with protection promises landing entirely in the design table's row dispositions, acceptance cases, and prune machine mutation; since 5.0.0 the full track settles at five gates (root → trunk → branch×N → prune → finish; status/explain are read-only commands) with `leaf`/`harvest` removed, and core and full both end at the same `finish` — after all changes are done, finish re-runs the test suite, type check, and every case, while trunk/branch serve only as early diagnostics; the track is decided by the presence of the four docs and run records (the `chain`/`upstream`/`designApproved` config keys are removed); doc changes only require rerunning root and delivery-content changes (delivery files/findings/coverage/checklists) only require rerunning prune, both ending at finish, and the first root's baseCommit never moves forward; the "side-effect" column is removed — cases triggering external actions must be isolated into re-runnable forms, and manual acceptance points cannot replace cases; `caseConcurrency` unset = fixed 1, only explicit `"auto"` adapts (exclusive, predecessor, resource keys, solo re-verification, and process-group cleanup are kept; the resource column only promises serialization of same-named resources within one concurrent run); the switch-and-state-transition table gains a "protection" column (protection=yes rows must cite a real acceptance case; a registration in such a row turns it red); the nine defect checklists' report format is consolidated to a single source; since 5.0.1 the process-group grace period is overridable via the TP_GRACE_MS environment variable (milliseconds, default 2000) — tests dial timing waits to the minimum viable value; since 6.0.2 a node goal attack reads the user's own messages via the session-reading tool, independently restates the user's goals, then audits current deliverables against them (every scope decision must trace to a user sentence; findings go through the adjudication exit; environments without a session-reading tool register a degradation in `run/goal-attack-degraded.json`), the prune registration exit tightens to severities 3-4, the goal list's verbatim-source column is checked per row for placeholders, and an unattended-execution authorization takes effect only after the user confirms the scope list (presented after root, before branching, with a one-sentence stop-and-wait confirmation); since 6.0.3 attack records must carry the five-section structure plus a machine-readable verdict line, core runs the D1 attack only (checked at root/trunk; the finish-node attack is full-only), a registered `session` makes the gate verify per-message coverage of the report, prune reconciles attacker-written findings (severity rewrites and dropped findings turn red), attack status (executed / degraded-not-run) lands in finish.json and the delivery proof, and three consecutive runs without independent detection demote the attack per the demotion clause; since 6.2.0 the design stage carries reduction tables (Occam's razor) — D1 produces a function-and-use-case reduction table (after the goal list, before the applicability table: every function and use case answers what happens if deleted and what could replace it; decisions are keep / delete / merge into F# / simplify into, so the minimal function set constrains the three applicability questions and the options comparison) and an entity reduction table (after the options comparison: scope is every added, modified, reused, or to-be-deleted object in the domain contexts the chosen option touches; form is domain concept or implementation carrier); full writes them in design.md and core in the acceptance.md scope section (same tables); gates check facts only — exact G/F/E id reconciliation, merge targets exist and are keep-or-simplify rows, every goal carried by at least one kept function, kept functions land in at least one branch, deleted functions never appear in the branch table or the user-visible-results list, a kept entity's reason never cites only deleted functions; the D1 goal-attack report gains a per-F/E reduction-review sub-table (support / oppose / to-verify, reviewed even when everything is kept; the gate checks presence and id coverage); verifiable claims behind reduction decisions enter the D2 premise cluster and overturned premises trigger D5; capabilities the task statement mentions may be merged or simplified but never deleted; the hosting-precondition scope list includes every non-kept row of both tables plus the review status of kept rows; anti-revival question 1 is waived by user ruling with no measured detection evidence at waiver time, to be registered once a reduction review finds a should-delete candidate ahead of D1's own assessment |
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
