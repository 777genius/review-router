import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import type {
  ReviewRunAuthorization,
  ReviewOidcTokenPort,
  ReviewRevisionGuardPort,
} from '../application';
import {
  loadGitLabReviewInput,
  type GitLabReviewInput,
} from './gitlab-review-input';
import type {
  ProductionReviewSource,
  ProductionReviewSourceFactory,
} from './production-t0-review-runner';
import { createGitLabReviewMetadataClient } from './gitlab-review-metadata-client';
import { createGitLabReviewLifecycleInventory } from './gitlab-review-lifecycle-client';

type Metadata = Pick<
  GitLabReviewInput,
  | 'number'
  | 'title'
  | 'body'
  | 'author'
  | 'draft'
  | 'labels'
  | 'baseSha'
  | 'mergeBaseSha'
  | 'headSha'
>;
const exec = promisify(execFile);

/** Use the protected SaaS read for both metadata and live revision checks. */
export function createServerBackedGitLabReviewSourceFactory(input: {
  readonly apiUrl: string;
  readonly oidc: ReviewOidcTokenPort;
  readonly createLifecycleInventory?: (
    authorization: ReviewRunAuthorization
  ) => ProductionReviewSource['lifecycleInventory'];
  readonly currentAuthorization?: () => ReviewRunAuthorization;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): ProductionReviewSourceFactory {
  const client = createGitLabReviewMetadataClient({
    apiUrl: input.apiUrl,
    ...(input.currentAuthorization
      ? { currentAuthorization: input.currentAuthorization }
      : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return createGitLabProductionReviewSourceFactory({
    createRevisionGuard: client.revisionGuard,
    readMetadata: client.readMetadata,
    createLifecycleInventory:
      input.createLifecycleInventory ??
      ((authorization) =>
        createGitLabReviewLifecycleInventory({
          apiUrl: input.apiUrl,
          authorization: () => {
            const current = input.currentAuthorization?.() ?? authorization;
            if (current.authorizationId !== authorization.authorizationId)
              throw new Error('review_action_v2_authorization_input_mismatch');
            return current;
          },
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })),
    oidc: input.oidc,
  });
}

/** Assemble a GitLab source from the existing server-owned revision and lifecycle reads. */
export function createGitLabProductionReviewSourceFactory(dependencies: {
  readonly createRevisionGuard: (
    authorization: ReviewRunAuthorization
  ) => ReviewRevisionGuardPort;
  readonly createLifecycleInventory: (
    authorization: ReviewRunAuthorization
  ) => ProductionReviewSource['lifecycleInventory'];
  readonly oidc: ReviewOidcTokenPort;
  readonly readMetadata: (
    authorization: ReviewRunAuthorization,
    signal?: AbortSignal
  ) => Promise<Metadata>;
}): ProductionReviewSourceFactory {
  return async ({ authorization, workspacePath, signal }) => {
    const facts = authorization.facts;
    const expected = {
      baseSha: facts.baseSha,
      mergeBaseSha: facts.mergeBaseSha,
      headSha: facts.headSha,
      reviewRevisionHash: facts.reviewRevisionHash,
    };
    if (
      !isAbsolute(workspacePath) ||
      !Number.isSafeInteger(facts.pullRequestNumber) ||
      facts.pullRequestNumber < 1 ||
      ![expected.baseSha, expected.mergeBaseSha, expected.headSha].every(
        (sha) => /^[a-f0-9]{40}$/.test(sha)
      ) ||
      !/^[a-f0-9]{64}$/.test(expected.reviewRevisionHash)
    )
      throw new Error('gitlab_review_input_invalid');
    const revisionGuard = dependencies.createRevisionGuard(authorization);
    const ensureCurrent = async () => {
      signal?.throwIfAborted();
      const actual = await revisionGuard.loadCurrentRevision();
      signal?.throwIfAborted();
      if (
        actual.pullRequestState !== 'open' ||
        actual.baseSha !== expected.baseSha ||
        actual.mergeBaseSha !== expected.mergeBaseSha ||
        actual.headSha !== expected.headSha ||
        actual.reviewRevisionHash !== expected.reviewRevisionHash
      )
        throw new Error('review_action_v2_revision_guard_failed');
    };
    return Object.freeze({
      revisionGuard,
      oidc: dependencies.oidc,
      lifecycleInventory: dependencies.createLifecycleInventory(authorization),
      async loadPullRequest(number: number) {
        if (number !== facts.pullRequestNumber)
          throw new Error('gitlab_review_input_invalid');
        await ensureCurrent();
        const metadata = await dependencies.readMetadata(authorization, signal);
        if (
          metadata.number !== number ||
          metadata.baseSha !== expected.baseSha ||
          metadata.mergeBaseSha !== expected.mergeBaseSha ||
          metadata.headSha !== expected.headSha
        )
          throw new Error('review_action_v2_revision_guard_failed');
        const review = await loadGitLabReviewInput({
          ...metadata,
          workspace: workspacePath,
        });
        await ensureCurrent();
        return review;
      },
      async ensureRevisionsAvailable(input) {
        if (
          input.workspacePath !== workspacePath ||
          input.baseSha !== expected.baseSha ||
          input.mergeBaseSha !== expected.mergeBaseSha ||
          input.headSha !== expected.headSha
        )
          throw new Error('gitlab_review_input_invalid');
        signal?.throwIfAborted();
        try {
          for (const sha of [
            expected.baseSha,
            expected.mergeBaseSha,
            expected.headSha,
          ])
            await exec('git', ['cat-file', '-e', `${sha}^{commit}`], {
              cwd: workspacePath,
              timeout: 30_000,
              maxBuffer: 4096,
              ...(signal ? { signal } : {}),
            });
        } catch {
          throw new Error('gitlab_review_input_unavailable');
        }
        signal?.throwIfAborted();
      },
    });
  };
}
