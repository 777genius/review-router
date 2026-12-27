import {
  type Finding,
  type FindingSecurityRiskEvidence,
  type PRContext,
  PullRequestLoadStatus,
  type Severity,
  findingSecurityRiskEvidence,
} from '../../types';

export type RiskLevel = 1 | 2 | 3 | 4 | 5 | 'unknown';

export const riskLabels: Readonly<Record<RiskLevel, string>> = {
  1: 'Minimal',
  2: 'Low',
  3: 'Moderate',
  4: 'High',
  5: 'Critical',
  unknown: 'Insufficient evidence',
};

export type RiskChange = {
  readonly headSha: string;
  readonly files: number;
  readonly lines: number;
  readonly paths: readonly string[];
  readonly complete: boolean;
};

export function securityRiskEvidence(
  finding: Finding
): FindingSecurityRiskEvidence | undefined {
  const retained = finding[findingSecurityRiskEvidence];
  if (retained) return retained;
  return finding.provider === 'security' ||
    (typeof finding.category === 'string' &&
      finding.category.trim().toLowerCase() === 'security')
    ? finding
    : undefined;
}

export function riskChangeFromPr(pr: PRContext): RiskChange {
  return {
    headSha: pr.headSha,
    files: pr.files.length,
    lines: pr.files.reduce(
      (total, file) => total + file.additions + file.deletions,
      0
    ),
    paths: pr.files.flatMap((file) =>
      file.previousFilename
        ? [file.filename, file.previousFilename]
        : [file.filename]
    ),
    complete: pr.loadCompleteness?.status !== PullRequestLoadStatus.Truncated,
  };
}

// Use the ReviewRouter merge-risk.v1 thresholds for shared review signals.
const sensitiveAreas = [
  {
    description: 'credentials or secrets',
    points: 2,
    pattern:
      /\b(?:secrets?|credentials?|npmrc|pypirc|netrc|htpasswd|id rsa|id ed25519|kubeconfig)\b|(?:^|\/)\.env(?:[./]|$)|\.(?:pem|key|p12|pfx|jks|keystore|asc|gpg)$/,
  },
  {
    description: 'authentication or authorization',
    points: 2,
    pattern:
      /\b(?:auth|authn|authz|authentication|authorization|oauth2?|oidc|saml|sso|login|signin|sessions?|jwt|rbac|acl|permissions?|passport)\b/,
  },
  {
    description: 'payments',
    points: 2,
    pattern:
      /\b(?:payments?|billing|checkout|invoices?|stripe|paypal|braintree|refunds?)\b/,
  },
  {
    description: 'database migrations',
    points: 2,
    pattern:
      /(?:^|\/)(?:migrations?|migrate|alembic|flyway|liquibase)\/|(?:^|\/)schema\.prisma$/,
  },
  {
    description: 'CI configuration',
    points: 1,
    pattern:
      /^(?:\.github\/(?:workflows|actions)|\.gitlab\/ci|\.circleci|\.buildkite)\/|(?:^|\/)(?:\.gitlab ci\.ya?ml|jenkinsfile|azure pipelines\.ya?ml|bitbucket pipelines\.yml|\.travis\.yml|cloudbuild\.ya?ml)$/,
  },
  {
    description: 'dependency lockfiles',
    points: 1,
    pattern:
      /(?:^|\/)(?:package lock\.json|npm shrinkwrap\.json|pnpm lock\.yaml|(?:yarn|bun|deno|cargo|gemfile|poetry|uv|gradle|flake|mix)\.lock|bun\.lockb|pipfile\.lock|pdm\.lock|composer\.lock|go\.sum|pubspec\.lock|podfile\.lock|package\.resolved|packages\.lock\.json|gradle\.lockfile)$/,
  },
] as const;

function describeCount(count: number, type: string): string {
  return `${count} ${type} finding${count === 1 ? '' : 's'}`;
}

export function assessReviewerRisk(input: {
  readonly change?: RiskChange;
  readonly complete: boolean;
  readonly counts: Readonly<Record<Severity, number>>;
  readonly currentSecuritySeverities: readonly Severity[];
  readonly prior?: {
    readonly confirmedOpen: number;
    readonly unverified: number;
  };
}): {
  readonly merge: RiskLevel;
  readonly security: RiskLevel;
  readonly mergeReasons: readonly string[];
} {
  const { change, counts, prior } = input;
  const measurable =
    input.complete &&
    !!change?.complete &&
    Number.isSafeInteger(change.lines) &&
    change.lines >= 0;
  const factors = [
    {
      points: counts.critical > 0 ? 8 : 0,
      reason: describeCount(counts.critical, 'critical'),
    },
    {
      points: Math.min(counts.major * 3, 6),
      reason: describeCount(counts.major, 'major'),
    },
    {
      points: Math.min(counts.minor, 2),
      reason: describeCount(counts.minor, 'minor'),
    },
    {
      points: prior?.confirmedOpen ? 2 : 0,
      reason: 'previous findings still open',
    },
    {
      points: prior?.unverified ? 1 : 0,
      reason: 'previous findings not verified as fixed',
    },
  ];
  if (measurable && change) {
    const normalizedPaths = change.paths.map((path) =>
      path
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .toLowerCase()
    );
    const areas = sensitiveAreas.filter((area) =>
      normalizedPaths.some((path) => area.pattern.test(path))
    );
    const sizePoints =
      change.lines >= 1_000
        ? 2
        : change.lines >= 300 || change.files >= 25
          ? 1
          : 0;
    factors.push(
      {
        points: Math.min(
          areas.reduce((total, area) => total + area.points, 0),
          3
        ),
        reason: `touches ${areas.map((area) => area.description).join(', ')}`,
      },
      {
        points: sizePoints,
        reason: `${change.lines} changed lines in ${change.files} files`,
      }
    );
  }
  const points = factors.reduce((total, factor) => total + factor.points, 0);
  const security = input.currentSecuritySeverities.includes('critical')
    ? 5
    : input.currentSecuritySeverities.includes('major')
      ? 4
      : input.currentSecuritySeverities.includes('minor')
        ? 3
        : 'unknown';
  const merge =
    counts.critical > 0
      ? 5
      : measurable
        ? points === 0
          ? 1
          : points <= 2
            ? 2
            : points <= 4
              ? 3
              : points <= 7
                ? 4
                : 5
        : 'unknown';
  const mergeReasons = factors
    .filter((factor) => factor.points > 0)
    .sort((left, right) => right.points - left.points)
    .slice(0, 3)
    .map((factor) => factor.reason);
  if (merge === 'unknown')
    mergeReasons.unshift('review or diff coverage is incomplete');
  else if (!measurable)
    mergeReasons.push('remaining review or diff coverage is incomplete');
  else if (mergeReasons.length === 0)
    mergeReasons.push('no blocking findings or elevated change signals');
  return { merge, security, mergeReasons };
}
