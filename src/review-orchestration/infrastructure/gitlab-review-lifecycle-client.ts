import { createHash } from 'node:crypto';
import {
  extractInlineSeverity,
  extractInlineTitle,
  stripInlineFingerprintMarkers,
} from '../../github/comment-fingerprint';
import { revalidationHash } from '../../finding-revalidation/domain/packet';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../../review-investigation/domain/canonical-json';
import {
  FindingMarkerParseKind,
  FindingSeverity,
  LifecycleTargetDisposition,
  parseFindingMarker,
  type CurrentLifecycleInventory,
} from '../../review-projection/domain';
import type { LoadCurrentLifecycleInventoryQuery } from '../../review-projection/application';
import type { ReviewRunAuthorization } from '../application';
import type { ProductionReviewSource } from './production-t0-review-runner';
import type { LifecycleTarget } from '../../types';
import type { RevalidationTarget } from '../../finding-revalidation/domain/contracts';

type SourceInventory = ProductionReviewSource['lifecycleInventory'];
type Thread = Readonly<{
  targetId: string;
  threadId: string;
  markerFingerprint: string;
  threadStateHash: string;
  parentCommentId: string;
  parentBodyHash: string;
  parentCreatedAt: string;
  parentUpdatedAt: string;
  body: string;
  threadCommentCount: number;
  hasHumanReply: boolean;
  resolvable: boolean;
  isResolved: boolean;
  position: {
    oldPath: string;
    newPath: string;
    oldLine: number | null;
    newLine: number | null;
    headSha: string | null;
  } | null;
}>;

/** Read the server-fenced bot inventory without giving SCM credentials to the job. */
export function createGitLabReviewLifecycleInventory(input: {
  readonly apiUrl: string;
  readonly authorization: () => ReviewRunAuthorization;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): SourceInventory {
  let url: URL;
  try {
    url = new URL(input.apiUrl);
  } catch {
    throw new Error('gitlab_lifecycle_api_invalid');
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
    throw new Error('gitlab_lifecycle_api_invalid');
  const endpoint = `${url.origin}/api/gitlab/action/v1/review-run/lifecycle`;

  const read = async (number: number, head: string) => {
    const auth = input.authorization();
    if (
      auth.facts.pullRequestNumber !== number ||
      auth.facts.headSha !== head ||
      !/^[A-Za-z0-9._~-]{1,16377}$/.test(auth.authorizationToken)
    )
      throw new Error('review_action_v2_lifecycle_inventory_revision_mismatch');
    input.signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await (input.fetchImpl ?? fetch)(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: input.signal
          ? AbortSignal.any([input.signal, timeout])
          : timeout,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${auth.authorizationToken}`,
        },
        body: '{}',
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const reader = response.body.getReader(),
        decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '',
        size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 4_000_000) throw new Error();
          text += decoder.decode(part.value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
      }
      const row = record(JSON.parse(text));
      if (
        Object.keys(row).sort().join(',') !==
          'commandLedgerWatermark,protocolVersion,reviewedHeadSha,targets' ||
        row.protocolVersion !== 1 ||
        row.reviewedHeadSha !== head ||
        row.commandLedgerWatermark !== '0' ||
        !Array.isArray(row.targets) ||
        row.targets.length > 10_000
      )
        throw new Error();
      const threads = row.targets.map(parseThread);
      if (
        new Set(threads.map((item) => item.targetId)).size !== threads.length ||
        new Set(threads.map((item) => item.threadId)).size !== threads.length
      )
        throw new Error();
      const current = input.authorization();
      if (
        current.authorizationId !== auth.authorizationId ||
        current.authorizationToken !== auth.authorizationToken ||
        current.facts.reviewRevisionHash !== auth.facts.reviewRevisionHash
      )
        throw new Error();
      input.signal?.throwIfAborted();
      return threads.sort((a, b) => compare(a.targetId, b.targetId));
    } catch {
      input.signal?.throwIfAborted();
      throw new Error('review_action_v2_lifecycle_inventory_unavailable');
    }
  };
  const load = async (
    number: number,
    head: string,
    query?: LoadCurrentLifecycleInventoryQuery
  ) => {
    const auth = input.authorization();
    if (
      query &&
      (query.scope.scmRepositoryIdentityId !==
        auth.facts.scmRepositoryIdentityId ||
        query.scope.baseSha !== auth.facts.baseSha ||
        query.scope.reviewRevisionHash !== auth.facts.reviewRevisionHash)
    )
      throw new Error('review_action_v2_lifecycle_inventory_revision_mismatch');
    const threads = await read(number, head);
    const promptTargets: LifecycleTarget[] = [],
      revalidationTargets: RevalidationTarget[] = [];
    const targets: CurrentLifecycleInventory['targets'][number][] = [];
    const warnings: string[] = [];
    for (const thread of threads) {
      if (thread.isResolved) continue;
      const clean = stripInlineFingerprintMarkers(thread.body)
        .replace(
          /<sub><!--\s*review-router-skip-help\s*-->[\s\S]*?<\/sub>/gi,
          ''
        )
        .replace(/<sub>\s*Models?:[\s\S]*?<\/sub>/gi, '')
        .replace(/\*\*Provider:\*\*[\s\S]*?(?:\n\n|$)/gi, '')
        .trim();
      const title =
        extractInlineTitle(clean) || 'Previous ReviewRouter finding';
      const message = clean || title;
      const rawSeverity = extractInlineSeverity(thread.body);
      const severity =
        rawSeverity === 'critical'
          ? FindingSeverity.Critical
          : rawSeverity === 'major'
            ? FindingSeverity.Major
            : rawSeverity === 'minor'
              ? FindingSeverity.Minor
              : 'unknown';
      const path =
        thread.position?.newPath ?? thread.position?.oldPath ?? 'unknown';
      const line = thread.position?.newLine ?? undefined;
      const anchored = thread.position?.headSha === head && line !== undefined;
      if (
        thread.position === null &&
        !warnings.includes('gitlab_review_position_unavailable')
      )
        warnings.push('gitlab_review_position_unavailable');
      const originalLine = anchored
        ? thread.position?.oldLine
        : (line ?? thread.position?.oldLine);
      const parentEdited = thread.parentUpdatedAt !== thread.parentCreatedAt;
      const prompt: LifecycleTarget = {
        targetId: thread.targetId,
        threadId: thread.threadId,
        fingerprint: thread.markerFingerprint,
        severity,
        title,
        message,
        originalPath: thread.position?.oldPath ?? path,
        // GitLab leaves the position on the old head once the line changes,
        // which is what a fix does. Like an outdated GitHub thread, it keeps
        // its file and original line and is verified against the current file.
        ...(thread.position ? { currentPath: path } : {}),
        ...(anchored ? { currentLine: line } : {}),
        ...(originalLine ? { originalLine } : {}),
        parentCommentId: thread.parentCommentId,
        parentCommentUpdatedAt: thread.parentUpdatedAt,
        threadCommentCount: thread.threadCommentCount,
        viewerCanResolve: thread.resolvable && thread.position !== null,
        hasHumanReply: thread.hasHumanReply,
        trustedAuthor: true,
      };
      promptTargets.push(prompt);
      revalidationTargets.push({
        targetId: thread.targetId,
        threadId: thread.threadId,
        fingerprint: thread.markerFingerprint,
        parentId: thread.parentCommentId,
        parentCreatedAt: thread.parentCreatedAt,
        parentUpdatedAt: thread.parentUpdatedAt,
        parentBodyHash: thread.parentBodyHash,
        claimHash: revalidationHash('claim', {
          title,
          message,
          diffHunk: null,
        }),
        commentStateHash: thread.threadStateHash,
        ledgerWatermark: '0',
        originalPath: prompt.originalPath,
        currentPath: prompt.currentPath ?? null,
        originalLine: prompt.originalLine ?? null,
        currentLine: prompt.currentLine ?? null,
        severity,
        title,
        message,
        diffHunk: null,
        isResolved: false,
        trusted: thread.position !== null && clean.length > 0,
        hasHumanReply: thread.hasHumanReply,
        parentEdited,
        markerAmbiguous: false,
        commandDismissed: false,
      });
      targets.push({
        targetId: thread.targetId,
        threadId: thread.threadId,
        trustedMarker: thread.markerFingerprint,
        title,
        message,
        severity,
        originalPath: prompt.originalPath,
        ...(prompt.currentPath ? { currentPath: prompt.currentPath } : {}),
        ...(prompt.originalLine ? { originalLine: prompt.originalLine } : {}),
        ...(prompt.currentLine ? { currentLine: prompt.currentLine } : {}),
        parentCommentUpdatedAt: thread.parentUpdatedAt,
        threadCommentCount: thread.threadCommentCount,
        threadStateHash: thread.threadStateHash,
        disposition: thread.hasHumanReply
          ? LifecycleTargetDisposition.HumanReply
          : LifecycleTargetDisposition.Active,
        viewerCanResolve: prompt.viewerCanResolve,
      });
    }
    const resolvedObservations = threads
      .filter((thread) => thread.isResolved)
      .flatMap((thread) => {
        const hints = (query?.priorLineageHints ?? []).filter(
          (hint) => hint.trustedMarker === thread.markerFingerprint
        );
        if (hints.length !== 1) return [];
        const receipt = (query?.appliedResolutions ?? []).filter(
          (item) =>
            item.lineageId === hints[0]!.lineageId &&
            item.targetId === thread.targetId &&
            item.threadId === thread.threadId &&
            item.markerFingerprint === thread.markerFingerprint
        );
        return [
          {
            lineageId: hints[0]!.lineageId,
            trustedMarker: thread.markerFingerprint,
            confirmed:
              receipt.length === 1 &&
              !thread.hasHumanReply &&
              thread.parentUpdatedAt <= receipt[0]!.resolvedAt,
          },
        ];
      });
    const state = {
      commandLedgerWatermark: '0',
      complete: true,
      loadedForHeadSha: head,
      targets,
      warnings,
    };
    const inventory: CurrentLifecycleInventory = Object.freeze({
      inventoryVersion: 'review_lifecycle_inventory.v1',
      ...state,
      lifecycleStateHash: sha256(
        canonicalJson(state as unknown as CanonicalJsonValue)
      ),
      resolvedObservations,
    });
    return { inventory, promptTargets, revalidationTargets };
  };
  return Object.freeze({
    async loadForPrompt(number, head) {
      return load(number, head);
    },
    async loadCurrent(query) {
      return (
        await load(
          query.scope.pullRequestNumber,
          query.scope.reviewedHeadSha,
          query
        )
      ).inventory;
    },
  });
}

function parseThread(value: unknown): Thread {
  const row = record(value),
    marker = parseFindingMarker(typeof row.body === 'string' ? row.body : '');
  if (
    typeof row.targetId !== 'string' ||
    !/^rrt_[a-f0-9]{16}$/.test(row.targetId) ||
    typeof row.threadId !== 'string' ||
    !/^[a-f0-9]{40}$/.test(row.threadId) ||
    typeof row.parentCommentId !== 'string' ||
    !/^[1-9][0-9]{0,15}$/.test(row.parentCommentId) ||
    typeof row.markerFingerprint !== 'string' ||
    marker.kind !== FindingMarkerParseKind.Valid ||
    marker.fingerprint !== row.markerFingerprint ||
    typeof row.body !== 'string' ||
    row.body.length > 1_000_000 ||
    typeof row.parentBodyHash !== 'string' ||
    row.parentBodyHash !== sha256(row.body) ||
    row.targetId !==
      `rrt_${sha256(`${row.threadId}\n${row.parentCommentId}\n${row.markerFingerprint}`).slice(0, 16)}` ||
    typeof row.threadStateHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.threadStateHash) ||
    !timestamp(row.parentCreatedAt) ||
    !timestamp(row.parentUpdatedAt) ||
    row.parentUpdatedAt < row.parentCreatedAt ||
    !Number.isSafeInteger(row.threadCommentCount) ||
    Number(row.threadCommentCount) < 1 ||
    Number(row.threadCommentCount) > 1000 ||
    typeof row.hasHumanReply !== 'boolean' ||
    typeof row.resolvable !== 'boolean' ||
    typeof row.isResolved !== 'boolean' ||
    row.parentOwnedByIntegration !== true
  )
    throw new Error('gitlab_lifecycle_invalid');
  let position: Thread['position'] = null;
  if (row.position !== null) {
    const pos = record(row.position);
    if (
      !isSafePath(pos.oldPath) ||
      !isSafePath(pos.newPath) ||
      !validLine(pos.oldLine) ||
      !validLine(pos.newLine) ||
      (pos.oldLine === null && pos.newLine === null) ||
      (pos.headSha !== null &&
        (typeof pos.headSha !== 'string' ||
          !/^[a-f0-9]{40}$/.test(pos.headSha)))
    )
      throw new Error('gitlab_lifecycle_invalid');
    position = {
      oldPath: pos.oldPath,
      newPath: pos.newPath,
      oldLine: pos.oldLine as number | null,
      newLine: pos.newLine as number | null,
      headSha: pos.headSha as string | null,
    };
  }
  return {
    targetId: row.targetId,
    threadId: row.threadId,
    markerFingerprint: row.markerFingerprint,
    threadStateHash: row.threadStateHash,
    parentCommentId: row.parentCommentId,
    parentBodyHash: row.parentBodyHash,
    parentCreatedAt: row.parentCreatedAt as string,
    parentUpdatedAt: row.parentUpdatedAt as string,
    body: row.body,
    threadCommentCount: Number(row.threadCommentCount),
    hasHumanReply: row.hasHumanReply,
    resolvable: row.resolvable,
    isResolved: row.isResolved,
    position,
  };
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('gitlab_lifecycle_invalid');
  return value as Record<string, unknown>;
}
function timestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function validLine(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= 1_000_000)
  );
}
function isSafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.startsWith('/') &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 || character === '\\';
    }) &&
    !value.split('/').some((part) => !part || part === '.' || part === '..')
  );
}
function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
