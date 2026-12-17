# Native attributed scored Loop and quiet scored Fork

> Historical design. Run the commands below only from the [pinned archive](../engineering/legacy-archive.md).

One bounded runtime slice, not a default switch. An embedded owner must set
langGraphOrchestration and langGraphAttributedEvaluation for new attributed
Runs and forks. It refuses attributed admission if configured unisolated.
No public CLI or opt-in default changes; persisted ownership remains stable.
Current attributed scope: one root best-evaluated Loop; stock router(s),
one shell-exec generator entering its same-iteration shell-evaluator, no
carry, injected/seeded incumbent, nested Call inside the attributed Loop,
abort/retry or arbitrary report producers. Quiet scored forks are allowed only
from the historical root cut immediately before this Loop, with no started Loop
in the restored prefix, and must bind a pinned experiment matching source run,
checkpoint/event, source bundle, Loop node, evaluator manifest,
objective and direction. Old frozen/flat/call paths remain covered.

Ordinary Driver execution, existing evaluator plugin, compilation, policy,
outbox claim, CAS verification, receipts and ordinary report commit are
unchanged. The planner sees a proposed actual evaluator success signal only
after output validation. It projects exactly the graph exit artifacts without
writing or claiming a succeeded Attempt. It requires the true live evaluator
in the same frame, an actual already-succeeded generator in that same frame,
the evaluator's exact candidate binding, the exact proposed report output,
matching candidate/report bytes and attempt/envelope identity through the
existing validated result path. Native LangGraph chooses Loop control; the
normal Kernel commit then validates and writes the result, Loop and frozen
winner evidence. Existing Compare requires the genuinely committed evaluator
Attempt, pinned manifest/policy and exact CAS/provenance. No fabricated
succeeded evidence or move around ADF runtime supervision is used. Native
attributed fresh Runs and scored forks have distinct first-event fences.

Portable E2E proof: existing documented numeric managed-evaluator fixture
runs through the ordinary plugin dispatch/report path and actual ADF Compare.
Same quiet epoch, one successful evaluator Attempt per selected scored
iteration across distinct forks. With min improvement 2, 10→13 accepts,
10→11 rejects despite remaining comparable, and changed digest is
incomparable. Fork without a pinned spec and objective-drift fork do not
create Runs. Explicitly disabled attributed admission produces no Run.
Owner restarted flat admission OFF before submitting the forks; original
source journal remains untouched. Numeric fixture is not a real isolated
work-order or device benchmark.

## Proposed qualification on already authorized Linux System runner

Historical reference provided for the existing System job: GitHub Actions
run 48282087505, job 148227037114, revision 08069a3. It is a historical
reference, not proof that the runner is currently available, authorized or
capable for this patch. This note does not push a branch, trigger a build, or
modify the workflow. The existing System / ubuntu-22.04 workflow uses Node
24.22.3 and scripts/ci-linux-isolation-toolchain.sh to prepare the pinned
non-setuid bubblewrap/toolchain. An operator with access may use a disposable,
approved working copy and the attached patch. Optionally add the following
step after the existing System build in a separately approved job:

    pnpm install --frozen-lockfile
    pnpm -r build
    pnpm -r typecheck
    pnpm isolation --require all
    pnpm qualify:evaluator --isolated
    pnpm test:isolation

Keep the existing no-unisolated rule. The qualification command runs with
ADF_TEST_PROFILE=system, not the portable evaluator double. On this Cloud host
it exits 3 before launch because Linux candidate Landlock ABI and agent bwrap
qualification fail. Real OS/evaluator certification is pending on an approved
capable host and remains a cutover blocker. No repo push/deploy/default change.
