import { createGitLabReviewMetadataClient } from '../../src/review-orchestration/infrastructure/gitlab-review-metadata-client';
import type { ReviewRunAuthorization } from '../../src/review-orchestration/application';

const auth = {
  authorizationToken: 'scoped-run-capability',
  facts: {
    pullRequestNumber: 5,
    baseSha: 'a'.repeat(40),
    mergeBaseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    reviewRevisionHash: 'd'.repeat(64),
  },
} as ReviewRunAuthorization;
const metadata = {
  number: 5,
  title: 'Review',
  body: 'Description',
  author: 'author',
  draft: false,
  labels: ['bug'],
  baseSha: auth.facts.baseSha,
  mergeBaseSha: auth.facts.mergeBaseSha,
  headSha: auth.facts.headSha,
};

describe('GitLab review metadata client', () => {
  it('uses a scoped run capability and turns a fresh server-verified MR into revision facts', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(Response.json(metadata)) as jest.MockedFunction<
      typeof fetch
    >;
    const client = createGitLabReviewMetadataClient({
      apiUrl: 'https://reviewrouter.example',
      fetchImpl,
    });
    await expect(
      client.revisionGuard(auth).loadCurrentRevision()
    ).resolves.toEqual({
      baseSha: metadata.baseSha,
      mergeBaseSha: metadata.mergeBaseSha,
      headSha: metadata.headSha,
      reviewRevisionHash: auth.facts.reviewRevisionHash,
      pullRequestState: 'open',
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      'https://reviewrouter.example/api/gitlab/action/v1/review-run/metadata'
    );
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer scoped-run-capability',
    });
    expect(init?.body).toBe('{}');
    expect(init?.redirect).toBe('error');
  });
  it.each([
    { ...metadata, headSha: 'f'.repeat(40) },
    { ...metadata, injected: 'secret' },
    { ...metadata, labels: ['a'.repeat(256)] },
  ])('fails closed on changed or unexpected metadata', async (value) => {
    const client = createGitLabReviewMetadataClient({
      apiUrl: 'https://reviewrouter.example',
      fetchImpl: jest
        .fn()
        .mockResolvedValue(Response.json(value)) as jest.MockedFunction<
        typeof fetch
      >,
    });
    await expect(client.readMetadata(auth)).rejects.toThrow(
      'review_action_v2_revision_guard_unavailable'
    );
  });
  it('does not expose upstream errors or allow an insecure remote API', async () => {
    expect(() =>
      createGitLabReviewMetadataClient({ apiUrl: 'http://remote.example' })
    ).toThrow('gitlab_review_metadata_api_invalid');
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        new Response('provider credential', { status: 403 })
      ) as jest.MockedFunction<typeof fetch>;
    const client = createGitLabReviewMetadataClient({
      apiUrl: 'https://reviewrouter.example',
      fetchImpl,
    });
    await expect(client.readMetadata(auth)).rejects.toThrow(
      'review_action_v2_revision_guard_unavailable'
    );
  });
  it('uses the renewed capability for the same run on later revision checks', async () => {
    let current = { ...auth, authorizationId: 'run' };
    const fetchImpl = jest
      .fn()
      .mockImplementation(async () =>
        Response.json(metadata)
      ) as jest.MockedFunction<typeof fetch>;
    const client = createGitLabReviewMetadataClient({
      apiUrl: 'https://reviewrouter.example',
      fetchImpl,
      currentAuthorization: () => current,
    });
    const guard = client.revisionGuard(current);
    await guard.loadCurrentRevision();
    current = { ...current, authorizationToken: 'renewed-capability' };
    await guard.loadCurrentRevision();
    expect(fetchImpl.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: 'Bearer renewed-capability',
    });
    current = { ...current, authorizationId: 'different-run' };
    await expect(guard.loadCurrentRevision()).rejects.toThrow(
      'gitlab_review_metadata_invalid'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
