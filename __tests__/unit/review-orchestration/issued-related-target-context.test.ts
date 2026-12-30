import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ReviewActionV2Client } from '../../../src/control-plane/review-action-v2-client';
import {
  reviewActionV2PublishedProtocolVersion,
  reviewActionV2PublishedSchemaDigest,
} from '../../../src/control-plane/generated/review-action-v2/review-action-v2';
import { lifecycleVerificationContract } from '../../../src/control-plane/generated/review-action-v2/companion-contracts';
import { canonicalJson } from '../../../src/review-investigation/domain/canonical-json';
import { issueRelatedTargetContext } from '../../../src/review-orchestration/infrastructure/issued-related-target-context';

const sha = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const time = '2026-01-01T00:00:00.000Z';
const target = {
  targetId: `rrt_${sha(`${'d'.repeat(40)}\n101\n${'b'.repeat(24)}`).slice(0, 16)}`,
  path: 'src/a.ts',
  line: 1,
  title: 'Incorrect calculation',
  message: 'Use the validated value.',
  fingerprint: 'b'.repeat(24),
  threadStateHash: 'c'.repeat(64),
  parentUpdatedAt: time,
};
const witness = {
  targetId: target.targetId,
  threadId: 'd'.repeat(40),
  fingerprint: target.fingerprint,
  parentId: '101',
  parentCreatedAt: time,
  parentUpdatedAt: time,
  parentBodyHash: 'e'.repeat(64),
  claimHash: sha(
    lifecycleVerificationContract.executor +
      ':claim\0' +
      canonicalJson({
        title: target.title,
        message: target.message,
        diffHunk: null,
      })
  ),
  commentStateHash: target.threadStateHash,
  ledgerWatermark: '0',
  originalPath: target.path,
  currentPath: target.path,
  originalLine: 1,
  currentLine: null,
  severity: 'major',
  resolutionHistory: {
    historyCut: time,
    guardVersion: '1',
    state: 'no_prior_since_creation',
  },
};
const context = canonicalJson({
  version: 1,
  reviewedHeadSha: 'a'.repeat(40),
  reviewRevisionHash: 'b'.repeat(64),
  lifecycleStateHash: 'f'.repeat(64),
  targets: [witness],
});
const baseResult = {
  status: 'issued',
  executionId: 'execution-1',
  workSlotId: 'slot-1',
  reviewedHeadSha: 'a'.repeat(40),
  reviewRevisionHash: 'b'.repeat(64),
  assignmentHash: 'd'.repeat(64),
  contextCanonicalJson: context,
  contextHash: sha('rr.related-target-context.v1\0' + context),
  targetsCanonicalJson: canonicalJson([target]),
};
const input = {
  authorization: {
    authorizationToken: 'fixture.header.payload.signature',
    facts: {
      selectedProtocolVersion: 'review_action_v2',
      schemaDigest: reviewActionV2PublishedSchemaDigest,
      headSha: 'a'.repeat(40),
      reviewRevisionHash: 'b'.repeat(64),
    },
  },
  executionId: 'execution-1',
  workSlotId: 'slot-1',
  assignmentHash: 'd'.repeat(64),
  assignedPaths: ['src/a.ts'],
};
function clientFor(result: unknown) {
  const fetchImpl = jest.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          protocolVersion: reviewActionV2PublishedProtocolVersion,
          schemaDigest: reviewActionV2PublishedSchemaDigest,
          requestId: 'request-1',
          serverTime: time,
          result,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
  );
  return {
    client: new ReviewActionV2Client({
      apiUrl: 'https://api.example.test',
      fetchImpl,
      requestIdFactory: () => 'request-1',
    }),
    fetchImpl,
  };
}

describe('issued related-target context', () => {
  it('uses the negotiated schema and binds the issued claim to the requested run', async () => {
    const { client, fetchImpl } = clientFor(baseResult);
    const issued = await issueRelatedTargetContext(client, input);
    expect(issued.targets).toEqual([target]);
    expect(issued.contextHash).toBe(baseResult.contextHash);
    expect(JSON.stringify(issued)).not.toContain(
      input.authorization.authorizationToken
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'https://api.example.test/api/action/v2/review-related-target-context/issue'
    );
  });
  it('accepts the actual isolated HTTP and PostgreSQL issuer response', async () => {
    const fixture = JSON.parse(
      readFileSync(
        path.join(__dirname, '../../fixtures/r01-issued-cross.synthetic.json'),
        'utf8'
      )
    ) as {
      result: unknown;
      authorization: { facts: typeof input.authorization.facts };
      executionId: string;
      workSlotId: string;
      assignmentHash: string;
      assignedPaths: string[];
    };
    const { client } = clientFor(fixture.result);
    const issued = await issueRelatedTargetContext(client, {
      ...fixture,
      authorization: {
        ...fixture.authorization,
        authorizationToken: 'fixture.header.payload.signature',
      },
    });
    expect(issued.targets).toHaveLength(1);
    expect(issued.targets[0].path).toBe('src/a.ts');
  });

  it.each([
    { ...baseResult, executionId: 'other' },
    { ...baseResult, workSlotId: 'other' },
    { ...baseResult, assignmentHash: '0'.repeat(64) },
    { ...baseResult, contextHash: '0'.repeat(64) },
    {
      ...baseResult,
      targetsCanonicalJson: canonicalJson([
        { ...target, title: 'Different issue' },
      ]),
    },
    {
      ...baseResult,
      targetsCanonicalJson: canonicalJson([{ ...target, extra: 'unexpected' }]),
    },
    { ...baseResult, contextCanonicalJson: ` ${context}` },
  ])(
    'rejects a mismatched response without exposing credentials',
    async (result) => {
      const { client } = clientFor(result);
      let failure: unknown;
      try {
        await issueRelatedTargetContext(client, input);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain(
        input.authorization.authorizationToken
      );
    }
  );
  it.each([
    'edited',
    'unknown-history',
    'outside-assignment',
    'forged-id',
  ] as const)('rejects a rehashed unsafe witness: %s', async (kind) => {
    const changed = {
      ...witness,
      ...(kind === 'edited'
        ? { parentUpdatedAt: '2026-01-02T00:00:00.000Z' }
        : {}),
      ...(kind === 'unknown-history'
        ? {
            resolutionHistory: {
              ...witness.resolutionHistory,
              state: 'unavailable',
            },
          }
        : {}),
      ...(kind === 'outside-assignment' ? { currentPath: 'src/other.ts' } : {}),
      ...(kind === 'forged-id' ? { targetId: 'rrt_0000000000000000' } : {}),
    };
    const rendered = {
      ...target,
      targetId: changed.targetId,
      path: changed.currentPath,
      parentUpdatedAt: changed.parentUpdatedAt,
    };
    const alteredContext = canonicalJson({
      version: 1,
      reviewedHeadSha: input.authorization.facts.headSha,
      reviewRevisionHash: input.authorization.facts.reviewRevisionHash,
      lifecycleStateHash: 'f'.repeat(64),
      targets: [changed],
    });
    const { client } = clientFor({
      ...baseResult,
      contextCanonicalJson: alteredContext,
      contextHash: sha('rr.related-target-context.v1\0' + alteredContext),
      targetsCanonicalJson: canonicalJson([rendered]),
    });
    await expect(issueRelatedTargetContext(client, input)).rejects.toThrow(
      'review_related_context_invalid'
    );
  });

  it('does not call the server with an old schema', async () => {
    const { client, fetchImpl } = clientFor(baseResult);
    await expect(
      issueRelatedTargetContext(client, {
        ...input,
        authorization: {
          ...input.authorization,
          facts: { ...input.authorization.facts, schemaDigest: '0'.repeat(64) },
        },
      })
    ).rejects.toThrow('review_related_context_invalid');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
