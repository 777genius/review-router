import { createHash } from 'node:crypto';
import { createGitLabReviewLifecycleInventory } from '../../src/review-orchestration/infrastructure/gitlab-review-lifecycle-client';
import { createServerBackedGitLabReviewSourceFactory } from '../../src/review-orchestration/infrastructure/gitlab-production-review-source';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const head = 'a'.repeat(40),
  threadId = 'b'.repeat(40),
  fingerprint = 'c'.repeat(64);
const body = `**Major - Broken handling**\n\nThe error is ignored.\n\n<!-- review-router-finding:${fingerprint} -->`;
const targetId = `rrt_${hash(`${threadId}\n101\n${fingerprint}`).slice(0, 16)}`;
const auth = {
  authorizationId: 'run',
  authorizationToken: 'run-capability',
  facts: {
    pullRequestNumber: 5,
    headSha: head,
    baseSha: 'd'.repeat(40),
    reviewRevisionHash: 'e'.repeat(64),
    scmRepositoryIdentityId: 'identity',
  },
};
const thread = {
  targetId,
  threadId,
  markerFingerprint: fingerprint,
  threadStateHash: 'f'.repeat(64),
  parentCommentId: '101',
  parentBodyHash: hash(body),
  parentCreatedAt: '2026-12-14T00:00:00.000Z',
  parentUpdatedAt: '2026-12-14T00:00:00.000Z',
  body,
  threadCommentCount: 1,
  hasHumanReply: false,
  resolvable: true,
  isResolved: false,
  parentOwnedByIntegration: true,
  position: {
    oldPath: 'src/old.ts',
    newPath: 'src/new.ts',
    oldLine: null,
    newLine: 7,
    headSha: head,
  },
};
const response = (targets: unknown[] = [thread]) => ({
  protocolVersion: 1,
  reviewedHeadSha: head,
  commandLedgerWatermark: '0',
  targets,
});

describe('GitLab review lifecycle inventory', () => {
  it('maps the bot discussion into review and revalidation evidence', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(Response.json(response()));
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl,
    });
    const result = await inventory.loadForPrompt(5, head);
    expect(result.inventory).toMatchObject({
      loadedForHeadSha: head,
      commandLedgerWatermark: '0',
      complete: true,
      targets: [
        {
          targetId,
          threadId,
          trustedMarker: fingerprint,
          currentPath: 'src/new.ts',
          currentLine: 7,
          disposition: 'active',
        },
      ],
    });
    expect(result.promptTargets[0]).toMatchObject({
      targetId,
      currentPath: 'src/new.ts',
      currentLine: 7,
      trustedAuthor: true,
    });
    expect(result.revalidationTargets[0]).toMatchObject({
      targetId,
      trusted: true,
      parentBodyHash: hash(body),
      hasHumanReply: false,
    });
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      headers: { authorization: 'Bearer run-capability' },
      body: '{}',
    });
    expect(JSON.stringify(result)).not.toContain('run-capability');
  });
  it('marks human discussion as manual and excludes resolved discussions from new mutations', async () => {
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest
        .fn()
        .mockResolvedValue(
          Response.json(
            response([
              { ...thread, hasHumanReply: true, threadCommentCount: 2 },
            ])
          )
        ),
    });
    const result = await inventory.loadForPrompt(5, head);
    expect(result.inventory.targets[0]?.disposition).toBe('human_reply');
    expect(result.revalidationTargets[0]?.hasHumanReply).toBe(true);
    const closed = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest
        .fn()
        .mockImplementation(async () =>
          Response.json(response([{ ...thread, isResolved: true }]))
        ),
    });
    expect((await closed.loadForPrompt(5, head)).inventory.targets).toEqual([]);
  });
  it('does not mark a bot-only non-resolvable discussion as a human reply', async () => {
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest
        .fn()
        .mockResolvedValue(
          Response.json(response([{ ...thread, resolvable: false }]))
        ),
    });
    const result = await inventory.loadForPrompt(5, head);
    expect(result.inventory.targets[0]).toMatchObject({
      disposition: 'active',
      viewerCanResolve: false,
    });
    expect(result.promptTargets[0]?.hasHumanReply).toBe(false);
  });
  it('still verifies a discussion whose line changed after an earlier MR head', async () => {
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest.fn().mockResolvedValue(
        Response.json(
          response([
            {
              ...thread,
              position: { ...thread.position, headSha: '9'.repeat(40) },
            },
          ])
        )
      ),
    });
    const result = await inventory.loadForPrompt(5, head);
    expect(result.inventory.targets[0]?.disposition).toBe('active');
    expect(result.revalidationTargets[0]).toMatchObject({
      trusted: true,
      currentPath: 'src/new.ts',
      currentLine: null,
      originalLine: 7,
    });
    expect(result.promptTargets[0]?.viewerCanResolve).toBe(true);
  });
  it('requires the exact prior publication receipt before confirming a resolved discussion', async () => {
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest
        .fn()
        .mockImplementation(async () =>
          Response.json(response([{ ...thread, isResolved: true }]))
        ),
    });
    const lineageId = `rrl_${'1'.repeat(32)}`;
    const scope = {
      scmRepositoryIdentityId: 'identity',
      pullRequestNumber: 5,
      baseSha: auth.facts.baseSha,
      reviewedHeadSha: head,
      reviewRevisionHash: auth.facts.reviewRevisionHash,
    };
    const priorLineageHints = [
      { lineageId, trustedMarker: fingerprint },
    ] as never;
    const appliedResolutions = [
      {
        lineageId,
        targetId,
        threadId,
        markerFingerprint: fingerprint,
        resolvedAt: '2026-12-14T00:01:00.000Z',
      },
    ];
    const result = await inventory.loadCurrent({
      scope,
      priorLineageHints,
      appliedResolutions,
    });
    expect(result.resolvedObservations).toEqual([
      { lineageId, trustedMarker: fingerprint, confirmed: true },
    ]);
    const withoutReceipt = await inventory.loadCurrent({
      scope,
      priorLineageHints,
      appliedResolutions: [],
    });
    expect(withoutReceipt.resolvedObservations).toEqual([
      { lineageId, trustedMarker: fingerprint, confirmed: false },
    ]);
    for (const mismatchedReceipt of [
      { ...appliedResolutions[0]!, targetId: `rrt_${'0'.repeat(16)}` },
      { ...appliedResolutions[0]!, threadId: '0'.repeat(40) },
    ]) {
      const otherDiscussion = await inventory.loadCurrent({
        scope,
        priorLineageHints,
        appliedResolutions: [mismatchedReceipt],
      });
      expect(otherDiscussion.resolvedObservations).toEqual([
        { lineageId, trustedMarker: fingerprint, confirmed: false },
      ]);
    }
  });
  it('does not switch lifecycle inventory to a different authorized run', async () => {
    const fetchImpl = jest.fn();
    const original = {
      ...auth,
      facts: { ...auth.facts, mergeBaseSha: 'e'.repeat(40) },
    };
    const factory = createServerBackedGitLabReviewSourceFactory({
      apiUrl: 'https://reviewrouter.example',
      oidc: { getToken: async () => 'oidc' },
      currentAuthorization: () =>
        ({ ...original, authorizationId: 'other-run' }) as never,
      fetchImpl,
    });
    const source = await factory({
      authorization: original as never,
      workspacePath: '/tmp/review',
    });
    await expect(
      source.lifecycleInventory.loadForPrompt(5, head)
    ).rejects.toThrow('review_action_v2_authorization_input_mismatch');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([
    { ...thread, body: 'tampered' },
    { ...thread, markerFingerprint: '9'.repeat(64) },
    { ...thread, targetId: 'rrt_0000000000000000' },
    { ...thread, position: { ...thread.position, newPath: '../escape' } },
    { ...thread, position: { ...thread.position, newPath: 'dir/\u0000file' } },
    { ...thread, position: { ...thread.position, newPath: 'dir/\u007ffile' } },
    { ...thread, position: { ...thread.position, newPath: 'dir\\file' } },
  ])('rejects altered identity, text, or unsafe paths', async (candidate) => {
    const inventory = createGitLabReviewLifecycleInventory({
      apiUrl: 'https://reviewrouter.example',
      authorization: () => auth as never,
      fetchImpl: jest
        .fn()
        .mockResolvedValue(Response.json(response([candidate]))),
    });
    await expect(inventory.loadForPrompt(5, head)).rejects.toThrow(
      'review_action_v2_lifecycle_inventory_unavailable'
    );
  });
});
