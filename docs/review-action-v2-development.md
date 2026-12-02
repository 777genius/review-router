# Review Action v2 development and release

The committed runtime default is `REVIEWROUTER_ACTION_V2_MODE=disabled`.
Selecting `t0` is fail-closed unless the generated handoff under
`src/control-plane/generated/review-action-v2/` is present, digest-valid, and
bound to the exact committed SaaS protocol source.

T0 runs through two immutable reusable workflows:

1. `reviewrouter-reusable.yml` is the public customer entrypoint. It validates
   its own repository and full commit SHA before checking out ReviewRouter.
2. `reviewrouter-execution-reusable.yml` is the only producer identity accepted
   by the SaaS v2 OIDC verifier. Wrappers and floating refs are rejected.

The Action owns orchestration, prepared provider invocations, lease renewal,
lease-loss process termination, evidence normalization, projection, and v2 API
calls. The SaaS owns authorization, mutation epochs, evidence acceptance,
publication policy, and durable state. Provider processes never receive GitHub
mutation credentials.

## Qualification toolchain scope

The repository's `AGENTS.md` explicitly retains its pinned toolchain adoption.
Existing Jest/ts-jest and ESLint parser gates continue to use the lockfile's
TypeScript 5.9.3 dependency; they do not establish TypeScript 7 compiler/API
conformance. Changed maintained source also receives a strict TypeScript 7.0.2
check of the same project and source inventory with `--noEmit --module preserve
--moduleResolution bundler`, matching the actual esbuild source boundary.
TypeScript 7 rejects the retained Node10 resolution setting; that default check
is recorded as rejected, not successful. This bounded runtime fix does not
migrate those embedded tools or change the required assertions, coverage, or
committed-artifact checks.

CI acquires the exact separate compiler through npm's temporary package cache;
the repository dependency tree and lockfile remain unchanged. Install scripts
are disabled only for this qualification step. The version assertion and project
check use the same resolved executable; installation, version or compiler failure
fails the job. The retained embedded compiler is not credited as TypeScript 7:

```sh
npm_config_ignore_scripts=true npm exec --yes --package=typescript@7.0.2 --call '
  set -eu
  reviewrouter_tsc=$(command -v tsc)
  reviewrouter_tsc_version=$("$reviewrouter_tsc" --version)
  test "$reviewrouter_tsc_version" = "Version 7.0.2"
  exec "$reviewrouter_tsc" --project tsconfig.json --noEmit --module preserve --moduleResolution bundler
'
```

## Memory inputs

Fresh T0 reviews capture one bounded, authorized memory snapshot and bind its
exact rendered bytes into the invocation manifest. Ordinary native reviews and
OCR discovery receive this snapshot; an expired or revoked snapshot is discarded
before a fresh inference grant. Qualified server context policies authorize the
same frozen internal snapshot for investigation. PR-description capture uses the
same bounded client/helper once for its separate PR-reader audience. The policy binds
the repository, audience, and allowed tasks into each snapshot identity; historical
bundles without that policy remain ordinary-review inputs. The server filters the
audience before capture and validates current receipt eligibility at each task's
authoritative grant. Recovery retains the admitted identity instead of fetching
new memory for an old execution.

Fresh OCR rules use native `path`/`rule` JSON entries, including an additive
catch-all for no-Skills profiles without memory. Captured Skills keep their
exact path rules and built-ins. Memory appends its frozen text to native rules;
historical caller-supplied `content` rules are still translated when memory is
attached. Selected file inventory is unchanged. Fresh rule bytes participate
in invocation identity; already admitted manifests are not rewritten or replayed.
The required real-CLI fixtures verify the managed policy and built-ins in actual
main/plan requests without memory, including an empty captured Skills profile,
and memory delivery with and without Skills. Deterministic model responses
prove input delivery, not that a real model follows every supplied instruction.

Admission uses a two-second client transport deadline around the separately
bounded server decision. Failed checks discard the frozen snapshot without retry
or refetch. Warnings contain only a closed failure cause, elapsed milliseconds
and a validated snapshot hash prefix. They exclude transport errors, responses
and credentials. Parent cancellation and the original snapshot expiry remain
authoritative.

### Native template integrity

`1.13.1-rr.5` / `ocr-managed-v4` adds one-pass original-template substitution.
Rules, frozen memory, diffs, background and model output remain opaque replacement
values, including literal `{{diffs}}` and `{{requirement_background}}`. Optional
main-task blocks are removed before data is inserted. Existing rr.4 bytes and its
qualification manifest are unchanged. The new source/build identity is recorded
in `tools/ocr/qualifications/memory-template-v1.manifest`; this local build is not
a claim that a release artifact has been published, registered, or activated.

The unified-route candidate `1.13.1-rr.6` / `ocr-managed-v5` combines that
one-pass substitution with managed native Anthropic transport. Its exact
12-patch build uses Go `1.26.10` and is recorded in
`tools/ocr/qualifications/unified-model-routes-v3.manifest`. Earlier artifact
profiles and qualification receipts retain their original bytes. The candidate
profile supports the existing `account_gateway` and `provider_api` transport
values; local subscription routes remain internal descriptors. Local executable
qualification does not publish, register or activate this candidate.

The existing **Native runtime candidate** workflow can publish its qualified
bytes after its changes are merged to main:

```bash
gh workflow run native-runtime-candidate.yml \
  --repo 777genius/review-router --ref main \
  -f expected_source_sha=FULL_CURRENT_MAIN_SHA
```

The dispatch rejects a different source SHA or a main ref that has advanced.
Its existing read-only qualification builds the exact v3 manifest and runs real
OCR and official auth-helper executables against synthetic local wires. The
separate publisher downloads only that run's SHA-named artifact and verifies
the committed manifest/catalog, binary digest, Linux amd64 format and version.
The selected Claude snapshot IDs are exercised by this native fixture; these
tests do not establish live subscription entitlement or provider acceptance.

Publication refuses an existing `ocr-v1.13.1-rr.6` tag or release. It creates that
lightweight tag once at the qualified commit, then creates a draft with
`--verify-tag`. The fixed binary `opencodereview-linux-amd64`, its matching
checksum sidecar and original `MANIFEST` must all match authenticated remote
downloads before the draft can become a prerelease with `latest=false`.
Published tag, release state and remote bytes are read back before success is
reported. Only the publication job receives repository-write permission; the
native version subprocess receives no GitHub token.

Any partial or uncertain write stops with `inspection_required`. Inspect the
remote tag, draft/release and assets before deciding the next operator action;
an unchanged rerun refuses existing identities and never replaces them. This
workflow does not move Action/workflow channels, register or activate a producer,
or deploy the SaaS. Ordinary Action release separately restores committed
`dist` after dependency installation so its artifact smoke executes HEAD bytes,
then retains the rebuild and clean-artifact gate before tag publication.

### Managed conversation interaction

The reusable interaction workflow has an explicit `interaction_backend:
account-gateway` job requiring a full runtime commit SHA, OIDC session and App
publication identity. It runs for created/edited/deleted inline comment events,
including when discussion replies are off or capped: the server owns independent
learning and publication policies. It installs no Codex CLI, restores no provider
secret, and accepts no local discussion model override. The workflow token is a
read/bootstrap and authorized workflow-command credential; reply publication
requires the App token and fails closed when that identity is unavailable.

The Action submits source references to the finite `/api/action/v2/conversations`
process/status/publication contract. The server loads and checks the full thread,
selects the authorized account and freezes bounded exact reply bytes. The Action
publishes that envelope with its stable marker and reports the publication
receipt. Immediately before the first create, the server rechecks the frozen
source/authority and atomically claims publication through the same finite
endpoint. A lost or rejected claim never authorizes a create. Redelivery looks up every comment page; an ambiguous create is marked
unknown and reconciled rather than blindly recreated. Settled output is not
regenerated. A failed inventory before the claim leaves the reply ready for
redelivery within its original deadline; only the server claim consumes the
one-create permission. Matching source events are serialized in the reusable job.

Source implementation and deterministic fixtures do not enable this profile.
The control plane must attest the exact immutable caller/runtime, configure the
qualified source-processing and inference profiles, and pass the disposable
App-first Gateway interaction and native model/privacy gates before selection.

## Inline reviewer agreement in managed v2 reviews

`inlineMinAgreement` is a threshold for **inline publication**, measured using
distinct provider vote identities: repeated work slots from one identity do
not add votes. Independently configured reviewer identities are distinct even
when they happen to use the same model family.
Below-threshold findings remain visible in the review summary, with an explicit
count and a note that they were not independently corroborated. They do **not**
become inline review comments. Existing severity-based merge checks may still
fail on these findings; this avoids silently treating a serious unconfirmed bug
as an all-clear. Deterministic-only static-analysis findings are exempt from the
model-vote threshold; `static` and `ast` are not extra AI reviewer votes when
mixed with model findings. The default threshold of one preserves prior behavior.

Do not confuse this setting with the separate, stricter quorum for resolving
historical GitHub discussion threads (see [lifecycle policy](./review-thread-lifecycle.md)).
This is the managed v2 projection contract, not a claim that every older direct
Action path has the same summary policy.

## Projection envelope compatibility

Projection envelope v1 includes `authoritativeObservationIds` so the SaaS can
distinguish the complete accepted observation set from the observations that
happen to emit findings. During a mixed release, omission of this field must not
be interpreted as an empty authoritative set. Older Action bundles remain
eligible only for lanes where investigation production effects and verified
clean replacement are disabled.

Roll out a SaaS parser that accepts and validates the field before promoting the
corresponding Action producer release. Then rebuild and commit `dist/index.js`
and `dist/index.js.map` before registering that release. The production reusable
workflow executes `dist/index.js`; changing TypeScript source without rebuilding
the committed runtime does not update production behavior.

Lifecycle observation follows the same parser-first rule. New Action releases
emit `review_lifecycle_observation.v1` and bind every lifecycle target to both
its finding-marker fingerprint and a current GitHub thread-state witness. The
SaaS parser for that version must be deployed before the producer release is
registered or selected. Legacy envelopes remain accepted only through the
explicit legacy authorization boundary; unknown, mixed, or incomplete witness
shapes fail closed.

The v1 thread-state witness is the lowercase SHA-256 of canonical JSON with this
preimage shape:

```text
["review_lifecycle_thread_state.v1", threadId, commentsSortedById]
```

Each comment tuple is `[id, lowercasedAuthorLoginOrNull, sha256(body),
createdAtIso, updatedAtIso]`. Full GitHub comment pagination is required.
`isResolved` is deliberately excluded because an authorized lifecycle mutation
may change it after the observation is issued. ReviewRouter accepts both the
legacy HTML finding marker and the plain v2 marker, but a lifecycle target must
contain exactly one unique valid fingerprint across all marker occurrences.
Conflicting valid markers fail closed; malformed markers never produce a
lifecycle identity.

## Codex app-server terminal semantics

Codex app-server notifications are facts, not transport success signals. A
retryable `error` notification does not terminate the stream. A non-retryable
error is retained and paired with the terminal `turn/completed` status; matching
errors are normalized and deduplicated before classification. Interrupted turns
are cancelled. Failed turns are failures even when earlier item notifications
were received.

Only output items observed during the current turn may be projected from the
terminal snapshot. Every terminal item is revalidated against the allowed item
contract, IDs must be unique, and unseen, forbidden, duplicate, or inconsistent
items produce `stream_incomplete`. A deferred app-server path must report that
it was record-only/deferred; it must not be described as a disabled capability.

## Cross-repository handoff

After the canonical SaaS protocol artifacts are committed, export them into a
clean Action worktree fenced to its exact branch and base commit:

```bash
pnpm protocol:export-public \
  --action-repo /path/to/review-router \
  --target-branch feat/revision-aware-review-evidence \
  --expected-head ACTION_BASE_SHA \
  --expected-saas-head SAAS_SOURCE_SHA \
  --write
```

Build and test the Action, commit the source, generated handoff, reusable
workflows, and `dist/index.js`, then generate the release manifest outside the
repository:

```bash
pnpm protocol:release-manifest \
  --action-repo /path/to/review-router \
  --target-branch feat/revision-aware-review-evidence \
  --expected-head ACTION_RELEASE_SHA \
  --output /tmp/review-action-v2-release.json
```

Validate that manifest from the SaaS repository before registration:

```bash
pnpm protocol:release-manifest:check \
  --manifest /tmp/review-action-v2-release.json \
  --action-repo /path/to/review-router
```

Never edit the generated handoff or release manifest manually. A release remains
inactive until the SaaS release registry, attestation registry, safety policy,
worker lane, workflow inventory, and mutation epoch all agree on the same full
Action commit SHA.

## Model dispatch request capacity

The legacy `model-dispatch-policy.v2` profile and capability parser retain their
32-request limit. The explicit successor `model-dispatch-policy.capacity128.v1`
approves up to 128 requests through its producer profile and authenticated frozen
capability. Its capability carries the exact `capacityPolicy` discriminator;
mutable defaults and an unrecognized policy cannot expand an admitted allowance.
The allowance is shared across paid roles, and every reservation consumes it,
including a positively unpaid reservation.

The Action checks each next local request ordinal against the validated frozen
capability before incrementing the counter or claiming a request. Closed,
bounded API claim-denial codes remain distinguishable from upstream network
failures; diagnostics retain only finite codes and HTTP statuses. A denied new
claim does not prove that an earlier request or the whole invocation had no
effect. Existing unknown-effect custody, fences, settlement and no-replay rules
remain authoritative: a capacity denial never refunds reservations, reopens the
consumer, retries a claim, or authorizes recovery of unknown work.

Deploy the server parser for the explicit successor before registering or
selecting its producer. Export the canonical handoff, qualify and rebuild the
Action, then register and promote the exact producer/channel identity through
the existing release process. Source changes and a larger profile alone do not
activate the new capacity; frozen legacy runs keep their original allowance.

## Several Account Gateway reviewers

Snapshot v4 checkout supplies the generated `ReviewReviewerPlanV1` contract in
`REVIEW_ROUTER_REVIEWER_PLAN_JSON`. Validate the complete plan before preparing
an engine. Reviewer vote identity selects the invocation adapter; engine kind is
metadata and cannot select a same-kind sibling. Child model and auxiliary
requests carry `x-reviewrouter-reviewer-id`. The parent alone checks out SCM,
finalizes and publishes the aggregate result, and closes captured allocations.
Child disposal removes local resources only.

Each reviewer owns its private HOME, loopback capability, model transport and
captured execution settings. The parent bounds reviewer concurrency and captured
allocation-group concurrency before starting work, while keeping batches within
a reviewer serial. Parent mutations that can change execution versions share a
serialized command boundary. Paid or uncertain requests retain the existing
no-replay fences; an allocation failure stops its dependents and leaves an
independent allocation eligible to finish.

Availability is a safe checkout hint, never execution authority. SCM token
refresh may report a changed availability hint or its associated absence of
model metadata, while every captured identity and selected setting remains
fixed. Execution keeps the first admitted plan, including unavailable reviewers;
refresh cannot revive one. Live availability/model metadata is excluded from
the durable common compatibility identity, and actual provider request facts
remain bound in each invocation manifest.

The encoded v4 checkout response has a 128 KiB limit. Legacy checkout retains
its 64 KiB limit, and other Gateway control responses retain their existing
bounds. Native OCR context tools are projected only to OCR children; skills and
investigation access still resolve the exact eligible reviewer. Producer plan
support is an immutable compatibility capability, with source implementation
and runtime activation governed by the existing release boundary above.

Reviewer plan version 2 adds the ordered fallback (`providerMode: "fallback"`,
one reviewer at a time, agreement 1). Reviewers run in plan order; the next one
starts only when the previous one stopped on a reviewer or allocation failure of
class capacity, authentication or configuration (an unavailable reviewer), or
used up its attempts. Admission limits, deferred investigations, the run
deadline and run-scope failures end the chain. The first reviewer whose required
work is accepted decides coverage: earlier failed reviewers become optional and
later ones are not started. The server finalizer verifies the same rule from the
captured snapshot. A version 2 producer still runs every version 1 plan; the
server sends a version 2 plan only to a producer that declares it.

## Rotating Codex authorization

Never write `REVIEWROUTER_CODEX_AUTH_JSON` directly with `gh secret set` for a
rotating Codex lane. Direct replacement bypasses the generation contract and a
queued run can receive an older secret generation. Seed or refresh repository
authorization only through `scripts/reseed-codex-rotating-auth.sh`, using a
dedicated account copy for that repository. Do not reuse the desktop-global
`~/.codex/auth.json` or one rotating auth file across repositories.

Investigation capabilities require authorization descriptor V3. A descriptor
without `authorizationDescriptorVersion: 3` is ignored, so mixed-version peers
remain on the ordinary legacy review path without recording, shadow, or critic
authority.

The committed-artifact smoke executes the workflow-wired `dist/index.js` under
a no-network fake boundary. It verifies the full Action commit identity,
runtime artifact digest, OIDC runtime-config exchange, and delivery of all six
strict investigation rollout gates into the production runner. Paired protocol
tests still exercise TypeScript modules directly; both gates are required.

## Deterministic investigation probes

Investigation-capable prepared prompts derive a provider-neutral probe plan from
the untrimmed merge-base-to-head diff and assigned file facts. The v1 planner
covers changed declarations and public identifiers, import/export symbols and
module paths, structured schema/config keys, route/event/permission/cache/feature
identifiers, CRUD and side-effect function names, rename/delete old paths, and a
basename fallback.

Generic identifiers such as `get`, `load`, `read`, `id`, `route`, `data`, and
`result` are rejected by a versioned denylist and minimum-specificity rule before
limits are applied. Queries are globally deduplicated by maximum semantic risk,
then deterministic source-path tie-break, and ordered deterministically.
Production limits are 48 probes per changed file and 384 probes overall.
Exceeding either actual candidate limit produces an incomplete plan with no
partial probes; that invocation remains eligible for the ordinary review path
but is not eligible for investigation recording or authoritative clean
coverage.

The Action emits the strict SaaS v2 obligation wire shapes. Changed-content
requirements use `requirementVersion: 2` and omit legacy `referenceSearch`.
Complete-page-chain requirements use `requirementVersion: 2` and carry the
bounded raw `query`, `queryHash`, `probeKind`, `matchMode: fixed_string`, root
path tuple, page size, head revision, source-path hash, search-policy version,
and initial operation-input hash.

Context Gateway v4 executes text queries with Git fixed-string semantics. The
probe policy and fixed-string search policy versions participate in the
investigation capability profile hash, while each invocation binds the exact
probe-plan hash into its context manifest.

## Investigation observation v2

Codex and Claude Code share one strict investigation turn-output schema and
parser. Both `outputVersion` and the normalized `observationVersion` are `2`.
`obligationProposals` may contain only the server-supported provider-proposable
obligation kinds and canonical `complete_file` requirements. A requirement has
exactly `requirementVersion: 1`, `kind: complete_file`, `path`, the lowercase
SHA-256 digest of the UTF-8 path as `pathHash`, and `revision` (`head` or
`merge_base`). Its canonical subject is the exact canonical JSON `file_read`
subject derived from that path hash and revision. Duplicate identities,
reserved or unknown kinds, unsupported requirements, non-canonical JSON, extra
fields, and path-hash mismatches fail closed. Proposal `riskPriority` is bounded
but advisory; the control plane owns authoritative normalization and critic
policy.

Discovery agents report every complete typed search chain and every additional
complete exploratory text-search chain through `operationBackedDiscoveryClaims`,
containing the source obligation ID, bounded exact query, and the complete
nonempty operation-receipt ID set. All collections remain capped at 256 items
and unknown fields fail closed.

Provider-neutral support does not itself enable a production provider lane.
Claude Code and cross-provider critics remain dormant until the SaaS issues a
separately fenced producer manifest and capability descriptor for the exact
provider/model authority. The Action intersects those server grants with its
local kill switches and never derives critic authority from a Codex parent
manifest.

## Unverified managed OCR spans

Accepted evidence keeps the closed `unverified_native_span` normalization
cause in its quality flags. A quote that cannot be matched uniquely to
authorized HEAD content costs only its own finding the inline anchor and
suggested patch: the finding stays at file level, like a finding without a
quote or with a grounded off-diff quote. When inspection and path coverage are
otherwise intact, the slot carries only the advisory `provider_warning`, so a
fully covered review is not reported as incomplete and its verified inline
findings and lifecycle changes are published as for any complete review. When
another degradation (any engine stop or phase failure other than a preserved
filter decision, unknown severity, skipped finding, uncovered path, truncated
turn) already makes the slot partial, the projection still explains the
unverified quote. Such an advisory observation can satisfy an exact-revision
(T0) reuse lookup, because the SaaS guard denies only OCR observations with
`context_inspection_incomplete`; the flag still ranks it below grounded
evidence. Provider, source and path gates are unchanged, and inline anchors and
suggested patches still require a unique verified span.

The finding filter considers the fully mapped, verified multiline span when its
first line is a comment, blank or closing brace. A range with code survives this
heuristic and keeps its exact placement. Each contributor must verify the same
span after deduplication.

Managed OCR acceptance logs count classified, missing, null, wrong-type, empty
and unknown severity inputs, including native comments skipped during
normalization. The diagnostic carries counts only. Unclassified severities on
accepted findings still cause partial normalization.

### Unknown review-request outcomes

An incomplete review with a closed `effect_unknown`, `dispatch_started` or
`response_started` failure fact explains that the request may have reached the
provider and that automatic replay was withheld. An unclassified Gateway error
does not establish an upstream HTTP cause or exhausted quota. A GitHub run
finishing does not establish that the earlier provider request has stopped;
starting another review can repeat that work. This display-only diagnostic
does not reopen dispatch, alter settlement or change coverage acceptance.

### Managed OCR incomplete-review causes

Accepted evidence carries three finite presentation causes in its existing
quality flags: `review_main_incomplete`, `review_round_incomplete` and
`review_phase_incomplete`. Each requires `context_inspection_incomplete`.
The adapter derives main/round causes from its finite outcome classification;
the phase cause requires a structured failed/cancelled non-filter phase,
a failed/cancelled filter without preserved-comment proof, or a compression
stop. A preserved filter is advisory even beside an unrelated round,
normalization or path gap. Native diagnostic prose remains local.

Required accepted observations carry these causes through canonical evidence,
server persistence and readback into the existing localized incomplete-summary
section. Complete path coverage can coexist with an incomplete phase. Findings,
coverage decisions, baseline eligibility and retry authority remain governed by
their existing rules; the new flags add no reuse penalty. Accepted attempt
metadata is immutable, including these causes.

This is a receiver-first semantic extension of the existing quality-flags field.
Qualify all SaaS API and worker/evidence readers before activating a producer
that emits the values. After they are persisted, rollback must retain readers
that accept them. Use the official generator/check/export and committed bundle
gates; an unchanged envelope shape alone does not prove receiver compatibility.
The existing paired compiled-Action/PostgreSQL fixture exercises full-path phase
failure and preserved-filter publication without live provider effects.


### Closed pull request cancellation acknowledgement

A closed pull request does not by itself terminalize an admitted server
execution. Reconcile the exact original execution under its current authorization,
plan/revision identity and stream CAS, then use the existing supersede command
with that authorization's original revision. Acknowledged Applied/Restored or an
exact authenticated terminal readback permits confirmed local cancellation.
Missing, foreign, regressing or ambiguous cleanup yields the explicit
`review_orchestration_cancellation_unconfirmed` failure; a lost start acknowledgement is not proof
that no execution was admitted. Closure before any admission stays mutation-free.

This cooperation neither proves native transport closure nor authorizes provider
replay. Existing deadlines, abort signals and scope checks still apply; no token
renewal, current-target discovery or new cancellation endpoint is introduced.
The adapter must propagate a target-revision denial for the original-revision
cancellation path instead of manufacturing an acknowledgement.

The public runner applies the same confirmation before early closed/moved
outcomes, including base/head drift observed during PR loading. Bind cleanup to
the original authenticated restored execution. An initial successful null
restore stays mutation-free only before any start attempt. After a lost start
acknowledgement, read again under the same original authorization and reconcile
any returned execution. A fresh null or failed read remains unconfirmed; a missing
later readback cannot erase known admission. Closed returns Cancelled; moved returns Superseded only after
confirmed original-execution termination.

### Completed output and GitHub freshness

Persist a validated completed non-context invocation through the original scoped
evidence-commit operation before the subsequent GitHub revision read. A transient
GitHub failure after provider completion must not be classified as a provider
failure or start another paid attempt. Preserve the outer abort, original work
cutoff, payload/context validation and original lease/reporting authority.

Attachment, finalization and publication still require their existing current
revision checks. Preserving the evidence does not by itself restore an unattached
observation after runner exit, extend its reporting window or prove publication.

### Preserving generated runtime for source review

The ordinary CI job retains its official `npm run build` and unchanged committed
runtime/clean-tree verification. After a successful build it also preserves the
resulting `dist` and provenance as a seven-day workflow artifact, even when the
following clean-tree gate finds stale committed generated files. This artifact
is build output for review, not a release or a successful qualification result.

Provenance records the actual checkout commit/tree, requested PR source and
workflow run/attempt. PR CI uses a merge checkout: verify its recorded source tree
against the intended reviewed source before committing generated bytes. Retrieve
the actual artifact, keep official output unchanged, and rerun the ordinary gates
on the resulting source commit. Never hand-edit the bundle or infer its identity
from an artifact name alone. Registration and activation still require the
existing release handoff and exact-source checks.

### Restoring an unattached original accepted result

The server may include `unattachedAcceptedManifests` inside the computed
`persistedPlan` readback, separate from satisfied-only `acceptedManifests`.
The immutable admitted plan, assignment hash and canonical slot list do not
change. Qualify actual old decoder compatibility at this nested boundary;
its strict top-level execution object must not receive a new field.

This path is limited to the current original Running execution and an Exhausted
finding-discovery slot whose single provider attempt was already spent.
Reconstruct its original manifest and committed coverage through the existing
read-only wrapper; never execute that invocation. Lookup must prove the exact
original accepted observation, payload, reviewer, lease, owner and fence with a
`same_execution` attachment. Adoption uses the existing RPC and refreshed
execution CAS, within current original authorization/report authority.

A hint first observed in a refreshed read uses the same original-manifest
preparation and assembly path, without capturing current memory. Conflicting
retained and refreshed source identities are rejected. If the refreshed slot
is already Satisfied by that exact original observation, verify its original
lookup proof and reuse the attachment without another adoption or lease.

A Satisfied slot may first appear with `acceptedManifests` in a refreshed read,
even when planning contained no unattached hint. Carry that original manifest
through read-only preparation and assembly and verify its exact
`acceptedObservationRefId` against lookup. A null planning read can race with
another owner before idempotent start returns the accepted execution. The
single final invocation boundary uses the admitted revision and work-slot plan
for that late original, without fabricating a restoration authority snapshot
or adding a second per-reviewer wrapper. Without an original or persisted plan,
fresh preparation, assembly, and execution keep their ordinary route. The existing attachment needs no
adoption or provider lease; exhausted-slot admission rules remain specific to
unattached-source recovery.

The source work deadline and report window remain distinct. Check the Action
hard deadline and outer abort before lookup and after the adoption refresh.
Retain a previously received hint across a later omission only while exact
current lookup/adoption still proves the original source. Hint failures are
run failures, never provider admission, reviewer fallback or context replay.
A response without any hint retains the existing exhausted-slot behavior.

The joined acceptance gate must cold-enter the compiled public runner after
the real source release is applied but its acknowledgement is held, before the
first child can close its transport. Supply only original runtime/authority;
the child must discover source IDs and adopt the stored bytes without a new
provider invocation, lease attempt, dispatch or preparation. A successful
explicit restore within that live window does not add an automatic wakeup,
after-close continuation, new authorization or deadline extension. The new
source, actual old decoder and compiled PostgreSQL gates require their own
results; earlier bundle qualification does not cover this behavior.
