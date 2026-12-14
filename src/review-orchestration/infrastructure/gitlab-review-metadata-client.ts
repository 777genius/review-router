import type {
  ReviewRunAuthorization,
  ReviewRevisionGuardPort,
} from '../application';
import type { GitLabReviewInput } from './gitlab-review-input';

type Metadata = Omit<GitLabReviewInput, 'workspace'>;
const MAX_BYTES = 4_000_000;

/** Parent-only authenticated read: GitLab credentials remain on the server. */
export function createGitLabReviewMetadataClient(input: {
  readonly apiUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly currentAuthorization?: () => ReviewRunAuthorization;
}) {
  let url: URL;
  try {
    url = new URL(input.apiUrl);
  } catch {
    throw new Error('gitlab_review_metadata_api_invalid');
  }
  const loopback =
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !loopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('gitlab_review_metadata_api_invalid');
  const endpoint = `${url.origin}/api/gitlab/action/v1/review-run/metadata`;

  async function readMetadata(
    authorization: ReviewRunAuthorization,
    signal = input.signal
  ): Promise<Metadata> {
    const current = input.currentAuthorization?.() ?? authorization;
    const expected = {
      number: authorization.facts.pullRequestNumber,
      baseSha: authorization.facts.baseSha,
      mergeBaseSha: authorization.facts.mergeBaseSha,
      headSha: authorization.facts.headSha,
    };
    if (
      current.authorizationId !== authorization.authorizationId ||
      current.facts.pullRequestNumber !== expected.number ||
      current.facts.baseSha !== expected.baseSha ||
      current.facts.mergeBaseSha !== expected.mergeBaseSha ||
      current.facts.headSha !== expected.headSha ||
      current.facts.reviewRevisionHash !==
        authorization.facts.reviewRevisionHash
    )
      throw new Error('gitlab_review_metadata_invalid');
    const token = current.authorizationToken;
    if (
      !/^[A-Za-z0-9._~-]{1,16377}$/.test(token) ||
      !Number.isSafeInteger(expected.number) ||
      expected.number < 1 ||
      ![expected.baseSha, expected.mergeBaseSha, expected.headSha].every(
        (sha) => /^[a-f0-9]{40}$/.test(sha)
      )
    )
      throw new Error('gitlab_review_metadata_invalid');
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await (input.fetchImpl ?? fetch)(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: '{}',
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '',
        bytes = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BYTES) throw new Error();
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
      }
      const value: unknown = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error();
      const row = value as Record<string, unknown>;
      if (
        Object.keys(row).sort().join(',') !==
          'author,baseSha,body,draft,headSha,labels,mergeBaseSha,number,title' ||
        row.number !== expected.number ||
        row.baseSha !== expected.baseSha ||
        row.mergeBaseSha !== expected.mergeBaseSha ||
        row.headSha !== expected.headSha ||
        typeof row.title !== 'string' ||
        row.title.length > 1000 ||
        typeof row.body !== 'string' ||
        row.body.length > 1_000_000 ||
        typeof row.author !== 'string' ||
        !row.author ||
        row.author.length > 255 ||
        typeof row.draft !== 'boolean' ||
        !Array.isArray(row.labels) ||
        row.labels.length > 256 ||
        row.labels.some(
          (label) => typeof label !== 'string' || label.length > 255
        )
      )
        throw new Error();
      const after = input.currentAuthorization?.() ?? authorization;
      if (
        after.authorizationId !== current.authorizationId ||
        after.authorizationToken !== token ||
        after.facts.reviewRevisionHash !== current.facts.reviewRevisionHash
      )
        throw new Error();
      signal?.throwIfAborted();
      return Object.freeze({
        ...expected,
        title: row.title,
        body: row.body,
        author: row.author,
        draft: row.draft,
        labels: Object.freeze([...row.labels] as string[]),
      });
    } catch {
      signal?.throwIfAborted();
      throw new Error('review_action_v2_revision_guard_unavailable');
    }
  }

  function revisionGuard(
    authorization: ReviewRunAuthorization
  ): ReviewRevisionGuardPort {
    const saved = { ...authorization, facts: { ...authorization.facts } };
    const reviewRevisionHash = saved.facts.reviewRevisionHash;
    if (!/^[a-f0-9]{64}$/.test(reviewRevisionHash))
      throw new Error('gitlab_review_metadata_invalid');
    return {
      async loadCurrentRevision() {
        const metadata = await readMetadata(saved);
        return {
          baseSha: metadata.baseSha,
          mergeBaseSha: metadata.mergeBaseSha,
          headSha: metadata.headSha,
          reviewRevisionHash,
          pullRequestState: 'open' as const,
        };
      },
    };
  }
  return Object.freeze({ readMetadata, revisionGuard });
}
