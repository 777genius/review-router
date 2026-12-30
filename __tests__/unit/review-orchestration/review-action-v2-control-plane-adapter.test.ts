import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { build as buildBundle } from 'esbuild';
import profiles from '../../../src/control-plane/review-agent-profiles.json';
import { parseReviewAgentProfiles } from '../../../src/control-plane/generated/review-action-v2/review-agent-profile';
import { createHash } from 'crypto';
import nock from 'nock';
import { prepareSingleT0NativeInputs } from '../../../src/review-orchestration/infrastructure/production-t0-review-runner';
import {
  ReviewActionV2Client,
  ReviewActionV2ClientError,
  ReviewActionV2ClientFailureCode,
} from '../../../src/control-plane/review-action-v2-client';
import {
  parseReviewActionV2Request,
  reviewActionV2GoldenFixtures,
  reviewInvestigationExtensionV1,
  reviewInvestigationRolloutAuthorizationV3Contract,
  ReviewActionV2ProtocolErrorCode,
  ReviewEvidenceLookupResultStatus,
  ReviewEvidenceCommitResultStatus,
  ReviewActionV2OperationId,
  ReviewContextGatewayOpenResultStatus,
  ReviewContextGatewaySealResultStatus,
  ReviewContextReplayCommitResultStatus,
  ReviewExecutionMutationResultStatus,
  ReviewExecutionRestoreResultStatus,
  ReviewExecutionStartResultStatus,
  ReviewInvocationLeaseResultStatus,
  ReviewPublicationRequestResultStatus,
  ReviewPublicationStatusResultStatus,
  ReviewRunAuthorizationResultStatus,
} from '../../../src/control-plane/generated/review-action-v2/review-action-v2';
import { ReviewActionV2RetryClass } from '../../../src/control-plane/generated/review-action-v2/review-action-v2-negotiation';
import { MergeGateConclusion } from '../../../src/review-projection/domain';
import { logger } from '../../../src/utils/logger';
import {
  ReviewCapabilityKind,
  ReviewExecutionProviderKind,
  ReviewEvidenceCommitRejectedError,
  ReviewEvidenceCommitRejectionReason,
  ReviewEvidenceLookupKind,
  ReviewInvestigationRolloutCapability,
  ReviewInvocationConfigurationMismatchError,
  ReviewInvocationConfigurationMismatchReason,
  ReviewInvocationLeaseAcquireOutcomeStatus,
  ReviewPublicationRequestOutcomeStatus,
  ReviewPublicationUnavailableFact,
  ReviewPublicationState,
  ReviewTaskKind,
  RestoredReviewExecutionState,
  RestoredReviewWorkSlotState,
} from '../../../src/review-orchestration/application';
import {
  ReviewActionV2ControlPlaneAdapter,
  projectReviewRunAuthorization,
} from '../../../src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter';
import {
  readProductionReviewInvestigationRolloutFlags,
  resolveProductionReviewInvestigationRolloutResolution,
  ProductionReviewInvestigationRolloutReason,
} from '../../../src/review-orchestration/infrastructure/production-review-investigation-composition';
import {
  reviewInvestigationCoverageProfileHash,
  reviewInvestigationPolicyHash,
} from '../../../src/review-orchestration/infrastructure/review-investigation-recording-adapter';

const investigationExtensionDescriptor = Object.freeze({
  extensionId: reviewInvestigationExtensionV1.extensionId,
  extensionSchemaDigest: reviewInvestigationExtensionV1.schemaDigest,
  extensionCanonicalizerDigest:
    reviewInvestigationExtensionV1.canonicalizerDigest,
});

function reviewInvestigationDescriptor(
  overrides: Readonly<Record<string, unknown>> = {}
) {
  return {
    ...investigationExtensionDescriptor,
    authorizationDescriptorVersion:
      reviewInvestigationRolloutAuthorizationV3Contract.authorizationDescriptorVersion,
    capability: ReviewCapabilityKind.ReviewInvestigationV1,
    coverageProfileHash: hash('coverage-profile'),
    policyHash: hash('investigation-policy'),
    providerCapabilities: [
      {
        providerKind: ReviewExecutionProviderKind.Codex,
        capabilities: [ReviewInvestigationRolloutCapability.Recording],
      },
    ],
    ...overrides,
  };
}

describe('ReviewActionV2ControlPlaneAdapter', () => {
  const oldReaderSource = process.env.REVIEWROUTER_PRE_B_READER_DIR;
  const oldReaderTest = oldReaderSource ? it : it.skip;
  oldReaderTest(
    'keeps nested restore hints compatible with the actual unchanged pre-B decoder',
    async () => {
      if (!oldReaderSource || !path.isAbsolute(oldReaderSource))
        throw new Error('old_reader_absolute_source_required');
      const baseline = 'cd2140516d32c10650c1e37f4470d10c767806b2';
      const adapterPath =
        'src/review-orchestration/infrastructure/review-action-v2-control-plane-adapter.ts';
      expect(
        execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: oldReaderSource,
          encoding: 'utf8',
        }).trim()
      ).toBe(baseline);
      expect(
        execFileSync('git', ['status', '--porcelain=v1', '--', 'src'], {
          cwd: oldReaderSource,
          encoding: 'utf8',
        })
      ).toBe('');
      const source = readFileSync(path.join(oldReaderSource, adapterPath));
      expect(
        createHash('sha1')
          .update(Buffer.from(`blob ${source.length}\0`))
          .update(source)
          .digest('hex')
      ).toBe('3f43384a193b24c38995c0d1b796a99384ce5249');
      mkdirSync(path.join(process.cwd(), 'tmp'), { recursive: true });
      const scratch = mkdtempSync(path.join(process.cwd(), 'tmp/old-reader-'));
      const driver = path.resolve(
        '__tests__/integration/fixtures/accepted-source-old-reader.ts'
      );
      const bundle = path.join(scratch, 'reader.cjs');
      try {
        await buildBundle({
          entryPoints: [driver],
          outfile: bundle,
          bundle: true,
          platform: 'node',
          target: 'node24',
          logLevel: 'silent',
          external: ['tree-sitter', 'tree-sitter-*'],
          plugins: [
            {
              name: 'exact-pre-b-reader',
              setup(build) {
                build.onResolve(
                  { filter: /^\.\.\/\.\.\/\.\.\/src\// },
                  (input) => {
                    if (input.importer !== driver) return undefined;
                    return {
                      path:
                        path.join(oldReaderSource, input.path.slice(9)) + '.ts',
                    };
                  }
                );
              },
            },
          ],
        });
        const f = unattachedRestoreWireFixture();
        const run = (value: unknown) => {
          const input = path.join(scratch, 'input.json');
          writeFileSync(
            input,
            JSON.stringify({
              authorization: authorizationResponse(),
              restore: f.response(value),
              reviewRevisionHash: f.raw.reviewRevisionHash,
            }),
            { mode: 0o600 }
          );
          return spawnSync(process.execPath, [bundle, input], {
            encoding: 'utf8',
            timeout: 10_000,
            maxBuffer: 65_536,
          });
        };
        const accepted = run(f.raw);
        expect({ status: accepted.status, stderr: accepted.stderr }).toEqual({
          status: 0,
          stderr: '',
        });
        const parsed: unknown = JSON.parse(accepted.stdout);
        expect(parsed).toMatchObject({
          restored: {
            executionId: f.raw.executionId,
            planHash: f.raw.planHash,
            workSlots: [{ state: RestoredReviewWorkSlotState.Exhausted }],
            persistedPlan: {
              planHash: f.raw.persistedPlan.planHash,
              workSlots: f.raw.persistedPlan.workSlots,
              acceptedManifests: [],
            },
          },
        });
        expect(parsed).not.toHaveProperty(
          'restored.persistedPlan.unattachedAcceptedManifests'
        );
        const rejected = run({
          ...f.raw,
          unattachedAcceptedManifests: [f.hint],
        });
        expect({ status: rejected.status, stderr: rejected.stderr }).toEqual({
          status: 1,
          stderr: 'review_action_v2_canonical_json_fields_invalid',
        });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    30_000
  );

  it('rejects a different numeric repository before git reads or control-plane effects', async () => {
    const execute = jest.fn();
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = '/tmp/NEWTEST-codex-home';
    const metadata = nock('https://api.github.com')
      .get('/repos/disposable-test/canary')
      .reply(200, { id: 999 });
    try {
      await expect(
        prepareSingleT0NativeInputs(authorizationResponse(), {
          admittedAgent: parseReviewAgentProfiles(profiles)[0],
          runner: {
            apiUrl: 'https://api.example.test',
            audience: 'NEWTEST',
            providerInstanceId: 'NEWTEST',
            workflowSchemaVersion: 4,
            repository: 'disposable-test/canary',
            pullRequestNumber: authorizationFacts.pullRequestNumber,
            headSha: authorizationFacts.headSha,
            workspacePath: process.cwd(),
            codexHome: '/tmp/NEWTEST-codex-home',
            scmReadToken: 'TEST_ONLY_READ_TOKEN',
            scmReadTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
            refreshScmReadToken: jest.fn(),
          },
          config: {} as Parameters<
            typeof prepareSingleT0NativeInputs
          >[1]['config'],
          client: { execute } as unknown as ReviewActionV2Client,
          gatewayBundlePath: '/tmp/NEWTEST-gateway.js',
          repositoryNumericId: '1252762369',
        })
      ).rejects.toThrow('review_action_v2_single_plan_repository_mismatch');
      expect(metadata.isDone()).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      nock.cleanAll();
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
    }
  });

  it('continues a fresh native receipt without issuing another authorization', async () => {
    const receipt = authorizationResponse();
    const execute = jest.fn().mockResolvedValue({
      status: ReviewContextGatewayOpenResultStatus.Opened,
      sessionId: 'session-1',
      eventChainSeedHash: hash('seed'),
      gatewaySessionSecret: Buffer.alloc(32, 1).toString('base64url'),
      sealCapability: 'seal.capability',
      expiresAt: '2026-07-22T12:05:00.000Z',
    });
    const adapter =
      ReviewActionV2ControlPlaneAdapter.fromFreshAuthorizationReceipt(
        { execute } as unknown as ReviewActionV2Client,
        receipt
      );
    expect(execute).not.toHaveBeenCalled();
    receipt.authorizationToken = 'mutated-after-admission';
    await adapter.openGatewaySession({
      invocationLease: baseLease,
      sourceExecutionId: execution.executionId,
      sourceWorkSlotId: workSlot.workSlotId,
      sourceReviewRevisionHash: authorization.facts.reviewRevisionHash,
      checkoutTreeOid: '7'.repeat(40),
      gatewayPolicyVersion: 'context-gateway-v2',
      gatewayBinaryHash: hash('gateway'),
      confinementEvidenceHash: hash('confinement'),
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewContextGatewayOpen,
      expect.objectContaining({
        authorizationToken: authorization.authorizationToken,
      })
    );
  });

  it.each([
    ReviewRunAuthorizationResultStatus.Restored,
    ReviewRunAuthorizationResultStatus.Denied,
  ])(
    'rejects non-fresh native receipt status %s without an operation',
    (status) => {
      const execute = jest.fn();
      expect(() =>
        ReviewActionV2ControlPlaneAdapter.fromFreshAuthorizationReceipt(
          { execute } as unknown as ReviewActionV2Client,
          { ...authorizationResponse(), status }
        )
      ).toThrow('review_action_v2_fresh_authorization_required');
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it('validates the complete native receipt before creating a continuation', () => {
    expect(() =>
      ReviewActionV2ControlPlaneAdapter.fromFreshAuthorizationReceipt(
        { execute: jest.fn() } as unknown as ReviewActionV2Client,
        { ...authorizationResponse(), authorizationFactsCanonicalJson: '{}' }
      )
    ).toThrow();
  });

  it('continues a verified restored receipt without creating a new run', () => {
    const execute = jest.fn();
    const receipt = {
      ...authorizationResponse(),
      status: ReviewRunAuthorizationResultStatus.Restored,
    };
    const adapter =
      ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
        { execute } as unknown as ReviewActionV2Client,
        receipt
      );
    expect(adapter.currentAuthorization()).toEqual(
      projectReviewRunAuthorization(receipt)
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('projects the same native workflow receipt without repeating authorize', async () => {
    const receipt = {
      status: ReviewRunAuthorizationResultStatus.Authorized,
      authorizationId: 'authorization-1',
      authorizationToken: 'authorization.token',
      producerReleaseId: 'release-1',
      protocolLimitsProfileId: 'limits-1',
      operationalSloProfileId: 'slo-1',
      mutationEpoch: '1',
      expiresAt: '2026-07-22T13:00:00.000Z',
      protocolLimitsCanonicalJson: JSON.stringify(protocolLimits),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        workflowIdentityHash: hash('native-oidc-workflow'),
      }),
    };
    const execute = jest.fn().mockResolvedValue(receipt);
    const native = await createAdapter(execute).authorize({
      oidcToken: 'oidc.token',
    });
    expect(projectReviewRunAuthorization(receipt)).toEqual(native);
    expect(native.facts.workflowIdentityHash).toBe(
      hash('native-oidc-workflow')
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(() =>
      projectReviewRunAuthorization({
        ...receipt,
        authorizationFactsCanonicalJson: canonicalJson({
          ...authorizationFacts,
          workflowIdentityHash: 'invalid',
        }),
      })
    ).toThrow();
    expect(() =>
      projectReviewRunAuthorization({
        ...receipt,
        authorizationFactsCanonicalJson: canonicalJson({
          ...authorizationFacts,
          workflowIdentityHash: hash('native-oidc-workflow'),
          unknownField: true,
        }),
      })
    ).toThrow('review_action_v2_authorization_facts_fields_invalid');
  });

  it('normalizes a complete generated authorization and selected limits', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Authorized,
      authorizationId: 'authorization-1',
      authorizationToken: 'authorization.token',
      producerReleaseId: 'release-1',
      protocolLimitsProfileId: 'limits-1',
      operationalSloProfileId: 'slo-1',
      mutationEpoch: '1',
      expiresAt: '2026-07-22T13:00:00.000Z',
      protocolLimitsCanonicalJson: JSON.stringify(protocolLimits),
      authorizationFactsCanonicalJson: canonicalJson(authorizationFacts),
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.authorize({ oidcToken: 'oidc.token' })
    ).resolves.toEqual(
      expect.objectContaining({
        authorizationId: 'authorization-1',
        limits: protocolLimits,
        facts: authorizationFacts,
      })
    );
  });

  it('renews authorization without changing its immutable scope', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Renewed,
      authorizationId: authorization.authorizationId,
      authorizationToken: 'authorization.renewed-token',
      mutationEpoch: authorization.mutationEpoch,
      expiresAt: '2026-07-22T14:00:00.000Z',
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.renewAuthorization({
        authorization,
        idempotencyKey: 'idem:renew:1',
        renewalRequestId: 'renewal-1',
        oidcToken: 'oidc.token',
        requestedTtlMs: 3_900_000,
      })
    ).resolves.toEqual({
      authorization: {
        ...authorization,
        authorizationToken: 'authorization.renewed-token',
        expiresAt: '2026-07-22T14:00:00.000Z',
      },
      validForMsAtResponse: expect.any(Number),
    });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewRunRenew,
      {
        authorizationToken: authorization.authorizationToken,
        idempotencyKey: 'idem:renew:1',
        authorizationId: authorization.authorizationId,
        renewalRequestId: 'renewal-1',
        oidcToken: 'oidc.token',
        requestedTtlMs: 3_900_000,
      },
      { maxAttempts: 5, retryBaseDelayMs: 5_000 }
    );
  });

  it('uses the provider-specific renewal while preserving normal scope validation', async () => {
    const executeWithMetadata = jest.fn();
    const renew = jest.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        serverTime: '2026-07-22T12:00:00.000Z',
        result: {
          status: ReviewRunAuthorizationResultStatus.Renewed,
          authorizationId: authorization.authorizationId,
          authorizationToken: 'new-scoped-token',
          mutationEpoch: authorization.mutationEpoch,
          expiresAt: '2026-07-22T14:00:00.000Z',
        },
      };
    });
    const adapter =
      ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
        { executeWithMetadata } as unknown as ReviewActionV2Client,
        authorizationResponse(),
        renew
      );
    const result = await adapter.renewAuthorization(renewalInput());
    expect(result.authorization.authorizationToken).toBe('new-scoped-token');
    expect(result.validForMsAtResponse).toBeLessThanOrEqual(7_200_000 - 20);
    expect(result.validForMsAtResponse).toBeGreaterThan(0);
    expect(adapter.currentAuthorization()).toEqual(result.authorization);
    expect(renew).toHaveBeenCalledWith(renewalInput());
    expect(executeWithMetadata).not.toHaveBeenCalled();
  });

  it.each([
    [{ authorizationId: 'another-run' }, 'scope_mismatch'],
    [{ mutationEpoch: '2' }, 'epoch_mismatch'],
    [{ status: ReviewRunAuthorizationResultStatus.Denied }, 'denied'],
    [{ expiresAt: '2026-07-22T12:00:00.000Z' }, 'expiry_invalid'],
  ] as const)(
    'rejects invalid provider-specific renewal %p',
    async (changes, reason) => {
      const result = {
        status: ReviewRunAuthorizationResultStatus.Renewed,
        authorizationId: authorization.authorizationId,
        authorizationToken: 'new-scoped-token',
        mutationEpoch: authorization.mutationEpoch,
        expiresAt: '2026-07-22T14:00:00.000Z',
        ...changes,
      };
      const adapter =
        ReviewActionV2ControlPlaneAdapter.fromExistingAuthorizationReceipt(
          {} as ReviewActionV2Client,
          authorizationResponse(),
          async () => ({
            serverTime: '2026-07-22T12:00:00.000Z',
            result: result as never,
          })
        );
      const original = adapter.currentAuthorization();
      await expect(adapter.renewAuthorization(renewalInput())).rejects.toThrow(
        `review_action_v2_authorization_renew_${reason}`
      );
      expect(adapter.currentAuthorization()).toEqual(original);
    }
  );

  it('recovers renewal after two HTML530 responses using the same request frame', async () => {
    const input = renewalInput();
    const fixture = reviewActionV2GoldenFixtures.review_run_renew;
    const bodies: string[] = [];
    const sleep = jest.fn(async (_delayMs: number) => undefined);
    const requestIdFactory = jest.fn(() => fixture.request.requestId);
    const fetchImpl = jest.fn(
      async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodies.push(String(init?.body));
        if (bodies.length <= 2) {
          return new Response('<html><body>530</body></html>', {
            status: 530,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(
          JSON.stringify({
            ...fixture.response,
            serverTime: '2026-07-22T12:00:00.000Z',
            result: {
              status: ReviewRunAuthorizationResultStatus.Restored,
              authorizationId: authorization.authorizationId,
              authorizationToken: authorization.authorizationToken,
              mutationEpoch: authorization.mutationEpoch,
              expiresAt: authorization.expiresAt,
            },
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      }
    );
    const adapter = new ReviewActionV2ControlPlaneAdapter(
      new ReviewActionV2Client({
        apiUrl: 'http://127.0.0.1:3000',
        allowInsecureLocalhost: true,
        fetchImpl,
        requestIdFactory,
        sleep,
        random: () => 0,
      })
    );

    await expect(adapter.renewAuthorization(input)).resolves.toEqual({
      authorization,
      validForMsAtResponse: expect.any(Number),
    });
    expect(adapter.currentAuthorization()).toEqual(authorization);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(bodies).toEqual([bodies[0], bodies[0], bodies[0]]);
    expect(requestIdFactory).toHaveBeenCalledTimes(1);
    const requests = bodies.map((body) => {
      const parsed = parseReviewActionV2Request(
        ReviewActionV2OperationId.ReviewRunRenew,
        JSON.parse(body)
      );
      if (!parsed.ok) throw new Error(parsed.issues.join(','));
      return parsed.value;
    });
    expect(requests[0].requestBodyHash).toMatch(/^[a-f0-9]{64}$/);
    for (const request of requests) {
      expect(request).toEqual({
        protocolVersion: fixture.request.protocolVersion,
        schemaDigest: fixture.request.schemaDigest,
        requestId: fixture.request.requestId,
        authorizationToken: authorization.authorizationToken,
        authorizationId: authorization.authorizationId,
        idempotencyKey: input.idempotencyKey,
        renewalRequestId: input.renewalRequestId,
        oidcToken: input.oidcToken,
        requestedTtlMs: input.requestedTtlMs,
        requestBodyHash: requests[0].requestBodyHash,
      });
    }
    expect(sleep.mock.calls).toEqual([[5_000], [10_000]]);
  });

  it('rejects mutation epoch drift during authorization renewal', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Renewed,
      authorizationId: authorization.authorizationId,
      authorizationToken: 'authorization.renewed-token',
      mutationEpoch: '2',
      expiresAt: '2026-07-22T14:00:00.000Z',
    });

    await expect(
      createAdapter(execute).renewAuthorization({
        authorization,
        idempotencyKey: 'idem:renew:1',
        renewalRequestId: 'renewal-1',
        oidcToken: 'oidc.token',
        requestedTtlMs: 3_900_000,
      })
    ).rejects.toThrow('review_action_v2_authorization_renew_epoch_mismatch');
  });

  it('rejects authorization scope drift during renewal', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Renewed,
      authorizationId: 'authorization-other',
      authorizationToken: 'authorization.renewed-token',
      mutationEpoch: authorization.mutationEpoch,
      expiresAt: '2026-07-22T14:00:00.000Z',
    });

    await expect(
      createAdapter(execute).renewAuthorization(renewalInput())
    ).rejects.toThrow('review_action_v2_authorization_renew_scope_mismatch');
  });

  it('rejects a non-renewed authorization response', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Denied,
    });

    await expect(
      createAdapter(execute).renewAuthorization(renewalInput())
    ).rejects.toThrow('review_action_v2_authorization_renew_denied');
  });

  it('rejects renewal without positive server-relative validity', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewRunAuthorizationResultStatus.Renewed,
      authorizationId: authorization.authorizationId,
      authorizationToken: 'authorization.renewed-token',
      mutationEpoch: authorization.mutationEpoch,
      expiresAt: '2026-07-22T12:00:00.000Z',
    });

    await expect(
      createAdapter(execute).renewAuthorization(renewalInput())
    ).rejects.toThrow('review_action_v2_authorization_renew_expiry_invalid');
  });

  it('accepts old authorization facts that omit investigation capability', async () => {
    const execute = jest.fn().mockResolvedValue(authorizationResponse());

    await expect(
      createAdapter(execute).authorize({ oidcToken: 'oidc.token' })
    ).resolves.toMatchObject({
      facts: expect.not.objectContaining({
        reviewInvestigation: expect.anything(),
      }),
    });
  });

  it('parses the strict review investigation authorization descriptor V3', async () => {
    const reviewInvestigation = {
      ...investigationExtensionDescriptor,
      authorizationDescriptorVersion:
        reviewInvestigationRolloutAuthorizationV3Contract.authorizationDescriptorVersion,
      capability: ReviewCapabilityKind.ReviewInvestigationV1,
      coverageProfileHash: hash('coverage-profile'),
      policyHash: hash('investigation-policy'),
      providerCapabilities: [
        {
          providerKind: ReviewExecutionProviderKind.Codex,
          capabilities: [
            ReviewInvestigationRolloutCapability.ContextCritic,
            ReviewInvestigationRolloutCapability.Recording,
            ReviewInvestigationRolloutCapability.Shadow,
          ],
        },
      ],
    } as const;
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        reviewInvestigation,
      }),
    });

    await expect(
      createAdapter(execute).authorize({ oidcToken: 'oidc.token' })
    ).resolves.toMatchObject({
      facts: { reviewInvestigation },
    });
  });

  it('enables rollout from the canonical runtime flags and authorization wire payload', async () => {
    const descriptor = reviewInvestigationDescriptor({
      coverageProfileHash: reviewInvestigationCoverageProfileHash(),
      policyHash: reviewInvestigationPolicyHash(),
      providerCapabilities: [
        {
          providerKind: ReviewExecutionProviderKind.Codex,
          capabilities: [
            ReviewInvestigationRolloutCapability.ContextCritic,
            ReviewInvestigationRolloutCapability.CrossRevisionReplay,
            ReviewInvestigationRolloutCapability.Recording,
            ReviewInvestigationRolloutCapability.Shadow,
          ],
        },
      ],
    });
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        reviewInvestigation: descriptor,
      }),
    });
    const parsedAuthorization = await createAdapter(execute).authorize({
      oidcToken: 'oidc.token',
    });

    const resolution = resolveProductionReviewInvestigationRolloutResolution({
      flags: readProductionReviewInvestigationRolloutFlags({
        REVIEW_ROUTER_REVIEW_INVESTIGATION_RECORDING_ENABLED: '1',
        REVIEW_ROUTER_REVIEW_INVESTIGATION_SHADOW_ENABLED: '1',
        REVIEW_ROUTER_REVIEW_INVESTIGATION_CONTEXT_CRITIC_ENABLED: '1',
        REVIEW_ROUTER_REVIEW_INVESTIGATION_CROSS_REVISION_REPLAY_ENABLED: '1',
      }),
      agenticContext: true,
      authorization: parsedAuthorization,
      primaryProviderKind: ReviewExecutionProviderKind.Codex,
    });

    expect(resolution).toMatchObject({
      reason: ProductionReviewInvestigationRolloutReason.Enabled,
      rollout: {
        recordingEnabled: true,
        shadowEnabled: true,
        contextCriticEnabled: true,
        crossRevisionReplayEnabled: true,
      },
    });
  });

  it('ignores a versionless V1 provider allowlist and stays on legacy review', async () => {
    const reviewInvestigation = {
      capability: ReviewCapabilityKind.ReviewInvestigationV1,
      coverageProfileHash: hash('coverage-profile'),
      policyHash: hash('investigation-policy'),
      providerKinds: [ReviewExecutionProviderKind.Codex],
    } as const;
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        reviewInvestigation,
      }),
    });

    await expect(
      createAdapter(execute).authorize({ oidcToken: 'oidc.token' })
    ).resolves.toMatchObject({
      facts: expect.not.objectContaining({
        reviewInvestigation: expect.anything(),
      }),
    });
  });

  it('preserves base authorization when descriptor telemetry is unavailable', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('logger unavailable');
    });
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        reviewInvestigation: { capability: 'invalid' },
      }),
    });

    try {
      const result = await createAdapter(execute).authorize({
        oidcToken: 'oidc.token',
      });
      expect(result.facts).toMatchObject(authorizationFacts);
      expect(result.facts.reviewInvestigation).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });

  it.each([
    {
      name: 'unknown top-level field',
      descriptor: reviewInvestigationDescriptor({ futureField: true }),
    },
    {
      name: 'unsupported provider',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.OpenRouter,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
          },
        ],
      }),
    },
    {
      name: 'legacy V2 descriptor',
      descriptor: {
        authorizationDescriptorVersion: 2,
        capability: ReviewCapabilityKind.ReviewInvestigationV1,
        coverageProfileHash: hash('coverage-profile'),
        policyHash: hash('investigation-policy'),
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
          },
        ],
      },
    },
    {
      name: 'missing extension tuple',
      descriptor: {
        authorizationDescriptorVersion:
          reviewInvestigationRolloutAuthorizationV3Contract.authorizationDescriptorVersion,
        capability: ReviewCapabilityKind.ReviewInvestigationV1,
        coverageProfileHash: hash('coverage-profile'),
        policyHash: hash('investigation-policy'),
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
          },
        ],
      },
    },
    ...(
      [
        ['extensionId', 'review-investigation-shadow.future'],
        ['extensionSchemaDigest', hash('wrong-extension-schema')],
        ['extensionCanonicalizerDigest', hash('wrong-extension-canonicalizer')],
      ] as const
    ).map(([field, value]) => ({
      name: `${field} mismatch`,
      descriptor: reviewInvestigationDescriptor({ [field]: value }),
    })),
    {
      name: 'empty provider rows',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [],
      }),
    },
    {
      name: 'duplicate provider rows',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
          },
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
          },
        ],
      }),
    },
    {
      name: 'unsorted capabilities',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [
              ReviewInvestigationRolloutCapability.Shadow,
              ReviewInvestigationRolloutCapability.Recording,
            ],
          },
        ],
      }),
    },
    {
      name: 'duplicate capabilities',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [
              ReviewInvestigationRolloutCapability.Recording,
              ReviewInvestigationRolloutCapability.Recording,
            ],
          },
        ],
      }),
    },
    {
      name: 'unknown capability',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [
              'future_capability',
              ReviewInvestigationRolloutCapability.Recording,
            ],
          },
        ],
      }),
    },
    {
      name: 'dependency gap',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [
              ReviewInvestigationRolloutCapability.ContextCritic,
              ReviewInvestigationRolloutCapability.Recording,
            ],
          },
        ],
      }),
    },
    {
      name: 'row without recording authority',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [],
          },
        ],
      }),
    },
    {
      name: 'unknown provider-row field',
      descriptor: reviewInvestigationDescriptor({
        providerCapabilities: [
          {
            providerKind: ReviewExecutionProviderKind.Codex,
            capabilities: [ReviewInvestigationRolloutCapability.Recording],
            futureField: true,
          },
        ],
      }),
    },
    {
      name: 'invalid coverage profile hash',
      descriptor: reviewInvestigationDescriptor({
        coverageProfileHash: 'not-a-hash',
      }),
    },
  ])(
    'ignores an invalid optional descriptor with $name',
    async ({ descriptor }) => {
      const execute = jest.fn().mockResolvedValue({
        ...authorizationResponse(),
        authorizationFactsCanonicalJson: canonicalJson({
          ...authorizationFacts,
          reviewInvestigation: descriptor,
        }),
      });

      const result = await createAdapter(execute).authorize({
        oidcToken: 'oidc.token',
      });

      expect(result.facts).toMatchObject(authorizationFacts);
      expect(result.facts.reviewInvestigation).toBeUndefined();
    }
  );

  it('ignores unsorted provider rows while preserving base authorization', async () => {
    const providerVoteLanes = [
      {
        providerKind: ReviewExecutionProviderKind.ClaudeCode,
        providerVoteIdentityHash: '7'.repeat(64),
      },
      ...authorizationFacts.providerVoteLanes,
    ];
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        providerVoteLanes,
        reviewInvestigation: reviewInvestigationDescriptor({
          providerCapabilities: [
            {
              providerKind: ReviewExecutionProviderKind.Codex,
              capabilities: [ReviewInvestigationRolloutCapability.Recording],
            },
            {
              providerKind: ReviewExecutionProviderKind.ClaudeCode,
              capabilities: [ReviewInvestigationRolloutCapability.Recording],
            },
          ],
        }),
      }),
    });

    const result = await createAdapter(execute).authorize({
      oidcToken: 'oidc.token',
    });

    expect(result.facts.providerVoteLanes).toEqual(providerVoteLanes);
    expect(result.facts.reviewInvestigation).toBeUndefined();
  });

  it('ignores a provider row without an authorized lane', async () => {
    const execute = jest.fn().mockResolvedValue({
      ...authorizationResponse(),
      authorizationFactsCanonicalJson: canonicalJson({
        ...authorizationFacts,
        reviewInvestigation: reviewInvestigationDescriptor({
          providerCapabilities: [
            {
              providerKind: ReviewExecutionProviderKind.ClaudeCode,
              capabilities: [ReviewInvestigationRolloutCapability.Recording],
            },
          ],
        }),
      }),
    });

    const result = await createAdapter(execute).authorize({
      oidcToken: 'oidc.token',
    });

    expect(result.facts.reviewInvestigation).toBeUndefined();
  });

  it.each(['superseded_no_effect', 'failed_no_effect'])(
    'maps terminal server outcome %s to publication not applied',
    async (terminalOutcome) => {
      const execute = jest.fn().mockResolvedValue({
        status: ReviewPublicationStatusResultStatus.Terminal,
        publicationAttemptId: 'publication-1',
        terminalOutcome,
        canonicalReceiptSetHash: null,
        pollAfterMs: null,
      });

      await expect(
        createAdapter(execute).readPublicationStatus({
          authorization,
          publicationAttemptId: 'publication-1',
          timeoutMs: 1_000,
        })
      ).resolves.toEqual({
        terminal: true,
        outcome: { state: ReviewPublicationState.NotApplied },
      });
    }
  );

  it('rejects an unknown terminal publication outcome', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewPublicationStatusResultStatus.Terminal,
      publicationAttemptId: 'publication-1',
      terminalOutcome: 'future_unknown_outcome',
      canonicalReceiptSetHash: null,
      pollAfterMs: null,
    });

    await expect(
      createAdapter(execute).readPublicationStatus({
        authorization,
        publicationAttemptId: 'publication-1',
        timeoutMs: 1_000,
      })
    ).rejects.toThrow('review_action_v2_publication_outcome_unknown');
  });

  it('treats a supersede target revision mismatch as a benign stale race', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewExecutionSupersede,
        {
          httpStatus: 403,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.Forbidden,
          issues: ['target_revision_mismatch'],
        }
      )
    );

    await expect(
      createAdapter(execute).supersedeExecution({
        authorization,
        idempotencyKey: 'supersede-key',
        execution,
        targetRevisionHash: hash('new-revision'),
      })
    ).resolves.toBeUndefined();
  });

  it('does not acknowledge original-revision cancellation when RR denies its target', async () => {
    const failure = new ReviewActionV2ClientError(
      ReviewActionV2ClientFailureCode.ProtocolError,
      ReviewActionV2OperationId.ReviewExecutionSupersede,
      {
        httpStatus: 403,
        protocolErrorCode: ReviewActionV2ProtocolErrorCode.Forbidden,
        issues: ['target_revision_mismatch'],
      }
    );
    const execute = jest.fn().mockRejectedValue(failure);

    await expect(
      createAdapter(execute).supersedeExecution({
        authorization,
        idempotencyKey: 'cancel-closed-pr-key',
        execution,
        targetRevisionHash: authorization.facts.reviewRevisionHash,
      })
    ).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ReviewExecutionMutationResultStatus.Applied,
    ReviewExecutionMutationResultStatus.Restored,
  ])(
    'requires the original execution in a %s supersede receipt',
    async (status) => {
      const execute = jest.fn().mockResolvedValueOnce({
        status,
        executionId: execution.executionId,
        streamVersion: execution.streamVersion,
      });
      const adapter = createAdapter(execute);
      const input = {
        authorization,
        idempotencyKey: 'cancel-original-execution',
        execution,
        targetRevisionHash: authorization.facts.reviewRevisionHash,
      };
      await expect(adapter.supersedeExecution(input)).resolves.toBeUndefined();
      for (const response of [
        {
          executionId: 'foreign-execution',
          failure: 'review_action_v2_execution_supersede_execution_mismatch',
        },
        {
          executionId: undefined,
          failure: 'review_action_v2_execution_supersede_execution_id_missing',
        },
      ]) {
        execute.mockResolvedValueOnce({
          status,
          executionId: response.executionId,
          streamVersion: execution.streamVersion,
        });
        await expect(adapter.supersedeExecution(input)).rejects.toThrow(
          response.failure
        );
      }
      expect(execute).toHaveBeenCalledTimes(3);
      expect(execute).toHaveBeenLastCalledWith(
        ReviewActionV2OperationId.ReviewExecutionSupersede,
        {
          authorizationToken: authorization.authorizationToken,
          idempotencyKey: input.idempotencyKey,
          executionId: execution.executionId,
          expectedStreamVersion: execution.streamVersion,
          targetRevisionHash: authorization.facts.reviewRevisionHash,
        }
      );
    }
  );

  it('opens and seals a target-bound context gateway session', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce(authorizationResponse())
      .mockResolvedValueOnce({
        status: ReviewContextGatewayOpenResultStatus.Opened,
        sessionId: 'session-1',
        eventChainSeedHash: hash('seed'),
        gatewaySessionSecret: Buffer.alloc(32, 1).toString('base64url'),
        sealCapability: 'seal.capability',
        expiresAt: '2026-07-22T12:05:00.000Z',
      })
      .mockResolvedValueOnce({
        status: ReviewContextGatewaySealResultStatus.Accepted,
        attestationId: 'attestation-1',
        attestationHash: hash('attestation'),
      });
    const adapter = createAdapter(execute);
    await adapter.authorize({ oidcToken: 'oidc.token' });

    const session = await adapter.openGatewaySession({
      invocationLease: baseLease,
      sourceExecutionId: execution.executionId,
      sourceWorkSlotId: workSlot.workSlotId,
      sourceReviewRevisionHash: authorization.facts.reviewRevisionHash,
      checkoutTreeOid: '7'.repeat(40),
      gatewayPolicyVersion: 'context-gateway-v2',
      gatewayBinaryHash: hash('gateway'),
      confinementEvidenceHash: hash('confinement'),
    });
    await expect(
      adapter.sealGatewaySession({
        invocationLease: baseLease,
        session,
        providerSucceeded: true,
        schemaValidated: true,
        fullyConsumed: true,
        actualModel: 'gpt-5.6-sol',
        terminalOutcomeHash: hash('outcome'),
        transcriptCanonicalJson: '{"transcriptVersion":1}',
        transcriptHash: hash('{"transcriptVersion":1}'),
        replayMaterialCanonicalJson: '{"replayMaterialVersion":1}',
        replayMaterialHash: hash('{"replayMaterialVersion":1}'),
      })
    ).resolves.toEqual({
      attestationId: 'attestation-1',
      attestationHash: hash('attestation'),
    });
    expect(execute).toHaveBeenNthCalledWith(
      2,
      ReviewActionV2OperationId.ReviewContextGatewayOpen,
      expect.objectContaining({
        leaseCapability: baseLease.leaseCapability,
        sourceExecutionId: execution.executionId,
      })
    );
    expect(execute).toHaveBeenNthCalledWith(
      3,
      ReviewActionV2OperationId.ReviewContextGatewaySeal,
      expect.objectContaining({
        sessionId: session.sessionId,
        sealCapability: session.sealCapability,
      }),
      { maxAttempts: 5, retryBaseDelayMs: 1_000 }
    );
  });

  it.each([
    ReviewContextGatewaySealResultStatus.Accepted,
    ReviewContextGatewaySealResultStatus.Idempotent,
  ])(
    'terminalizes a failed target-bound context gateway session from %s',
    async (status) => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce(authorizationResponse())
        .mockResolvedValueOnce({
          status,
          attestationId: null,
          attestationHash: null,
        });
      const adapter = createAdapter(execute);
      const session = {
        sessionId: 'session-1',
        eventChainSeedHash: hash('seed'),
        gatewaySessionSecret: Buffer.alloc(32, 1).toString('base64url'),
        sealCapability: 'seal.capability',
        expiresAt: '2026-07-22T12:05:00.000Z',
      };

      await adapter.authorize({ oidcToken: 'oidc.token' });
      await expect(
        adapter.abandonGatewaySession({ invocationLease: baseLease, session })
      ).resolves.toBeUndefined();
      expect(execute).toHaveBeenNthCalledWith(
        2,
        ReviewActionV2OperationId.ReviewContextGatewaySeal,
        expect.objectContaining({
          authorizationToken: authorization.authorizationToken,
          leaseCapability: baseLease.leaseCapability,
          sealCapability: session.sealCapability,
          sessionId: session.sessionId,
          attemptId: baseLease.attemptId,
          sourceLeaseId: baseLease.leaseId,
          fencingToken: baseLease.fencingToken,
          providerSucceeded: false,
          schemaValidated: false,
          fullyConsumed: false,
          transcriptCanonicalJson: '{}',
          replayMaterialCanonicalJson: '{}',
          idempotencyKey: expect.stringMatching(
            /^rr:context-gateway-failed-seal:[a-f0-9]{64}$/u
          ),
        })
      );
    }
  );

  it('rejects a denied target-bound context gateway abandon', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce(authorizationResponse())
      .mockResolvedValueOnce({
        status: ReviewContextGatewaySealResultStatus.Denied,
      });
    const adapter = createAdapter(execute);

    await adapter.authorize({ oidcToken: 'oidc.token' });
    await expect(
      adapter.abandonGatewaySession({
        invocationLease: baseLease,
        session: {
          sessionId: 'session-1',
          eventChainSeedHash: hash('seed'),
          gatewaySessionSecret: Buffer.alloc(32, 1).toString('base64url'),
          sealCapability: 'seal.capability',
          expiresAt: '2026-07-22T12:05:00.000Z',
        },
      })
    ).rejects.toThrow('review_action_v2_context_gateway_failed_seal_denied');
  });

  it('translates context open policy mismatches into a safe actionable code', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce(authorizationResponse())
      .mockRejectedValueOnce(
        new ReviewActionV2ClientError(
          ReviewActionV2ClientFailureCode.ProtocolError,
          ReviewActionV2OperationId.ReviewContextGatewayOpen,
          {
            httpStatus: 412,
            protocolErrorCode:
              ReviewActionV2ProtocolErrorCode.StalePrecondition,
            retryClass: ReviewActionV2RetryClass.Never,
            issues: ['context_gateway_policy_mismatch'],
          }
        )
      );
    const adapter = createAdapter(execute);
    await adapter.authorize({ oidcToken: 'oidc.token' });

    await expect(
      adapter.openGatewaySession({
        invocationLease: baseLease,
        sourceExecutionId: execution.executionId,
        sourceWorkSlotId: workSlot.workSlotId,
        sourceReviewRevisionHash: authorization.facts.reviewRevisionHash,
        checkoutTreeOid: '7'.repeat(40),
        gatewayPolicyVersion: 'context-gateway-v3',
        gatewayBinaryHash: hash('gateway'),
        confinementEvidenceHash: hash('confinement'),
      })
    ).rejects.toMatchObject({
      name: ReviewInvocationConfigurationMismatchError.name,
      message:
        'review_invocation_configuration_mismatch:context_gateway_policy_mismatch',
      reason:
        ReviewInvocationConfigurationMismatchReason.ContextGatewayPolicyMismatch,
    });
  });

  it('keeps unrelated context open preconditions generic', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce(authorizationResponse())
      .mockRejectedValueOnce(
        new ReviewActionV2ClientError(
          ReviewActionV2ClientFailureCode.ProtocolError,
          ReviewActionV2OperationId.ReviewContextGatewayOpen,
          {
            httpStatus: 412,
            protocolErrorCode:
              ReviewActionV2ProtocolErrorCode.StalePrecondition,
            retryClass: ReviewActionV2RetryClass.Never,
            issues: ['unrelated_gateway_precondition'],
          }
        )
      );
    const adapter = createAdapter(execute);
    await adapter.authorize({ oidcToken: 'oidc.token' });

    await expect(
      adapter.openGatewaySession({
        invocationLease: baseLease,
        sourceExecutionId: execution.executionId,
        sourceWorkSlotId: workSlot.workSlotId,
        sourceReviewRevisionHash: authorization.facts.reviewRevisionHash,
        checkoutTreeOid: '7'.repeat(40),
        gatewayPolicyVersion: 'context-gateway-v3',
        gatewayBinaryHash: hash('gateway'),
        confinementEvidenceHash: hash('confinement'),
      })
    ).rejects.toMatchObject({
      name: 'Error',
      message:
        'review_action_v2:review_context_gateway_open:stale_precondition',
    });
  });

  it.each([
    'context_actual_model_mismatch',
    'context_gateway_v4_pagination_incomplete',
  ])(
    'translates context seal protocol failure %s into a safe actionable code',
    async (issue) => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce(authorizationResponse())
        .mockRejectedValueOnce(
          new ReviewActionV2ClientError(
            ReviewActionV2ClientFailureCode.ProtocolError,
            ReviewActionV2OperationId.ReviewContextGatewaySeal,
            {
              httpStatus: 422,
              protocolErrorCode: ReviewActionV2ProtocolErrorCode.InvalidRequest,
              issues: [issue],
            }
          )
        );
      const adapter = createAdapter(execute);
      await adapter.authorize({ oidcToken: 'oidc.token' });

      await expect(
        adapter.sealGatewaySession({
          invocationLease: baseLease,
          session: {
            sessionId: 'session-1',
            eventChainSeedHash: hash('seed'),
            gatewaySessionSecret: Buffer.alloc(32, 1).toString('base64url'),
            sealCapability: 'seal.capability',
            expiresAt: '2026-07-22T12:05:00.000Z',
          },
          providerSucceeded: true,
          schemaValidated: true,
          fullyConsumed: true,
          actualModel: 'gpt-5.6-sol',
          terminalOutcomeHash: hash('outcome'),
          transcriptCanonicalJson: '{"transcriptVersion":1}',
          transcriptHash: hash('{"transcriptVersion":1}'),
          replayMaterialCanonicalJson: '{"replayMaterialVersion":1}',
          replayMaterialHash: hash('{"replayMaterialVersion":1}'),
        })
      ).rejects.toThrow(
        `review_action_v2:review_context_gateway_seal:invalid_request:${issue}`
      );
    }
  );

  it('restores attached V2 evidence only when context, payload and slot identity agree', async () => {
    const context = canonicalJson({ targets: [], version: 1 });
    const payload = canonicalJson({
      normalizedFindings: [],
      normalizedLifecycleRevalidations: [],
      payloadVersion: 2,
    });
    const observationId = 'observation-r01';
    const observationRefId =
      'obsref:' +
      hash(
        canonicalJson({
          executionId: execution.executionId,
          observationId,
          workSlotId: workSlot.workSlotId,
        })
      );
    const result = {
      status: 'accepted',
      observationId,
      observationRefId,
      canonicalContext: context,
      contextHash: hash('rr.related-target-context.v1\0' + context),
      payloadCanonicalJson: payload,
      payloadHash: hash(payload),
      byteCount: Buffer.byteLength(payload),
      findingCount: 0,
      actualModel: 'test-model',
      qualityFlags: [],
      transportAttemptCount: 1,
      eligibilityPolicyVersion: 'eligibility.v1',
    };
    const execute = jest.fn().mockResolvedValue(result);
    const manifest = {
      ...providerManifest,
      manifestCanonicalJson: canonicalJson({
        manifestVersion: 2,
        relatedTargetContextCanonicalJson: context,
      }),
    };
    const observation = await createAdapter(
      execute
    ).readRelatedTargetAttachedObservation({
      authorization,
      execution,
      workSlot,
      planHash: execution.restoredExecution.planHash,
      manifest,
      expectedObservationRefId: observationRefId,
    });
    expect(observation).toMatchObject({
      observationId,
      payloadHash: result.payloadHash,
      relatedTargetContextHash: result.contextHash,
    });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewRelatedTargetEvidenceReadbackV1,
      expect.objectContaining({
        executionId: execution.executionId,
        workSlotId: workSlot.workSlotId,
        manifestCanonicalJson: manifest.manifestCanonicalJson,
      }),
      { maxAttempts: 1 }
    );
    execute.mockResolvedValue({ ...result, contextHash: '0'.repeat(64) });
    await expect(
      createAdapter(execute).readRelatedTargetAttachedObservation({
        authorization,
        execution,
        workSlot,
        planHash: execution.restoredExecution.planHash,
        manifest,
        expectedObservationRefId: observationRefId,
      })
    ).rejects.toThrow('review_related_target_readback_invalid');
  });

  it('parses replay-required evidence and commits its target proof', async () => {
    const payloadCanonicalJson = canonicalJson({ findings: [] });
    const replayPlanCanonicalJson = canonicalJson({ planVersion: 1 });
    const execute = jest
      .fn()
      .mockResolvedValueOnce({
        status: ReviewEvidenceLookupResultStatus.ReplayRequired,
        observationId: 'observation-1',
        payloadCanonicalJson,
        payloadHash: hash(payloadCanonicalJson),
        byteCount: Buffer.byteLength(payloadCanonicalJson),
        findingCount: 0,
        actualModel: 'gpt-5.6-sol',
        qualityFlags: [],
        transportAttemptCount: 1,
        eligibilityPolicyVersion: 't2-v1',
        contextDependencyAttestationId: 'attestation-1',
        contextDependencyAttestationHash: hash('attestation'),
        contextReplayCapability: 'replay.capability',
        contextReplayPlanCanonicalJson: replayPlanCanonicalJson,
        contextReplayPlanHash: hash(replayPlanCanonicalJson),
      })
      .mockResolvedValueOnce({
        status: ReviewContextReplayCommitResultStatus.Accepted,
        replayProofId: 'proof-1',
        replayProofHash: hash('proof'),
        attachmentCapability: 'attachment.capability',
      });
    const adapter = createAdapter(execute);
    const candidate = await adapter.lookupEvidence({
      authorization,
      execution,
      workSlot,
      planHash: execution.restoredExecution.planHash,
      manifest: providerManifest,
    });
    expect(candidate).toMatchObject({
      kind: ReviewEvidenceLookupKind.ReplayRequired,
      attestationId: 'attestation-1',
      replayPlanHash: hash(replayPlanCanonicalJson),
    });
    if (candidate.kind !== ReviewEvidenceLookupKind.ReplayRequired) {
      throw new Error('expected replay candidate');
    }

    await expect(
      adapter.commitContextReplay({
        authorization,
        execution,
        workSlot,
        candidate,
        result: {
          targetCheckoutTreeOid: '8'.repeat(40),
          replayResultCanonicalJson: '{"manifestVersion":2}',
          replayResultHash: hash('{"manifestVersion":2}'),
        },
      })
    ).resolves.toEqual({
      attachmentCapability: 'attachment.capability',
    });
  });

  it('uses the generated execution version needed by finalize', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewExecutionStartResultStatus.Admitted,
      executionId: 'execution-1',
      generation: '1',
      streamVersion: '1',
      executionVersion: '2',
      executionCanonicalJson: canonicalExecution({ version: '2' }),
    });
    const adapter = createAdapter(execute);

    await expect(adapter.startExecution(startInput)).resolves.toEqual(
      expect.objectContaining({
        executionId: 'execution-1',
        generation: '1',
        streamVersion: '1',
        executionVersion: '2',
        restoredExecution: expect.objectContaining({
          planHash: startInput.planHash,
          workSlots: [expect.objectContaining({ workSlotId: 'slot-1' })],
        }),
      })
    );
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewExecutionStart,
      expect.objectContaining({
        assignmentManifestCanonicalJson:
          startInput.assignmentManifestCanonicalJson,
        assignmentManifestHash: startInput.assignmentManifestHash,
      })
    );
  });

  it('terminalizes a work slot with the exact generation and reason pair', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewExecutionMutationResultStatus.Applied,
      executionId: execution.executionId,
      workSlotId: workSlot.workSlotId,
      streamVersion: '3',
    });

    await expect(
      createAdapter(execute).terminalizeWorkSlot({
        authorization,
        idempotencyKey: 'idem:terminalize:1',
        execution,
        reviewRevisionHash: execution.restoredExecution.reviewRevisionHash,
        workSlotId: workSlot.workSlotId,
        terminal: {
          terminalState: 'exhausted',
          reasonCode: 'attempt_budget_exhausted',
        },
      })
    ).resolves.toEqual({ streamVersion: '3' });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewExecutionWorkSlotTerminalize,
      expect.objectContaining({
        executionId: execution.executionId,
        generation: execution.generation,
        workSlotId: workSlot.workSlotId,
        terminalState: 'exhausted',
        reasonCode: 'attempt_budget_exhausted',
      })
    );
  });

  it('consumes a lookup hit payload and its attachment capability', async () => {
    const payloadCanonicalJson = canonicalJson({ findings: [] });
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceLookupResultStatus.Hit,
      observationId: 'observation-1',
      payloadCanonicalJson,
      payloadHash: hash(payloadCanonicalJson),
      byteCount: Buffer.byteLength(payloadCanonicalJson),
      findingCount: 0,
      actualModel: 'gpt-test',
      qualityFlags: [],
      transportAttemptCount: 1,
      attachmentCapability: 'attachment.capability',
      attachmentKind: 'exact_revision_reuse',
      reuseSafetyDecisionHash: hash('reuse-safety'),
      eligibilityPolicyVersion: 't0-v1',
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.lookupEvidence({
        authorization,
        execution,
        workSlot,
        planHash: '2'.repeat(64),
        manifest: {
          manifestCanonicalJson: '{"fixture":true}',
          manifestKey: '3'.repeat(64),
          providerInvocationKey: '4'.repeat(64),
          providerVoteIdentityHash: workSlot.providerVoteIdentityHash,
        },
      })
    ).resolves.toEqual(
      expect.objectContaining({
        kind: ReviewEvidenceLookupKind.Hit,
        attachment: expect.objectContaining({
          kind: 'exact_revision_reuse',
          capability: 'attachment.capability',
        }),
        observation: expect.objectContaining({
          payloadCanonicalJson,
          payloadHash: hash(payloadCanonicalJson),
        }),
      })
    );
  });

  it('logs only bounded evidence lookup identities and denial reasons', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceLookupResultStatus.Miss,
      denialReasons: ['manifest_mismatch'],
    });
    const infoSpy = jest
      .spyOn(logger, 'info')
      .mockImplementation(() => undefined);

    try {
      await expect(
        createAdapter(execute).lookupEvidence({
          authorization,
          execution,
          workSlot,
          planHash: execution.restoredExecution.planHash,
          manifest: providerManifest,
        })
      ).resolves.toEqual({ kind: ReviewEvidenceLookupKind.Miss });

      expect(infoSpy).toHaveBeenCalledWith(
        `Review evidence lookup: status=miss, manifest=${providerManifest.manifestKey.slice(
          0,
          12
        )}, invocation=${providerManifest.providerInvocationKey.slice(
          0,
          12
        )}, reasons=manifest_mismatch`
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('turns a fenced same-execution shadow into adoptable evidence', async () => {
    const payloadCanonicalJson = canonicalJson({ findings: [] });
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceLookupResultStatus.Shadow,
      observationId: 'observation-1',
      payloadCanonicalJson,
      payloadHash: hash(payloadCanonicalJson),
      byteCount: Buffer.byteLength(payloadCanonicalJson),
      findingCount: 0,
      actualModel: 'gpt-test',
      qualityFlags: [],
      transportAttemptCount: 1,
      attachmentCapability: null,
      attachmentKind: null,
      reuseSafetyDecisionHash: null,
      eligibilityPolicyVersion: 't0-v1',
      sourceLeaseId: baseLease.leaseId,
      sourceFencingToken: baseLease.fencingToken,
      sourceOwnerIdHash: hash('owner'),
    });

    await expect(
      createAdapter(execute).lookupEvidence({
        authorization,
        execution,
        workSlot,
        planHash: execution.restoredExecution.planHash,
        manifest: providerManifest,
      })
    ).resolves.toMatchObject({
      kind: ReviewEvidenceLookupKind.Hit,
      attachment: {
        kind: 'same_execution',
        sourceLeaseId: baseLease.leaseId,
        sourceFencingToken: baseLease.fencingToken,
        sourceOwnerIdHash: hash('owner'),
      },
    });
  });

  it('rejects a partial same-execution adoption source tuple', async () => {
    const payloadCanonicalJson = canonicalJson({ findings: [] });
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceLookupResultStatus.Shadow,
      observationId: 'observation-1',
      payloadCanonicalJson,
      payloadHash: hash(payloadCanonicalJson),
      byteCount: Buffer.byteLength(payloadCanonicalJson),
      findingCount: 0,
      actualModel: 'gpt-test',
      qualityFlags: [],
      transportAttemptCount: 1,
      eligibilityPolicyVersion: 't0-v1',
      sourceLeaseId: baseLease.leaseId,
      sourceFencingToken: null,
      sourceOwnerIdHash: hash('owner'),
    });

    await expect(
      createAdapter(execute).lookupEvidence({
        authorization,
        execution,
        workSlot,
        planHash: execution.restoredExecution.planHash,
        manifest: providerManifest,
      })
    ).rejects.toThrow('review_action_v2_source_fencing_token_missing');
  });

  it.each([
    ReviewActionV2OperationId.ReviewSnapshotRestore,
    ReviewActionV2OperationId.ReviewExecutionRestore,
    ReviewActionV2OperationId.ReviewExecutionStart,
  ])(
    'preserves closed client errors for %s without arbitrary diagnostics',
    async (operation) => {
      const original = new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.InvalidResponse,
        operation,
        { issues: ['private-sentinel-MUST-NOT-APPEAR'] }
      );
      const execute = jest.fn().mockRejectedValue(original);
      const adapter = createAdapter(execute);
      const call =
        operation === ReviewActionV2OperationId.ReviewSnapshotRestore
          ? adapter.restoreSnapshot({
              authorization,
              reviewRevisionHash: startInput.reviewRevisionHash,
            })
          : operation === ReviewActionV2OperationId.ReviewExecutionRestore
            ? adapter.restoreExecution({
                authorization,
                reviewRevisionHash: startInput.reviewRevisionHash,
              })
            : adapter.startExecution(startInput);
      await expect(call).rejects.toMatchObject({
        message: `review_action_v2:${operation}:invalid_response`,
        cause: original,
      });
    }
  );

  it('retains authenticated resolution history without a comparison baseline and clears it on unavailable reads', async () => {
    const history = [
      {
        targetId: 'target',
        threadId: 'thread',
        parentCommentId: 'parent',
        parentCreatedAt: '2026-10-25T00:00:00.000Z',
        parentBodyHash: 'a'.repeat(64),
        history: {
          threadId: 'thread',
          version: 1,
          historyCut: null,
          confirmed: null,
          pending: [],
        },
      },
    ];
    const execute = jest.fn().mockResolvedValue({
      status: 'found',
      restoreMode: 'comparison_baseline.v1',
      payloadCanonicalJson: JSON.stringify({
        comparisonVersion: 2,
        baseline: null,
        resolutionHistory: history,
      }),
    });
    const adapter = createAdapter(execute);
    const input = {
      authorization,
      reviewRevisionHash: startInput.reviewRevisionHash,
    };
    expect(await adapter.restoreComparisonBaseline(input)).toBeNull();
    expect(adapter.readCapturedResolutionHistory()).toEqual(history);
    execute.mockResolvedValueOnce({ status: 'not_found' });
    expect(await adapter.restoreComparisonBaseline(input)).toBeNull();
    expect(adapter.readCapturedResolutionHistory()).toBeNull();
  });

  it('reads an explicit empty comparison baseline without changing exact snapshot restore', async () => {
    const baseline = {
      schemaVersion: 'comparison_baseline.v1',
      appliedResolutions: [],
      sourceReviewedHeadSha: '1'.repeat(40),
      sourceReviewRevisionHash: 'b'.repeat(64),
      sourceExecutionGeneration: '1',
      snapshotVersion: 1,
      projectionPolicyVersion: 'review-projection-policy.v5-t0',
      projectionEnvelopeVersion: 'review_projection.v1',
      priorLineageHints: [],
    };
    const execute = jest.fn().mockResolvedValue({
      status: 'found',
      restoreMode: 'comparison_baseline.v1',
      snapshotVersion: 1,
      sourceExecutionGeneration: '1',
      payloadCanonicalJson: JSON.stringify(baseline),
    });
    const adapter = createAdapter(execute);
    const input = {
      authorization,
      reviewRevisionHash: startInput.reviewRevisionHash,
    };
    expect(await adapter.restoreComparisonBaseline(input)).toEqual(baseline);
    expect(execute).toHaveBeenLastCalledWith(
      ReviewActionV2OperationId.ReviewSnapshotRestore,
      {
        authorizationToken: authorization.authorizationToken,
        reviewRevisionHash: startInput.reviewRevisionHash,
        purpose: 'comparison_baseline.v1',
      }
    );
    await adapter.restoreSnapshot(input);
    expect(execute.mock.calls[1][1]).not.toHaveProperty('purpose');
    execute.mockResolvedValueOnce({
      status: 'found',
      restoreMode: 'exact_projection',
      payloadCanonicalJson: JSON.stringify(baseline),
    });
    expect(await adapter.restoreComparisonBaseline(input)).toBeNull();
    execute.mockResolvedValueOnce({
      status: 'found',
      restoreMode: 'comparison_baseline.v1',
      snapshotVersion: 2,
      sourceExecutionGeneration: '1',
      payloadCanonicalJson: JSON.stringify(baseline),
    });
    expect(await adapter.restoreComparisonBaseline(input)).toBeNull();
  });

  it('parses an original unattached hint outside the immutable plan bytes', async () => {
    const f = unattachedRestoreWireFixture();
    const execute = jest.fn().mockResolvedValue(f.response(f.raw));
    const restored = await createAdapter(execute).restoreExecution({
      authorization,
      reviewRevisionHash: startInput.reviewRevisionHash,
    });
    expect(restored?.persistedPlan?.unattachedAcceptedManifests).toEqual([
      f.hint,
    ]);
    expect(restored?.planHash).toBe(f.raw.planHash);
    expect(restored?.persistedPlan?.assignmentManifestCanonicalJson).toBeNull();
    expect(restored?.persistedPlan?.acceptedManifests).toEqual([]);
    expect(restored?.workSlots[0]).toMatchObject({
      state: RestoredReviewWorkSlotState.Exhausted,
      activeLeaseId: null,
      acceptedObservationRefId: null,
    });
  });

  it('rejects malformed and ineligible unattached source hints', async () => {
    const f = unattachedRestoreWireFixture();
    const withHint = (hint: unknown) => ({
      ...f.raw,
      persistedPlan: {
        ...f.raw.persistedPlan,
        unattachedAcceptedManifests: [hint],
      },
    });
    const invalid = [
      withHint({ ...f.hint, extra: true }),
      withHint({ ...f.hint, workSlotId: 'foreign-slot' }),
      withHint({ ...f.hint, sourceFencingToken: '-1' }),
      withHint({ ...f.hint, sourceOwnerIdHash: 'invalid' }),
      withHint({ ...f.hint, providerVoteIdentityHash: 'f'.repeat(64) }),
      withHint({ ...f.hint, manifestCanonicalJson: '{invalid' }),
      {
        ...f.raw,
        persistedPlan: {
          ...f.raw.persistedPlan,
          workSlots: [{ ...workSlot, attemptBudget: 2, nextAttemptOrdinal: 2 }],
        },
      },
      {
        ...f.raw,
        persistedPlan: {
          ...f.raw.persistedPlan,
          workSlots: [{ ...workSlot, nextAttemptOrdinal: 1 }],
        },
      },
      { ...f.raw, unattachedAcceptedManifests: [f.hint] },
    ];
    const execute = jest.fn();
    const adapter = createAdapter(execute);
    for (const raw of invalid) {
      execute.mockResolvedValueOnce(f.response(raw));
      await expect(
        adapter.restoreExecution({
          authorization,
          reviewRevisionHash: startInput.reviewRevisionHash,
        })
      ).rejects.toThrow();
    }
    expect(execute).toHaveBeenCalledTimes(invalid.length);
  });

  it('rejects duplicate unattached hints within the restored slot count', async () => {
    const f = unattachedRestoreWireFixture();
    const raw = {
      ...f.raw,
      workSlots: [
        ...f.raw.workSlots,
        { ...f.raw.workSlots[0]!, workSlotId: 'second-slot' },
      ],
      persistedPlan: {
        ...f.raw.persistedPlan,
        workSlots: [
          ...f.raw.persistedPlan.workSlots,
          { ...f.raw.persistedPlan.workSlots[0]!, workSlotId: 'second-slot' },
        ],
      },
    };
    const execute = jest.fn().mockResolvedValueOnce(f.response(raw));
    const adapter = createAdapter(execute);
    const input = {
      authorization,
      reviewRevisionHash: startInput.reviewRevisionHash,
    };
    const restored = await adapter.restoreExecution(input);
    expect(restored?.persistedPlan?.unattachedAcceptedManifests).toEqual([
      f.hint,
    ]);
    execute.mockResolvedValueOnce(
      f.response({
        ...raw,
        persistedPlan: {
          ...raw.persistedPlan,
          unattachedAcceptedManifests: [f.hint, f.hint],
        },
      })
    );
    await expect(adapter.restoreExecution(input)).rejects.toThrow(
      'review_restore_unattached_manifest_scope_mismatch'
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('restores original accepted manifests only for their exact satisfied slots', async () => {
    const raw = JSON.parse(canonicalExecution());
    raw.workSlots[0].state = RestoredReviewWorkSlotState.Satisfied;
    raw.workSlots[0].acceptedObservationRefId = `obsref:${'a'.repeat(64)}`;
    const manifest = { workSlotId: workSlot.workSlotId, ...providerManifest };
    raw.persistedPlan = {
      planHash: startInput.planHash,
      assignmentManifestVersion: null,
      assignmentManifestCanonicalJson: null,
      assignmentManifestHash: null,
      workSlots: [workSlot],
      artifact: null,
      acceptedManifests: [manifest],
    };
    const response = {
      status: ReviewExecutionRestoreResultStatus.Found,
      executionId: 'execution-1',
      generation: '1',
      streamVersion: '1',
      executionState: RestoredReviewExecutionState.Running,
      executionCanonicalJson: canonicalJson(raw),
    };
    const execute = jest.fn().mockResolvedValue(response);
    const adapter = createAdapter(execute);
    expect(
      (
        await adapter.restoreExecution({
          authorization,
          reviewRevisionHash: startInput.reviewRevisionHash,
        })
      )?.persistedPlan?.acceptedManifests
    ).toEqual([manifest]);
    raw.persistedPlan.acceptedManifests[0] = {
      ...manifest,
      workSlotId: 'other-slot',
    };
    execute.mockResolvedValueOnce({
      ...response,
      executionCanonicalJson: canonicalJson(raw),
    });
    await expect(
      adapter.restoreExecution({
        authorization,
        reviewRevisionHash: startInput.reviewRevisionHash,
      })
    ).rejects.toThrow('restore_accepted_manifest_scope_mismatch');
  });

  it('rejects malformed nested persisted manifests with a safe semantic error', async () => {
    const execute = jest.fn();
    const adapter = createAdapter(execute);
    const restore = (
      json: string,
      version = 1,
      manifestHash = hash(`rr.review-assignment-manifest.v${version}\0${json}`)
    ) => {
      const raw = JSON.parse(canonicalExecution());
      raw.persistedPlan = {
        planHash: startInput.planHash,
        assignmentManifestVersion: version,
        assignmentManifestCanonicalJson: json,
        assignmentManifestHash: manifestHash,
        workSlots: [workSlot],
        artifact: null,
      };
      execute.mockResolvedValueOnce({
        status: ReviewExecutionRestoreResultStatus.Found,
        executionId: 'execution-1',
        generation: '1',
        streamVersion: '1',
        executionState: RestoredReviewExecutionState.Running,
        executionCanonicalJson: canonicalJson(raw),
      });
      return adapter.restoreExecution({
        authorization,
        reviewRevisionHash: startInput.reviewRevisionHash,
      });
    };
    await expect(restore('{"manifestVersion":1}')).resolves.toMatchObject({
      persistedPlan: { assignmentManifestVersion: 1 },
    });
    for (const [json, version, manifestHash] of [
      ['{"manifestVersion":1,"private":"RAW_UNTRUSTED_PAYLOAD', 1, undefined],
      ['null', 1, undefined],
      ['[]', 1, undefined],
      ['{"manifestVersion":3}', 3, undefined],
      ['{"manifestVersion":1}', 1, '0'.repeat(64)],
    ] as const) {
      const error = await restore(json, version, manifestHash).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'review_action_v2_persisted_manifest_invalid'
      );
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain('RAW_UNTRUSTED_PAYLOAD');
    }
  });

  it('restores a bounded exact-revision execution instead of dropping it', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewExecutionRestoreResultStatus.Found,
      executionId: 'execution-1',
      generation: '1',
      streamVersion: '1',
      executionState: RestoredReviewExecutionState.Running,
      executionCanonicalJson: canonicalExecution(),
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.restoreExecution({
        authorization,
        reviewRevisionHash: startInput.reviewRevisionHash,
      })
    ).resolves.toMatchObject({
      executionId: 'execution-1',
      reviewRevisionHash: startInput.reviewRevisionHash,
      planHash: startInput.planHash,
    });
  });

  it('rejects restored slot and observation identity drift', async () => {
    const malformed = JSON.parse(canonicalExecution()) as Record<
      string,
      unknown
    >;
    malformed.workSlots = [
      {
        acceptedObservationRefId: 'observation-1',
        activeLeaseId: null,
        providerVoteIdentityHash: workSlot.providerVoteIdentityHash,
        required: true,
        state: RestoredReviewWorkSlotState.Satisfied,
        workSlotId: workSlot.workSlotId,
      },
    ];
    const execute = jest.fn().mockResolvedValue({
      status: ReviewExecutionStartResultStatus.Restored,
      executionId: 'execution-1',
      generation: '1',
      streamVersion: '2',
      executionVersion: '1',
      executionCanonicalJson: canonicalJson(malformed),
    });

    await expect(
      createAdapter(execute).startExecution(startInput)
    ).rejects.toThrow('review_action_v2_restored_work_slot_state_invalid');
  });

  it('maps an acquired invocation lease to a typed acquire outcome', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Acquired,
      leaseId: baseLease.leaseId,
      attemptId: baseLease.attemptId,
      fencingToken: baseLease.fencingToken,
      expiresAt: baseLease.expiresAt,
      resultReportUntil: baseLease.resultReportUntil,
      leaseCapability: baseLease.leaseCapability,
    });

    await expect(
      createAdapter(execute).acquireInvocationLease(leaseAcquireInput())
    ).resolves.toEqual({
      status: ReviewInvocationLeaseAcquireOutcomeStatus.Acquired,
      lease: baseLease,
    });
  });

  it('forwards the related-target admission preimage and exact rule bytes', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue({ status: ReviewInvocationLeaseResultStatus.Busy });
    await createAdapter(execute).acquireInvocationLease({
      ...leaseAcquireInput(),
      relatedTargetAdmission: {
        semanticPreimage: '{"contract":"ocr-semantic-identity.v1"}',
        ruleText: '{"rules":[]}',
      },
    });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewInvocationLeaseAcquire,
      expect.objectContaining({
        relatedTargetSemanticPreimage:
          '{"contract":"ocr-semantic-identity.v1"}',
        relatedTargetRuleText: '{"rules":[]}',
      })
    );
  });

  it('maps atomic input_stale rejection separately from attempts and lifecycle failure', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Rejected,
      rejectionReason: 'input_stale',
    });
    await expect(
      createAdapter(execute).acquireInvocationLease(leaseAcquireInput())
    ).resolves.toEqual({
      status: ReviewInvocationLeaseAcquireOutcomeStatus.InputStale,
    });
  });

  it('maps an exhausted invocation budget rejection without throwing', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Rejected,
      rejectionReason: 'attempt_budget_exhausted',
    });

    await expect(
      createAdapter(execute).acquireInvocationLease(leaseAcquireInput())
    ).resolves.toEqual({
      status: ReviewInvocationLeaseAcquireOutcomeStatus.AttemptBudgetExhausted,
    });
  });

  it.each([ReviewTaskKind.FindingDiscovery, ReviewTaskKind.PrDescription])(
    'does not execute joined description leases while preserving ordinary joins (%s)',
    async (taskKind) => {
      const execute = jest.fn().mockResolvedValue({
        status: ReviewInvocationLeaseResultStatus.Restored,
        ...baseLease,
      });
      const input = leaseAcquireInput();
      const result = await createAdapter(execute).acquireInvocationLease({
        ...input,
        workSlot: { ...input.workSlot, taskKind },
      });
      expect(result).toEqual(
        taskKind === ReviewTaskKind.PrDescription
          ? { status: ReviewInvocationLeaseAcquireOutcomeStatus.NotRunnable }
          : {
              status: ReviewInvocationLeaseAcquireOutcomeStatus.Acquired,
              lease: baseLease,
            }
      );
    }
  );

  it('fails closed on an ambiguous invocation lease rejection', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Rejected,
      rejectionReason: 'idempotency_conflict',
    });

    await expect(
      createAdapter(execute).acquireInvocationLease(leaseAcquireInput())
    ).rejects.toThrow('review_action_v2_lease_rejected:idempotency_conflict');
  });

  it('preserves the lease identity and accepts the rotated capability', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Applied,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: '2026-07-22T12:11:00.000Z',
      leaseCapability: 'lease.capability.renewed',
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:1',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-1',
      })
    ).resolves.toEqual({
      ...baseLease,
      leaseCapability: 'lease.capability.renewed',
      expiresAt: '2026-07-22T12:11:00.000Z',
    });
  });

  it('accepts an idempotent renewal at the fixed lease ceiling', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Restored,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: baseLease.expiresAt,
      leaseCapability: baseLease.leaseCapability,
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:ceiling',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-ceiling',
      })
    ).resolves.toEqual({
      ...baseLease,
      renewalCeilingReached: true,
    });
  });

  it('recovers a lost renewal acknowledgement that advanced the lease', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Restored,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: '2026-07-22T12:11:00.000Z',
      leaseCapability: 'lease.capability.recovered',
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:recovered',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-recovered',
      })
    ).resolves.toEqual({
      ...baseLease,
      leaseCapability: 'lease.capability.recovered',
      expiresAt: '2026-07-22T12:11:00.000Z',
      renewalCeilingReached: false,
    });
  });

  it('rejects an acquire response on the renewal operation', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Acquired,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: '2026-07-22T12:11:00.000Z',
      leaseCapability: 'lease.capability.renewed',
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:acquired',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-acquired',
      })
    ).rejects.toThrow('review_action_v2_lease_renew_acquired');
  });

  it('requires a rotated capability when renewal is applied', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Applied,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: '2026-07-22T12:11:00.000Z',
      leaseCapability: baseLease.leaseCapability,
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:not-rotated',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-not-rotated',
      })
    ).rejects.toThrow('review_action_v2_lease_renewal_drift');
  });

  it('rejects renewal without a replacement capability', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Applied,
      leaseId: baseLease.leaseId,
      fencingToken: baseLease.fencingToken,
      expiresAt: '2026-07-22T12:11:00.000Z',
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:1',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-1',
      })
    ).rejects.toThrow('review_action_v2_lease_renew_capability_missing');
  });

  it('rejects a changed fencing term as takeover, not renewal', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewInvocationLeaseResultStatus.Applied,
      leaseId: baseLease.leaseId,
      fencingToken: '2',
      expiresAt: '2026-07-22T12:11:00.000Z',
      leaseCapability: 'lease.capability.renewed',
    });

    await expect(
      createAdapter(execute).renewInvocationLease({
        idempotencyKey: 'idem:renew:1',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        renewRequestId: 'renew-1',
      })
    ).rejects.toThrow('review_action_v2_lease_renewal_drift');
  });

  it('treats an omitted historicalOnly flag on a fresh commit as current', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceCommitResultStatus.Accepted,
      observationId: 'observation-1',
      eligibilityPolicyVersion: 't0-v1',
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.commitEvidence({
        authorization,
        idempotencyKey: 'idem:commit:1',
        lease: {
          leaseId: 'lease-1',
          attemptId: 'attempt-1',
          leaseCapability: 'lease.capability',
          fencingToken: '1',
          expiresAt: '2026-07-22T12:10:00.000Z',
          resultReportUntil: '2026-07-22T12:20:00.000Z',
          renewalCeilingReached: false,
        },
        ownerIdHash: '7'.repeat(64),
        observation: {
          payloadCanonicalJson: '{"findings":[]}',
          payloadHash: hash('{"findings":[]}'),
          byteCount: 15,
          findingCount: 0,
          actualModel: 'gpt-test',
          qualityFlags: [],
          transportAttemptCount: 1,
          schemaValidated: true,
          fullyConsumed: true,
        },
      })
    ).resolves.toMatchObject({ historicalOnly: false });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewEvidenceCommit,
      expect.objectContaining({
        completionStatus: 'success',
        contextDependencyAttestationId: null,
        contextDependencyAttestationHash: null,
      })
    );
  });

  it('forwards the related-target evidence matrix with its bound context hash', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceCommitResultStatus.Accepted,
      observationId: 'observation-1',
      eligibilityPolicyVersion: 't0-v1',
    });
    const matrix = [
      {
        findingIndex: 0,
        targetId: 'rrt_0123456789abcdef',
        verdict: 'same' as const,
      },
    ];
    await createAdapter(execute).commitEvidence({
      authorization,
      idempotencyKey: 'idem:commit:r01',
      lease: baseLease,
      ownerIdHash: hash('owner'),
      observation: {
        payloadCanonicalJson: '{"findings":[]}',
        payloadHash: hash('{"findings":[]}'),
        byteCount: 15,
        findingCount: 1,
        actualModel: 'gpt-test',
        qualityFlags: [],
        transportAttemptCount: 1,
        schemaValidated: true,
        fullyConsumed: true,
        relatedTargetContextHash: hash('context'),
        relatedTargetComparisons: matrix,
      },
    });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewEvidenceCommit,
      expect.objectContaining({
        relatedTargetContextHash: hash('context'),
        relatedTargetComparisons: matrix,
      })
    );
  });

  it('commits the context attestation identity as an exact pair', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewEvidenceCommitResultStatus.Accepted,
      observationId: 'observation-1',
      eligibilityPolicyVersion: 't0-v1',
    });
    const attestationId = 'attestation-1';
    const attestationHash = hash('attestation');

    await createAdapter(execute).commitEvidence({
      authorization,
      idempotencyKey: 'idem:commit:attested',
      lease: baseLease,
      ownerIdHash: hash('owner'),
      observation: {
        payloadCanonicalJson: '{"findings":[]}',
        payloadHash: hash('{"findings":[]}'),
        byteCount: 15,
        findingCount: 0,
        actualModel: 'gpt-test',
        qualityFlags: [],
        transportAttemptCount: 1,
        schemaValidated: true,
        fullyConsumed: true,
        contextDependencyAttestationId: attestationId,
        contextDependencyAttestationHash: attestationHash,
      },
    });

    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewEvidenceCommit,
      expect.objectContaining({
        contextDependencyAttestationId: attestationId,
        contextDependencyAttestationHash: attestationHash,
      })
    );
  });

  it('translates evidence protocol failures into safe actionable codes', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewEvidenceCommit,
        {
          httpStatus: 422,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.InvalidRequest,
          issues: ['payload_hash_mismatch'],
        }
      )
    );

    await expect(
      createAdapter(execute).commitEvidence({
        authorization,
        idempotencyKey: 'idem:commit:diagnostic',
        lease: baseLease,
        ownerIdHash: hash('owner'),
        observation: {
          payloadCanonicalJson: '{"findings":[]}',
          payloadHash: hash('{"findings":[]}'),
          byteCount: 15,
          findingCount: 0,
          actualModel: 'gpt-test',
          qualityFlags: [],
          transportAttemptCount: 1,
          schemaValidated: true,
          fullyConsumed: true,
        },
      })
    ).rejects.toThrow(
      'review_action_v2:review_evidence_commit:invalid_request:payload_hash_mismatch'
    );
  });

  it.each([
    [
      'investigation_certificate_reference_invalid',
      ReviewEvidenceCommitRejectionReason.InvestigationCertificateReferenceInvalid,
    ],
    ['future_server_reason', ReviewEvidenceCommitRejectionReason.Unknown],
    [null, ReviewEvidenceCommitRejectionReason.Unknown],
  ])(
    'preserves a bounded evidence rejection reason for %s',
    async (rejectionReason, expectedReason) => {
      const execute = jest.fn().mockResolvedValue({
        status: ReviewEvidenceCommitResultStatus.Rejected,
        observationId: null,
        eligibilityPolicyVersion: null,
        historicalOnly: false,
        rejectionReason,
      });

      await expect(
        createAdapter(execute).commitEvidence({
          authorization,
          idempotencyKey: 'idem:commit:rejected',
          lease: baseLease,
          ownerIdHash: hash('owner'),
          observation: {
            payloadCanonicalJson: '{"findings":[]}',
            payloadHash: hash('{"findings":[]}'),
            byteCount: 15,
            findingCount: 0,
            actualModel: 'gpt-test',
            qualityFlags: [],
            transportAttemptCount: 1,
            schemaValidated: true,
            fullyConsumed: true,
          },
        })
      ).rejects.toEqual(
        expect.objectContaining<Partial<ReviewEvidenceCommitRejectedError>>({
          name: 'ReviewEvidenceCommitRejectedError',
          reason: expectedReason,
          message: `review_evidence_commit_rejected:${expectedReason}`,
        })
      );
    }
  );

  it('translates finalize protocol failures into safe actionable codes', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewExecutionFinalize,
        {
          httpStatus: 422,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.InvariantViolation,
          issues: ['artifact_hash_mismatch'],
        }
      )
    );
    const projectionEnvelopeCanonicalJson = '{"findings":[]}';

    await expect(
      createAdapter(execute).finalizeExecution({
        authorization,
        idempotencyKey: 'idem:finalize:diagnostic',
        execution,
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson,
          projectionHash: hash(projectionEnvelopeCanonicalJson),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
        allowPartial: false,
      })
    ).rejects.toThrow(
      'review_action_v2:review_execution_finalize:invariant_violation:artifact_hash_mismatch'
    );
  });

  it('translates publication request failures into safe actionable codes', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 403,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.Forbidden,
          issues: ['publication_permit_authority_mismatch'],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:diagnostic',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).rejects.toThrow(
      'review_action_v2:review_publication_request:forbidden:publication_permit_authority_mismatch'
    );
  });

  it('maps publication request conflicts to a typed non-applied outcome', async () => {
    const execute = jest.fn().mockResolvedValue({
      status: ReviewPublicationRequestResultStatus.Conflict,
      publicationAttemptId: null,
      publicationState: null,
      pollAfterMs: null,
    });

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:conflict',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).resolves.toEqual({
      status: ReviewPublicationRequestOutcomeStatus.Conflict,
    });
  });

  it('fails ambiguous publication request protocol errors instead of masking them as non-applied', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 409,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.AmbiguousOutcome,
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:ambiguous',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).rejects.toThrow(
      'review_action_v2:review_publication_request:ambiguous_outcome'
    );
  });

  it('does not expose unrecognized publication request issue values', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 403,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.Forbidden,
          issues: ['refresh_token:credentialshapedvalue'],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:safe-diagnostic',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).rejects.toThrow('review_action_v2:review_publication_request:forbidden');
  });

  it('maps known unavailable publication facts to a typed outcome', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 429,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.CapacityLimited,
          retryClass: ReviewActionV2RetryClass.SameRequest,
          issues: [
            'publication_facts_unavailable',
            'publication_fact_unavailable:lifecycle',
            'publication_fact_unavailable:safety',
            'publication_fact_unavailable:lifecycle',
          ],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:facts-unavailable',
        publicationPermit: 'publication-permit',
        projection: publicationProjection(),
      })
    ).resolves.toEqual({
      status: ReviewPublicationRequestOutcomeStatus.FactsUnavailable,
      unavailableFacts: [
        ReviewPublicationUnavailableFact.Lifecycle,
        ReviewPublicationUnavailableFact.Safety,
      ],
    });
  });

  it('withholds unknown unavailable publication facts from typed output', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 429,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.CapacityLimited,
          retryClass: ReviewActionV2RetryClass.SameRequest,
          issues: [
            'publication_facts_unavailable',
            'publication_fact_unavailable:future_credential_fact',
          ],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:unknown-fact',
        publicationPermit: 'publication-permit',
        projection: publicationProjection(),
      })
    ).rejects.toThrow(
      'review_action_v2:review_publication_request:capacity_limited'
    );
  });

  it('maps safe publication stale gate reasons to a typed stale outcome', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 412,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.StalePrecondition,
          issues: ['lifecycle_not_current'],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:lifecycle-stale',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).resolves.toEqual({
      status: ReviewPublicationRequestOutcomeStatus.Stale,
      reason: 'lifecycle_not_current',
    });
  });

  it('maps granular publication lifecycle mismatch reasons to typed stale outcomes', async () => {
    const execute = jest.fn().mockRejectedValue(
      new ReviewActionV2ClientError(
        ReviewActionV2ClientFailureCode.ProtocolError,
        ReviewActionV2OperationId.ReviewPublicationRequest,
        {
          httpStatus: 412,
          protocolErrorCode: ReviewActionV2ProtocolErrorCode.StalePrecondition,
          issues: ['lifecycle_hash_mismatch'],
        }
      )
    );

    await expect(
      createAdapter(execute).requestPublication({
        authorization,
        idempotencyKey: 'idem:publication:lifecycle-hash-stale',
        publicationPermit: 'publication-permit',
        projection: {
          artifactId: 'artifact-1',
          artifactHash: hash('artifact'),
          projectionEnvelopeVersion: 1,
          projectionEnvelopeCanonicalJson: '{"findings":[]}',
          projectionHash: hash('projection'),
          lifecycleStateHash: hash('lifecycle'),
          commandLedgerWatermark: '0',
          operationsCanonicalJson: '[]',
          findingCount: 0,
          publicationOperationCount: 0,
          publicationChunkCount: 0,
          coverageComplete: true,
          mergeGateConclusion: MergeGateConclusion.Pass,
        },
      })
    ).resolves.toEqual({
      status: ReviewPublicationRequestOutcomeStatus.Stale,
      reason: 'lifecycle_hash_mismatch',
    });
  });

  it('adopts same-execution evidence with exact source and response identities', async () => {
    const observation = acceptedObservation();
    const source = {
      sourceLeaseId: baseLease.leaseId,
      sourceFencingToken: baseLease.fencingToken,
      sourceOwnerIdHash: hash('owner'),
    };
    const facts = canonicalJson({
      observationId: observation.observationId,
      sourceExecutionId: execution.executionId,
      sourceLeaseId: source.sourceLeaseId,
      sourceFencingToken: source.sourceFencingToken,
      providerInvocationKey: observation.providerInvocationKey,
      providerVoteIdentityHash: observation.providerVoteIdentityHash,
      manifestKey: providerManifest.manifestKey,
      payloadHash: observation.payloadHash,
      byteCount: observation.byteCount,
      findingCount: observation.findingCount,
      actualModel: observation.actualModel,
      qualityFlags: observation.qualityFlags,
      transportAttemptCount: observation.transportAttemptCount,
      eligibilityPolicyVersion: observation.eligibilityPolicyVersion,
      planHash: execution.restoredExecution.planHash,
      reviewRevisionHash: authorization.facts.reviewRevisionHash,
    });
    const execute = jest.fn().mockResolvedValue({
      status: ReviewExecutionMutationResultStatus.Applied,
      executionId: execution.executionId,
      workSlotId: workSlot.workSlotId,
      streamVersion: '2',
      observationPayloadCanonicalJson: observation.payloadCanonicalJson,
      observationFactsCanonicalJson: facts,
    });
    const adapter = createAdapter(execute);

    await expect(
      adapter.adoptObservation({
        authorization,
        idempotencyKey: 'idem:adopt:1',
        execution,
        workSlot,
        planHash: execution.restoredExecution.planHash,
        manifest: providerManifest,
        observation,
        source,
      })
    ).resolves.toEqual({ streamVersion: '2' });
    expect(execute).toHaveBeenCalledWith(
      ReviewActionV2OperationId.ReviewExecutionObservationAdopt,
      expect.objectContaining({
        executionGeneration: execution.generation,
        expectedStreamVersion: execution.streamVersion,
        expectedExecutionVersion: execution.executionVersion,
        sourceLeaseId: source.sourceLeaseId,
        sourceFencingToken: source.sourceFencingToken,
        ownerIdHash: source.sourceOwnerIdHash,
      })
    );
  });
});

function createAdapter(execute: jest.Mock) {
  return new ReviewActionV2ControlPlaneAdapter({
    execute,
    executeWithMetadata: async (...args: unknown[]) => ({
      result: await execute(...args),
      serverTime: '2026-07-22T12:00:00.000Z',
    }),
  } as unknown as ReviewActionV2Client);
}

function unattachedRestoreWireFixture() {
  const hint = {
    workSlotId: workSlot.workSlotId,
    ...providerManifest,
    observationId: 'original-observation',
    payloadHash: 'e'.repeat(64),
    sourceLeaseId: 'released-original-lease',
    sourceFencingToken: '7',
    sourceOwnerIdHash: 'd'.repeat(64),
  };
  const raw = {
    authorizationId: authorization.authorizationId,
    executionId: execution.executionId,
    generation: execution.generation,
    version: execution.executionVersion,
    planHash: startInput.planHash,
    reviewRevisionHash: startInput.reviewRevisionHash,
    state: RestoredReviewExecutionState.Running,
    workSlots: [
      {
        workSlotId: workSlot.workSlotId,
        state: RestoredReviewWorkSlotState.Exhausted,
        required: workSlot.required,
        providerVoteIdentityHash: workSlot.providerVoteIdentityHash,
        activeLeaseId: null,
        acceptedObservationRefId: null,
      },
    ],
    persistedPlan: {
      planHash: startInput.planHash,
      assignmentManifestVersion: null,
      assignmentManifestCanonicalJson: null,
      assignmentManifestHash: null,
      workSlots: [{ ...workSlot, nextAttemptOrdinal: 2 }],
      artifact: null,
      acceptedManifests: [],
      unattachedAcceptedManifests: [hint],
    },
  };
  const response = (value: unknown) => ({
    status: ReviewExecutionRestoreResultStatus.Found,
    executionId: execution.executionId,
    generation: execution.generation,
    streamVersion: execution.streamVersion,
    executionState: RestoredReviewExecutionState.Running,
    executionCanonicalJson: canonicalJson(value),
  });
  return { raw, hint, response };
}

function renewalInput() {
  return {
    authorization,
    idempotencyKey: 'idem:renew:1',
    renewalRequestId: 'renewal-1',
    oidcToken: 'oidc.token',
    requestedTtlMs: 3_900_000,
  };
}

function authorizationResponse() {
  return {
    status: ReviewRunAuthorizationResultStatus.Authorized,
    authorizationId: authorization.authorizationId,
    authorizationToken: authorization.authorizationToken,
    producerReleaseId: authorization.producerReleaseId,
    protocolLimitsProfileId: authorization.protocolLimitsProfileId,
    operationalSloProfileId: authorization.operationalSloProfileId,
    mutationEpoch: authorization.mutationEpoch,
    expiresAt: authorization.expiresAt,
    protocolLimitsCanonicalJson: JSON.stringify(protocolLimits),
    authorizationFactsCanonicalJson: canonicalJson(authorizationFacts),
  };
}

const protocolLimits = {
  maxAttemptsPerSlot: 3,
  maxLeaseDurationMs: 60_000,
  maxObservationBytes: 100_000,
  maxObservationFindings: 100,
  maxProjectionBytes: 200_000,
  maxProjectionFindings: 100,
  maxPublicationBodyBytes: 200_000,
  maxPublicationChunks: 20,
  maxPublicationOperations: 100,
  maxReconciliationDurationMs: 60_000,
  maxRequestBatchSize: 20,
  maxResultReportDurationMs: 60_000,
  maxWorkSlots: 10,
};

const authorizationFacts = {
  workspaceId: 'workspace-1',
  repositoryConnectionId: 'connection-1',
  scmRepositoryIdentityId: 'repository-1',
  pullRequestNumber: 252,
  sourceRunId: 'run-1',
  sourceRunAttempt: '1',
  baseSha: '1'.repeat(40),
  mergeBaseSha: '2'.repeat(40),
  headSha: '3'.repeat(40),
  reviewRevisionHash: '4'.repeat(64),
  trustDomain: 'github-actions',
  producerReleaseId: 'release-1',
  selectedProtocolVersion: 'review-action-v2',
  schemaDigest: '5'.repeat(64),
  providerVoteLanes: [
    {
      providerKind: ReviewExecutionProviderKind.Codex,
      providerVoteIdentityHash: '6'.repeat(64),
    },
  ],
};

const authorization = {
  authorizationId: 'authorization-1',
  authorizationToken: 'authorization.token',
  producerReleaseId: 'release-1',
  protocolLimitsProfileId: 'limits-1',
  operationalSloProfileId: 'slo-1',
  mutationEpoch: '1',
  expiresAt: '2026-07-22T13:00:00.000Z',
  limits: protocolLimits,
  facts: authorizationFacts,
};

const execution = {
  executionId: 'execution-1',
  generation: '1',
  streamVersion: '1',
  executionVersion: '1',
  restoredExecution: {
    executionId: 'execution-1',
    version: '1',
    streamVersion: '1',
    generation: '1',
    state: RestoredReviewExecutionState.Running,
    authorizationId: authorization.authorizationId,
    reviewRevisionHash: authorization.facts.reviewRevisionHash,
    planHash: '2'.repeat(64),
    workSlots: [
      {
        workSlotId: 'slot-1',
        state: RestoredReviewWorkSlotState.Pending,
        required: true,
        providerVoteIdentityHash: '5'.repeat(64),
        activeLeaseId: null,
        acceptedObservationRefId: null,
      },
    ],
  },
};

const workSlot = {
  workSlotId: 'slot-1',
  taskKind: ReviewTaskKind.FindingDiscovery,
  providerKind: ReviewExecutionProviderKind.Codex,
  providerVoteIdentityHash: '5'.repeat(64),
  shardKey: 'batch-1',
  required: true,
  attemptBudget: 1,
  retryPolicyVersion: 'retry-v1',
};

const providerManifest = {
  manifestCanonicalJson: '{"fixture":true}',
  manifestKey: '3'.repeat(64),
  providerInvocationKey: '4'.repeat(64),
  providerVoteIdentityHash: workSlot.providerVoteIdentityHash,
};

const baseLease = {
  leaseId: 'lease-1',
  attemptId: 'attempt-1',
  leaseCapability: 'lease.capability',
  fencingToken: '1',
  expiresAt: '2026-07-22T12:10:00.000Z',
  resultReportUntil: '2026-07-22T12:20:00.000Z',
  renewalCeilingReached: false,
};

function leaseAcquireInput() {
  return {
    authorization,
    idempotencyKey: 'idem:lease:acquire',
    execution,
    workSlot,
    manifest: providerManifest,
    acquireRequestId: 'acquire-1',
    ownerIdHash: hash('owner'),
  };
}

const startInput = {
  authorization,
  idempotencyKey: 'idem:start:1',
  executionId: 'execution-1',
  reviewRevisionHash: '1'.repeat(64),
  compatibilityKey: '2'.repeat(64),
  planHash: '3'.repeat(64),
  workSlotsCanonicalJson: '[]',
  assignmentManifestCanonicalJson: '{"manifestVersion":1}',
  assignmentManifestHash: '4'.repeat(64),
  workSlots: [workSlot],
  sourceRunId: 'run-1',
  sourceRunAttempt: '1',
};

function acceptedObservation() {
  const payloadCanonicalJson = canonicalJson({ findings: [] });
  return {
    observationId: 'observation-1',
    payloadCanonicalJson,
    payloadHash: hash(payloadCanonicalJson),
    byteCount: Buffer.byteLength(payloadCanonicalJson),
    findingCount: 0,
    actualModel: 'gpt-test',
    qualityFlags: [] as readonly string[],
    transportAttemptCount: 1,
    schemaValidated: true,
    fullyConsumed: true,
    eligibilityPolicyVersion: 't0-v1',
    providerKind: ReviewExecutionProviderKind.Codex,
    providerInvocationKey: providerManifest.providerInvocationKey,
    providerVoteIdentityHash: providerManifest.providerVoteIdentityHash,
  };
}

function publicationProjection() {
  return {
    artifactId: 'artifact-1',
    artifactHash: hash('artifact'),
    projectionEnvelopeVersion: 1,
    projectionEnvelopeCanonicalJson: '{"findings":[]}',
    projectionHash: hash('projection'),
    lifecycleStateHash: hash('lifecycle'),
    commandLedgerWatermark: '0',
    operationsCanonicalJson: '[]',
    findingCount: 0,
    publicationOperationCount: 0,
    publicationChunkCount: 0,
    coverageComplete: true,
    mergeGateConclusion: MergeGateConclusion.Pass,
  };
}

function canonicalExecution(overrides: { version?: string } = {}) {
  return canonicalJson({
    authorizationId: authorization.authorizationId,
    executionId: startInput.executionId,
    generation: '1',
    planHash: startInput.planHash,
    reviewRevisionHash: startInput.reviewRevisionHash,
    state: RestoredReviewExecutionState.Running,
    version: overrides.version ?? '1',
    workSlots: [
      {
        acceptedObservationRefId: null,
        activeLeaseId: null,
        providerVoteIdentityHash: workSlot.providerVoteIdentityHash,
        required: workSlot.required,
        state: RestoredReviewWorkSlotState.Pending,
        workSlotId: workSlot.workSlotId,
      },
    ],
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
