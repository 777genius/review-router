import type { LifecycleVerificationFact } from '../review-projection/domain/review-projection';
import type { Severity } from '../types';
import { countMaxConsecutiveBackticks } from '../utils/suggestion-formatter';
import type { ReviewerSummaryLocale } from './reviewer-summary';
import { escapeHtml, slavicPlural } from './summary-markup';

export type ReviewerSummaryClosureStatus =
  LifecycleVerificationFact['mutationStatus'];

export type ReviewerSummaryVerification = {
  readonly confirmedOpen: number;
  readonly unverified: number;
  readonly fixesVerified: number;
  /** Closure state of verified fixes, deduplicated by the caller. */
  readonly closureStatuses?: readonly ReviewerSummaryClosureStatus[];
};

export type ReviewerSummaryReviewInfo = {
  /** Trusted SCM revisions; anything that is not a hex SHA is dropped. */
  readonly headSha?: string;
  readonly baseSha?: string;
  /** Requested models of reviewers whose results were accepted. */
  readonly reviewerModels?: readonly string[];
};

type SectionsCopy = {
  readonly severity: Readonly<Record<Severity, string>>;
  readonly fixPrompt: string;
  readonly reviewInfo: string;
  readonly commit: string;
  readonly compared: string;
  readonly reviewers: string;
  readonly verification: string;
  readonly closure: Readonly<Record<ReviewerSummaryClosureStatus, string>>;
  readonly verificationParts: (
    verification: ReviewerSummaryVerification,
    closure: string
  ) => readonly string[];
};

const severityEmoji: Readonly<Record<Severity, string>> = {
  critical: '🔴',
  major: '🟡',
  minor: '🔵',
};

const withClosure = (text: string, closure: string) =>
  closure ? `${text} (${closure})` : text;

/** Locales without plural rules here use stable "label: N" facts. */
const labelledParts =
  (fixes: string, open: string, unverified: string) =>
  (value: ReviewerSummaryVerification, closure: string): readonly string[] => [
    ...(value.fixesVerified > 0
      ? [withClosure(`${fixes}: ${value.fixesVerified}`, closure)]
      : []),
    ...(value.confirmedOpen > 0 ? [`${open}: ${value.confirmedOpen}`] : []),
    ...(value.unverified > 0 ? [`${unverified}: ${value.unverified}`] : []),
  ];

const sectionsCopy: Record<ReviewerSummaryLocale, SectionsCopy> = {
  en: {
    severity: { critical: 'Critical', major: 'Major', minor: 'Minor' },
    fixPrompt: 'Prompt to fix all issues',
    reviewInfo: 'Review info',
    commit: 'Commit',
    compared: 'Compared',
    reviewers: 'Reviewers',
    verification: 'Verification',
    closure: {
      report_only: 'report only, no automatic closure',
      pending: 'closure planned',
      blocked_partial_review: 'closure held until a complete review',
      not_eligible: 'automatic closure unavailable',
      native_resolved: 'thread already resolved',
    },
    verificationParts: (value, closure) => {
      const issues = (count: number) => (count === 1 ? 'issue' : 'issues');
      return [
        ...(value.fixesVerified > 0
          ? [
              withClosure(
                `${value.fixesVerified} ${value.fixesVerified === 1 ? 'fix' : 'fixes'} verified`,
                closure
              ),
            ]
          : []),
        ...(value.confirmedOpen > 0
          ? [
              `${value.confirmedOpen} previous ${issues(value.confirmedOpen)} still open`,
            ]
          : []),
        ...(value.unverified > 0
          ? [
              `${value.unverified} previous ${issues(value.unverified)} not verified`,
            ]
          : []),
      ];
    },
  },
  ru: {
    severity: {
      critical: 'Критичные',
      major: 'Серьёзные',
      minor: 'Незначительные',
    },
    fixPrompt: 'Промпт для исправления всех замечаний',
    reviewInfo: 'Информация о ревью',
    commit: 'Коммит',
    compared: 'Сравнение',
    reviewers: 'Ревьюеры',
    verification: 'Проверка',
    closure: {
      report_only: 'только отчёт, без автозакрытия',
      pending: 'закрытие запланировано',
      blocked_partial_review: 'закрытие отложено до полного ревью',
      not_eligible: 'автозакрытие недоступно',
      native_resolved: 'обсуждение уже закрыто',
    },
    verificationParts: (value, closure) => [
      ...(value.fixesVerified > 0
        ? [
            withClosure(
              `${value.fixesVerified} ${slavicPlural(value.fixesVerified, ['исправление подтверждено', 'исправления подтверждены', 'исправлений подтверждено'])}`,
              closure
            ),
          ]
        : []),
      ...(value.confirmedOpen > 0
        ? [
            `${value.confirmedOpen} ${slavicPlural(value.confirmedOpen, ['предыдущее замечание всё ещё актуально', 'предыдущих замечания всё ещё актуальны', 'предыдущих замечаний всё ещё актуальны'])}`,
          ]
        : []),
      ...(value.unverified > 0
        ? [
            `${value.unverified} ${slavicPlural(value.unverified, ['предыдущее замечание не проверено', 'предыдущих замечания не проверены', 'предыдущих замечаний не проверено'])}`,
          ]
        : []),
    ],
  },
  uk: {
    severity: {
      critical: 'Критичні',
      major: 'Серйозні',
      minor: 'Незначні',
    },
    fixPrompt: 'Промпт для виправлення всіх зауважень',
    reviewInfo: 'Інформація про рев’ю',
    commit: 'Коміт',
    compared: 'Порівняння',
    reviewers: 'Рев’юери',
    verification: 'Перевірка',
    closure: {
      report_only: 'лише звіт, без автозакриття',
      pending: 'закриття заплановано',
      blocked_partial_review: 'закриття відкладено до повного рев’ю',
      not_eligible: 'автозакриття недоступне',
      native_resolved: 'обговорення вже закрито',
    },
    verificationParts: (value, closure) => [
      ...(value.fixesVerified > 0
        ? [
            withClosure(
              `${value.fixesVerified} ${slavicPlural(value.fixesVerified, ['виправлення підтверджено', 'виправлення підтверджено', 'виправлень підтверджено'])}`,
              closure
            ),
          ]
        : []),
      ...(value.confirmedOpen > 0
        ? [
            `${value.confirmedOpen} ${slavicPlural(value.confirmedOpen, ['попереднє зауваження досі актуальне', 'попередні зауваження досі актуальні', 'попередніх зауважень досі актуальні'])}`,
          ]
        : []),
      ...(value.unverified > 0
        ? [
            `${value.unverified} ${slavicPlural(value.unverified, ['попереднє зауваження не перевірено', 'попередні зауваження не перевірено', 'попередніх зауважень не перевірено'])}`,
          ]
        : []),
    ],
  },
  es: {
    severity: { critical: 'Críticos', major: 'Importantes', minor: 'Menores' },
    fixPrompt: 'Prompt para corregir todos los problemas',
    reviewInfo: 'Información de la revisión',
    commit: 'Commit',
    compared: 'Comparación',
    reviewers: 'Revisores',
    verification: 'Verificación',
    closure: {
      report_only: 'solo informe, sin cierre automático',
      pending: 'cierre planificado',
      blocked_partial_review: 'cierre en espera de una revisión completa',
      not_eligible: 'cierre automático no disponible',
      native_resolved: 'hilo ya resuelto',
    },
    verificationParts: labelledParts(
      'Correcciones verificadas',
      'Problemas anteriores aún abiertos',
      'Problemas anteriores sin verificar'
    ),
  },
  pt: {
    severity: { critical: 'Críticos', major: 'Importantes', minor: 'Menores' },
    fixPrompt: 'Prompt para corrigir todos os problemas',
    reviewInfo: 'Informações da revisão',
    commit: 'Commit',
    compared: 'Comparação',
    reviewers: 'Revisores',
    verification: 'Verificação',
    closure: {
      report_only: 'apenas relatório, sem fechamento automático',
      pending: 'fechamento planejado',
      blocked_partial_review: 'fechamento aguardando uma revisão completa',
      not_eligible: 'fechamento automático indisponível',
      native_resolved: 'discussão já resolvida',
    },
    verificationParts: labelledParts(
      'Correções verificadas',
      'Problemas anteriores ainda abertos',
      'Problemas anteriores não verificados'
    ),
  },
  fr: {
    severity: { critical: 'Critiques', major: 'Majeurs', minor: 'Mineurs' },
    fixPrompt: 'Prompt pour corriger tous les problèmes',
    reviewInfo: 'Informations sur la revue',
    commit: 'Commit',
    compared: 'Comparaison',
    reviewers: 'Relecteurs',
    verification: 'Vérification',
    closure: {
      report_only: 'rapport seul, sans clôture automatique',
      pending: 'clôture prévue',
      blocked_partial_review: 'clôture en attente d’une revue complète',
      not_eligible: 'clôture automatique indisponible',
      native_resolved: 'discussion déjà résolue',
    },
    verificationParts: labelledParts(
      'Corrections vérifiées',
      'Problèmes précédents toujours ouverts',
      'Problèmes précédents non vérifiés'
    ),
  },
  de: {
    severity: { critical: 'Kritisch', major: 'Wichtig', minor: 'Gering' },
    fixPrompt: 'Prompt zum Beheben aller Probleme',
    reviewInfo: 'Review-Info',
    commit: 'Commit',
    compared: 'Vergleich',
    reviewers: 'Reviewer',
    verification: 'Prüfung',
    closure: {
      report_only: 'nur Bericht, keine automatische Schließung',
      pending: 'Schließung geplant',
      blocked_partial_review:
        'Schließung bis zu einem vollständigen Review zurückgestellt',
      not_eligible: 'automatische Schließung nicht verfügbar',
      native_resolved: 'Diskussion bereits gelöst',
    },
    verificationParts: labelledParts(
      'Bestätigte Korrekturen',
      'Frühere Probleme weiterhin offen',
      'Frühere Probleme nicht bestätigt'
    ),
  },
  it: {
    severity: { critical: 'Critici', major: 'Importanti', minor: 'Minori' },
    fixPrompt: 'Prompt per correggere tutti i problemi',
    reviewInfo: 'Informazioni sulla review',
    commit: 'Commit',
    compared: 'Confronto',
    reviewers: 'Revisori',
    verification: 'Verifica',
    closure: {
      report_only: 'solo report, nessuna chiusura automatica',
      pending: 'chiusura pianificata',
      blocked_partial_review: 'chiusura in attesa di una review completa',
      not_eligible: 'chiusura automatica non disponibile',
      native_resolved: 'discussione già risolta',
    },
    verificationParts: labelledParts(
      'Correzioni verificate',
      'Problemi precedenti ancora aperti',
      'Problemi precedenti non verificati'
    ),
  },
  zh: {
    severity: { critical: '严重', major: '重要', minor: '次要' },
    fixPrompt: '修复全部问题的提示词',
    reviewInfo: '审查信息',
    commit: '提交',
    compared: '比较',
    reviewers: '审查者',
    verification: '验证',
    closure: {
      report_only: '仅报告，不自动关闭',
      pending: '已计划关闭',
      blocked_partial_review: '等待完整审查后关闭',
      not_eligible: '无法自动关闭',
      native_resolved: '讨论已解决',
    },
    verificationParts: labelledParts(
      '已验证的修复',
      '仍未解决的先前问题',
      '未验证的先前问题'
    ),
  },
  ja: {
    severity: { critical: '重大', major: '重要', minor: '軽微' },
    fixPrompt: 'すべての指摘を修正するプロンプト',
    reviewInfo: 'レビュー情報',
    commit: 'コミット',
    compared: '比較',
    reviewers: 'レビュアー',
    verification: '検証',
    closure: {
      report_only: 'レポートのみ、自動クローズなし',
      pending: 'クローズ予定',
      blocked_partial_review: '完全なレビューまでクローズ保留',
      not_eligible: '自動クローズ不可',
      native_resolved: 'スレッドは解決済み',
    },
    verificationParts: labelledParts(
      '確認済みの修正',
      '未解決の過去の指摘',
      '未確認の過去の指摘'
    ),
  },
  ko: {
    severity: { critical: '치명적', major: '주요', minor: '경미' },
    fixPrompt: '모든 이슈 수정 프롬프트',
    reviewInfo: '리뷰 정보',
    commit: '커밋',
    compared: '비교',
    reviewers: '리뷰어',
    verification: '검증',
    closure: {
      report_only: '보고만, 자동 종료 없음',
      pending: '종료 예정',
      blocked_partial_review: '전체 리뷰까지 종료 보류',
      not_eligible: '자동 종료 불가',
      native_resolved: '스레드 이미 해결됨',
    },
    verificationParts: labelledParts(
      '확인된 수정',
      '아직 열린 이전 이슈',
      '확인되지 않은 이전 이슈'
    ),
  },
};

export const summarySeverityOrder: readonly Severity[] = [
  'critical',
  'major',
  'minor',
];

/** Disclosure for one severity group; the heading keeps the counts visible. */
export function renderSeverityGroup(
  locale: ReviewerSummaryLocale,
  severity: Severity,
  count: number,
  entries: readonly string[]
): string {
  return [
    '<details>',
    `<summary>${severityEmoji[severity]} ${escapeHtml(sectionsCopy[locale].severity[severity])} (${count})</summary>`,
    '',
    entries.join('\n\n'),
    '',
    '</details>',
  ].join('\n');
}

const maxPromptLineChars = 600;

/**
 * One finding as a single plain-text line for an agent prompt. The text is
 * model output: it is flattened, capped, and stripped of fence-length
 * backtick runs so it cannot end the surrounding code block.
 */
export function fixPromptLine(input: {
  readonly index: number;
  readonly severity: Severity;
  readonly location: string;
  readonly title: string;
  readonly message: string;
}): string {
  const title = promptText(input.title);
  const message = promptText(input.message);
  const comparable = (value: string) =>
    value.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const text =
    !title || comparable(message).startsWith(comparable(title))
      ? message || title
      : message
        ? `${title.replace(/[.:;]+$/u, '')}: ${message}`
        : title;
  return capChars(
    `${input.index}. [${input.severity}] ${promptText(input.location)} - ${text}`,
    maxPromptLineChars
  );
}

export function renderFixPrompt(
  locale: ReviewerSummaryLocale,
  lines: readonly string[]
): string {
  const body = [
    'Fix the following code review findings. Check each one against the current code first and skip any that no longer apply.',
    '',
    ...lines,
  ].join('\n');
  const fence = '`'.repeat(Math.max(3, countMaxConsecutiveBackticks(body) + 1));
  return [
    '<details>',
    `<summary>🤖 ${escapeHtml(sectionsCopy[locale].fixPrompt)}</summary>`,
    '',
    `${fence}text`,
    body,
    fence,
    '',
    '</details>',
  ].join('\n');
}

/** Human verification facts; absent when every count is zero. */
export function renderVerificationLine(
  locale: ReviewerSummaryLocale,
  verification: ReviewerSummaryVerification | undefined
): string | undefined {
  if (!verification) return undefined;
  const copy = sectionsCopy[locale];
  const closure = [...new Set(verification.closureStatuses ?? [])]
    .map((status) => copy.closure[status])
    .filter(Boolean)
    .join('; ');
  const parts = copy.verificationParts(
    {
      confirmedOpen: nonNegative(verification.confirmedOpen),
      unverified: nonNegative(verification.unverified),
      fixesVerified: nonNegative(verification.fixesVerified),
    },
    closure
  );
  return parts.length
    ? `**${copy.verification}:** ${escapeHtml(parts.join(' · '))}`
    : undefined;
}

/** Markdown blocks for the top of the review details disclosure. */
export function renderReviewInfo(
  locale: ReviewerSummaryLocale,
  info: ReviewerSummaryReviewInfo | undefined
): readonly string[] {
  if (!info) return [];
  const copy = sectionsCopy[locale];
  const head = shortSha(info.headSha);
  const base = shortSha(info.baseSha);
  const models = [
    ...new Set(
      (info.reviewerModels ?? [])
        .map((model) => promptText(model))
        .filter(Boolean)
    ),
  ];
  const items = [
    ...(head ? [`- **${copy.commit}:** <code>${head}</code>`] : []),
    ...(head && base
      ? [`- **${copy.compared}:** <code>${base}...${head}</code>`]
      : []),
    ...(models.length
      ? [
          `- **${copy.reviewers}:** ${models.map((model) => `<code>${escapeCode(model)}</code>`).join(', ')}`,
        ]
      : []),
  ];
  return items.length
    ? [`<h6>${escapeHtml(copy.reviewInfo)}</h6>`, items.join('\n')]
    : [];
}

function shortSha(value: string | undefined): string | undefined {
  return value && /^[0-9a-f]{7,64}$/i.test(value)
    ? value.slice(0, 7).toLowerCase()
    : undefined;
}

function escapeCode(value: string): string {
  return escapeHtml(value)
    .replaceAll('`', '&#96;')
    .replaceAll('@', '&#64;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;');
}

function promptText(value: string): string {
  return Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0;
    // C0, DEL and NEL: line breaks for some consumers (e.g. splitlines).
    return code < 0x20 || code === 0x7f || code === 0x85 ? ' ' : char;
  })
    .join('')
    .replace(/`{3,}/g, '``')
    .replace(/\s+/gu, ' ')
    .trim();
}

function capChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max
    ? value
    : `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
}

function nonNegative(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}
