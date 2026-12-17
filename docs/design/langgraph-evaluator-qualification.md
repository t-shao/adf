# Evaluator attribution and host qualification

> Historical design. Run the commands below only from the [pinned archive](../engineering/legacy-archive.md).

There is no new dynamic evaluated Loop or quiet scored Fork admission. No runtime
default, unsafe capability, evaluator policy exception, or fabricated production
Attempt is introduced by this checkpoint.

The actual Compare implementation shares the evaluator provenance predicate:
the report must resolve to an existing succeeded evaluator Attempt in the same
Run; the frame predicate is applied; that Attempt must bind the exact candidate,
publish the exact report pointer/metadata, and match the evaluator runner and
compiled-envelope digest. CAS bytes must equal canonical report metadata.
Existing manifest/policy and producer/verified-baseline checks remain required.
The prior legacy Compare frame-acceptance rule is retained. A strict same-
iteration predicate can be supplied for native scoring and is exercised on the
real committed fixture, including a sibling-frame rejection. This is not a
claim that the current native Loop already consumes dynamic evidence.

After pnpm -r build, explicitly run:

- pnpm qualify:evaluator --portable: use the repo's existing numeric fixture
  dispatch, real ADF artifact binding, real evaluator report construction and
  receipt, and actual Compare. Its managed evaluator process is test double
  only. Tests check positive, no-gain, drift and persisted report provenance.
- pnpm qualify:evaluator --isolated: checks qualified OS candidate and agent
  capabilities and explicitly disallows the unisolated profile. If either is
  missing, exits 3 before launching any evaluator. On a qualified host this
  is the existing protected evaluator reference path, not certification of a
  native scored fork.

Cloud outcome: portable reference checks pass; isolated profile is blocked
(Landlock ABI unavailable, bwrap host setup not qualified). No real isolated
benchmark or native scored comparison passed on that host.

Remaining production integration: project exact graph outputs at validated
AttemptReported before committing the proposed Loop action, bind the native
witness to a succeeded evaluator from the same actual iteration and its
verified envelope/policy, and test quiet pre-Loop fork through the old compare
contract. The current native scoring path uses immutable external inputs; the
current migrated historical fork only admits original flat history and flat
drafts. They cannot be combined to bypass Compare's lineage, frozen spec or
isolation checks. Use a qualified Linux host for real evaluator acceptance.
