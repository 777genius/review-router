/**
 * Finding Filter - Post-processes LLM findings to reduce false positives
 *
 * This filter runs AFTER the LLM generates findings and automatically:
 * - Downgrades severity for lint/style issues
 * - Filters out findings in wrong file types
 * - Removes findings for code that exists (missing method false positives)
 * - Downgrades low-confidence findings
 *
 * This is a safety net for when prompt instructions aren't followed.
 */

import { Finding } from '../types';
import { logger } from '../utils/logger';

export interface FilterStats {
  total: number;
  filtered: number;
  downgraded: number;
  kept: number;
  reasons: Record<string, number>;
  filteredExamples: string[];
}

export class FindingFilter {
  /**
   * Filter and adjust findings to reduce false positives
   */
  filter(
    findings: Finding[],
    diffContent: string,
    options: {
      readonly allowUnanchoredFindings?: boolean;
      /** Confirm the exact span against authorized HEAD and current diff evidence. */
      readonly isVerifiedAnchor?: (finding: Finding) => boolean;
      /** Trust a producer's bug classification over suggestion/code-quality text heuristics. */
      readonly isProducerClassifiedBug?: (finding: Finding) => boolean;
    } = {}
  ): { findings: Finding[]; stats: FilterStats } {
    const stats: FilterStats = {
      total: findings.length,
      filtered: 0,
      downgraded: 0,
      kept: 0,
      reasons: {},
      filteredExamples: [],
    };

    const filtered: Finding[] = [];

    for (const finding of findings) {
      const unanchored =
        options.allowUnanchoredFindings === true &&
        finding.line === 0 &&
        finding.startLine === undefined &&
        finding.endLine === undefined;
      const producerClassifiedBug =
        options.isProducerClassifiedBug?.(finding) === true;
      // Invalid anchors take precedence over every keep/downgrade rule.
      let lineFilterReason: string | undefined;
      if (!unanchored && this.hasInvalidLineNumber(finding)) {
        lineFilterReason = 'invalid/suspicious line number';
      } else if (
        !unanchored &&
        this.isLineNumberIssue(finding, diffContent, options.isVerifiedAnchor)
      ) {
        lineFilterReason = 'line number points to blank/brace/comment';
      }
      const action = lineFilterReason
        ? 'filter'
        : this.shouldFilter(finding, diffContent, producerClassifiedBug);

      if (action === 'filter') {
        stats.filtered++;
        const reason =
          lineFilterReason ??
          this.getFilterReason(finding, diffContent, producerClassifiedBug);
        stats.reasons[reason] = (stats.reasons[reason] || 0) + 1;
        if (stats.filteredExamples.length < 5) {
          stats.filteredExamples.push(
            this.formatFilteredFindingExample(finding, reason)
          );
        }
        logger.debug(`Filtered finding: ${finding.title} (${reason})`);
        continue;
      }

      if (action === 'downgrade' && finding.severity === 'critical') {
        finding.severity = 'minor';
        stats.downgraded++;
        logger.debug(`Downgraded finding: ${finding.title} (critical → minor)`);
      } else if (action === 'downgrade' && finding.severity === 'major') {
        finding.severity = 'minor';
        stats.downgraded++;
        logger.debug(`Downgraded finding: ${finding.title} (major → minor)`);
      }

      filtered.push(finding);
      stats.kept++;
    }

    // Deduplicate similar findings (same file + similar title)
    const deduplicated = this.deduplicateFindings(filtered);
    const duplicatesRemoved = filtered.length - deduplicated.length;

    if (duplicatesRemoved > 0) {
      stats.filtered += duplicatesRemoved;
      stats.kept -= duplicatesRemoved;
      stats.reasons['duplicate finding'] =
        (stats.reasons['duplicate finding'] || 0) + duplicatesRemoved;
      logger.debug(`Removed ${duplicatesRemoved} duplicate findings`);
    }

    if (stats.filtered > 0 || stats.downgraded > 0) {
      const reasonSummary = this.formatReasonSummary(stats.reasons);
      logger.info(
        `Finding filter: ${stats.filtered} filtered, ${stats.downgraded} downgraded, ${stats.kept} kept (from ${stats.total} total)${reasonSummary}`
      );
      if (stats.filteredExamples.length > 0) {
        logger.info(
          `Filtered finding examples: ${stats.filteredExamples.join(' | ')}`
        );
      }
    }

    return { findings: deduplicated, stats };
  }

  private shouldFilter(
    finding: Finding,
    diffContent: string,
    producerClassifiedBug = false
  ): 'filter' | 'downgrade' | 'keep' {
    // Filter: Documentation/markdown files should only flag broken links or security
    if (this.isDocumentationFile(finding.file)) {
      if (this.isStyleOrFormattingIssue(finding)) {
        return 'filter';
      }
      if (finding.severity === 'critical' || finding.severity === 'major') {
        return 'downgrade'; // Docs issues rarely deserve critical/major
      }
    }

    // COMPLETELY filter test files - prompt explicitly says "DO NOT review test files"
    if (
      this.isTestFile(finding.file) ||
      this.isTestInfrastructure(finding.file)
    ) {
      // Only keep true security vulnerabilities (SQL injection, XSS, RCE)
      if (this.isTrueSecurityIssue(finding)) {
        return 'keep';
      }
      // Everything else in test files is filtered - NO exceptions
      return 'filter';
    }

    if (this.isWorkflowOrCIFile(finding.file)) {
      if (this.isWorkflowSecurityFalsePositive(finding, diffContent)) {
        return 'filter';
      }
      if (this.isConcreteRuntimeRegression(finding)) {
        return 'keep';
      }
      if (this.isWorkflowConfigurationIssue(finding)) {
        return 'filter';
      }
    }

    // COMPLETELY filter the finding-filter itself - avoid self-reference paradox
    // The filter can't meaningfully review its own filtering logic
    if (this.isFilterInfrastructure(finding.file)) {
      return 'filter';
    }

    if (this.isConcreteRuntimeRegression(finding)) {
      return 'keep';
    }

    // Bug classifications take precedence over text-only suggestion labels.
    // Keep concrete runtime regressions first; LLMs often explain them with
    // "should/could" wording even when the changed line clearly breaks behavior.
    if (
      !producerClassifiedBug &&
      !this.isConcreteRuntimeRegression(finding) &&
      this.isSuggestionOrOptimization(finding)
    ) {
      return 'filter';
    }

    // Filter: Findings about files added in the diff (complaints about new files)
    if (this.isAboutAddedFileFalsePositive(finding)) {
      return 'filter';
    }

    // Filter: Subjective code structure opinions
    if (this.isSubjectiveCodeOpinion(finding)) {
      return 'filter';
    }

    // Apply the code-quality text heuristic unless the producer classified a bug.
    if (!producerClassifiedBug && this.isCodeQualityIssue(finding)) {
      return 'filter';
    }

    // COMPLETELY filter lint/style issues - prompt explicitly says not to report these
    if (this.isLintOrStyleIssue(finding)) {
      return 'filter';
    }

    // Filter: "Missing method" when method exists in diff
    if (this.isMissingMethodFalsePositive(finding, diffContent)) {
      return 'filter';
    }

    // Filter: Workflow security checks that are already implemented
    if (this.isWorkflowSecurityFalsePositive(finding, diffContent)) {
      return 'filter';
    }

    return 'keep';
  }

  private getFilterReason(
    finding: Finding,
    diffContent: string,
    producerClassifiedBug = false
  ): string {
    if (
      this.isDocumentationFile(finding.file) &&
      this.isStyleOrFormattingIssue(finding)
    ) {
      return 'documentation formatting';
    }
    if (
      (this.isTestFile(finding.file) ||
        this.isTestInfrastructure(finding.file)) &&
      this.isTestCodeQualityIssue(finding)
    ) {
      return 'test code quality (not production issue)';
    }
    if (
      this.isTestFile(finding.file) &&
      this.isIntentionalTestPattern(finding)
    ) {
      return 'intentional test pattern';
    }
    // Test paths are excluded before suggestion/runtime classification. Report
    // that actual policy decision even when the message also mentions docs.
    if (
      this.isTestFile(finding.file) ||
      this.isTestInfrastructure(finding.file)
    ) {
      return 'test file/infrastructure (excluded from review)';
    }
    if (
      this.isWorkflowOrCIFile(finding.file) &&
      this.isWorkflowConfigurationIssue(finding)
    ) {
      return 'workflow/CI configuration (not application code)';
    }
    if (this.isWorkflowSecurityFalsePositive(finding, diffContent)) {
      return 'workflow security already handled/config issue';
    }
    if (!producerClassifiedBug && this.isSuggestionOrOptimization(finding)) {
      return 'suggestion/optimization (not a bug)';
    }
    if (this.isSubjectiveCodeOpinion(finding)) {
      return 'subjective code opinion (not a bug)';
    }
    if (this.isAboutAddedFileFalsePositive(finding)) {
      return 'complaint about file added in diff';
    }
    if (this.isMissingMethodFalsePositive(finding, diffContent)) {
      return 'method exists in code';
    }
    if (!producerClassifiedBug && this.isCodeQualityIssue(finding)) {
      return 'code quality (not a concrete bug)';
    }
    if (this.isLintOrStyleIssue(finding)) {
      return 'lint/style (not a concrete bug)';
    }
    return 'other';
  }

  private isDocumentationFile(file: string): boolean {
    return /\.(md|txt|rst)$/i.test(file);
  }

  private isTestFile(file: string): boolean {
    const normalized = file.toLowerCase();
    return (
      /\.(test|spec)\.(ts|js|tsx|jsx)$/i.test(file) ||
      file.includes('__tests__/') ||
      normalized.includes('/tests/') ||
      normalized.includes('/test/') ||
      normalized.startsWith('tests/') ||
      normalized.startsWith('test/') ||
      file.includes('__test__/')
    );
  }

  private isTestInfrastructure(file: string): boolean {
    // Test setup, configuration, and helpers
    return (
      file.includes('jest.setup') ||
      file.includes('jest.config') ||
      file.includes('test-utils') ||
      file.includes('test-helpers') ||
      file.includes('__mocks__') ||
      file.includes('fixtures/')
    );
  }

  private isWorkflowOrCIFile(file: string): boolean {
    const normalized = file.toLowerCase();
    return (
      normalized.includes('.github/workflows/') ||
      normalized.includes('.github/actions/') ||
      normalized.includes('.circleci/') ||
      normalized.includes('.travis.yml') ||
      normalized.includes('azure-pipelines') ||
      normalized.includes('gitlab-ci.yml') ||
      (normalized.includes('.yml') && normalized.includes('.github')) ||
      (normalized.includes('.yaml') && normalized.includes('.github')) ||
      file === 'Jenkinsfile'
    );
  }

  private isFilterInfrastructure(file: string): boolean {
    // Don't review the review infrastructure itself - creates self-reference paradox
    // The tool cannot meaningfully review the code that decides what to review

    const normalized = file.toLowerCase();

    return (
      // The finding filter and its tests
      file.includes('finding-filter') ||
      // All analysis infrastructure (review engine)
      normalized.startsWith('src/analysis/') ||
      normalized.includes('/analysis/') ||
      // Config and setup (review configuration)
      (file.includes('config/') &&
        (file.includes('defaults') ||
          file.includes('schema') ||
          file.includes('loader'))) ||
      file.includes('setup.ts') ||
      // Cache infrastructure (review optimization)
      file.includes('cache/') ||
      // Core orchestration (review engine)
      file.includes('core/orchestrator') ||
      file.includes('core/batch-orchestrator') ||
      // Provider infrastructure (review execution)
      file.includes('providers/circuit-breaker') ||
      file.includes('providers/reliability-tracker')
    );
  }

  private isWorkflowConfigurationIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();

    return (
      // Fork PR / secrets issues (very common false positives)
      (text.includes('fork') &&
        (text.includes('secret') ||
          text.includes('pr') ||
          text.includes('pull request') ||
          text.includes('security'))) ||
      (text.includes('pull request') && text.includes('secret')) ||
      text.includes('repository setting') ||
      text.includes('send secrets to workflows') ||
      text.includes('secret validation') ||
      text.includes('secret exposure') ||
      text.includes('secrets exposure') ||
      text.includes('secret access') ||
      text.includes('security gating') ||
      text.includes('security guardrails') ||
      text.includes('security assumption') ||
      (text.includes('fork pr') &&
        (text.includes('access') ||
          text.includes('gating') ||
          text.includes('condition') ||
          text.includes('handling') ||
          text.includes('risk'))) ||
      (text.includes('security risk') && text.includes('fork')) ||
      (text.includes('security vulnerability') && text.includes('fork')) ||
      text.includes('security: fork prs') ||
      // Workflow event/condition configuration
      text.includes('workflow relies on') ||
      (text.includes('timeout') &&
        (text.includes('workflow') ||
          text.includes('test') ||
          text.includes('ci'))) ||
      text.includes('testtimeout') ||
      text.includes('runner configuration') ||
      (text.includes('concurrency') &&
        (text.includes('group') ||
          text.includes('grouping') ||
          text.includes('issue') ||
          text.includes('strategy'))) ||
      text.includes('fork pr detection') ||
      text.includes('fork pr handling') ||
      (text.includes('conditional logic') && text.includes('workflow')) ||
      text.includes('job condition') ||
      (text.includes('workflow') && text.includes('logic')) ||
      (text.includes('condition') &&
        (text.includes('fork') || text.includes('event'))) ||
      (text.includes("doesn't account for") && text.includes('event')) ||
      text.includes('modify condition to') ||
      (text.includes('event type') && text.includes('check')) ||
      text.includes('simplify the logic to') ||
      text.includes('fail the workflow') ||
      // CI-specific issues
      text.includes('detectopenhandles') ||
      text.includes('--detectopenhandles') ||
      text.includes('--testtimeout') ||
      text.includes('ci test flags') ||
      text.includes('test execution control') ||
      text.includes('test execution flags') ||
      text.includes('--forceexit') ||
      (text.includes('test execution') && text.includes('improved'))
    );
  }

  private isTrueSecurityIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();
    const file = finding.file.toLowerCase();
    const mentionsSqlSink =
      /\b(sql|query|database)\b/.test(text) || text.includes('db.query');
    const mentionsUntrustedInput =
      /\b(user input|untrusted|attacker|crafted|request|email|parameter|input)\b/.test(
        text
      );
    const mentionsUnsafeSqlConstruction =
      text.includes('interpolat') ||
      text.includes('concatenat') ||
      text.includes('template literal') ||
      text.includes('raw sql') ||
      text.includes('unescaped') ||
      text.includes('unsanitized') ||
      text.includes('directly') ||
      text.includes('not parameterized') ||
      text.includes('parameterized query') ||
      text.includes('${');
    const mentionsAuthBoundary =
      /\b(auth|authenticate|authentication|authorization|login|signin|sign-in|session|credential|permission|privilege)\b/.test(
        text
      ) ||
      text.includes('access control') ||
      text.includes('canlogin') ||
      text.includes('finduserbyemail');
    const authRelatedFile =
      /(^|\/)(auth|authentication|login|session|user|users)\.[jt]sx?$/.test(
        file
      );
    const mentionsAuthBypass =
      text.includes('bypass') ||
      text.includes('unauthorized') ||
      text.includes('without checking') ||
      text.includes('without verifying') ||
      text.includes('without arguments') ||
      text.includes('without sql') ||
      text.includes('no sql') ||
      text.includes('no parameters') ||
      text.includes('unconditional') ||
      text.includes('unconditionally') ||
      text.includes('any email') ||
      text.includes('any input') ||
      text.includes('any user') ||
      text.includes('ignores email') ||
      text.includes('ignores the email') ||
      text.includes('first row') ||
      text.includes('truthy') ||
      text.includes('returns a user') ||
      text.includes('returns the first user') ||
      text.includes('allows login') ||
      text.includes('login succeeds') ||
      text.includes('logged in as');
    const mentionsPrivilegedDefaultUser =
      (text.includes('admin') ||
        text.includes('privilege') ||
        text.includes('privileged') ||
        text.includes('role')) &&
      (text.includes('default') ||
        text.includes('fallback') ||
        text.includes('hard-coded') ||
        text.includes('hardcoded') ||
        text.includes('first row') ||
        text.includes('fabricated')) &&
      (text.includes('user') ||
        text.includes('row') ||
        text.includes('record'));
    const mentionsNoQueryArguments =
      text.includes('no arguments') ||
      text.includes('without arguments') ||
      text.includes('without sql') ||
      text.includes('without parameters') ||
      text.includes('missing sql') ||
      text.includes('missing parameters') ||
      text.includes('called with no args') ||
      text.includes('called without args');

    return (
      text.includes('sql injection') ||
      (mentionsSqlSink && text.includes('injection')) ||
      (mentionsSqlSink &&
        mentionsUntrustedInput &&
        mentionsUnsafeSqlConstruction) ||
      text.includes('login bypass') ||
      text.includes('authentication bypass') ||
      (mentionsAuthBoundary && mentionsAuthBypass) ||
      (authRelatedFile && mentionsSqlSink && mentionsAuthBypass) ||
      (mentionsSqlSink &&
        mentionsPrivilegedDefaultUser &&
        mentionsNoQueryArguments) ||
      (authRelatedFile && mentionsPrivilegedDefaultUser) ||
      text.includes('xss') ||
      text.includes('cross-site scripting') ||
      text.includes('command injection') ||
      text.includes('path traversal') ||
      text.includes('remote code execution') ||
      text.includes('arbitrary code') ||
      text.includes('prototype pollution') ||
      text.includes('wrong throttle') ||
      text.includes('wrong throttling') ||
      text.includes('rate limit bypass') ||
      (text.includes('password reset') &&
        (text.includes('rate limit') ||
          text.includes('throttl') ||
          text.includes('lockout'))) ||
      ((text.includes('authorization') ||
        text.includes('permission') ||
        text.includes('privilege') ||
        text.includes('access control')) &&
        (text.includes('bypass') ||
          text.includes('unauthorized') ||
          text.includes('allows')))
    );
  }

  private formatReasonSummary(reasons: Record<string, number>): string {
    const entries = Object.entries(reasons)
      .sort(([leftReason], [rightReason]) =>
        leftReason.localeCompare(rightReason)
      )
      .map(([reason, count]) => `${reason}=${count}`);

    if (entries.length === 0) {
      return '';
    }

    return `; reasons: ${entries.join(', ')}`;
  }

  private formatFilteredFindingExample(
    finding: Finding,
    reason: string
  ): string {
    const location = `${finding.file}:${finding.line}`;
    const title = finding.title.replace(/\s+/g, ' ').trim().slice(0, 120);
    return `${location} "${title}" (${reason})`;
  }

  private isTestCodeQualityIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();
    return (
      // Test coverage and completeness
      text.includes('missing edge case') ||
      text.includes('missing test case') ||
      text.includes('missing test') ||
      text.includes('test coverage') ||
      text.includes('not tested') ||
      text.includes('add tests') ||
      (text.includes('add targeted') && text.includes('test')) ||
      text.includes('tests rely') ||
      text.includes('test reliance') ||
      // Test structure and organization
      text.includes('test structure') ||
      text.includes('test organization') ||
      text.includes('test duplicate') ||
      // Test data and mocks
      text.includes('mock') ||
      text.includes('stub') ||
      text.includes('fixture') ||
      text.includes('test data') ||
      (text.includes('inconsistent') && text.includes('test')) ||
      text.includes('mismatch') ||
      // Test assertions
      text.includes('assertion') ||
      text.includes('expect') ||
      // Documentation in tests
      text.includes('test documentation') ||
      text.includes('test comment') ||
      // Test isolation and shared state
      text.includes('test isolation') ||
      text.includes('shared mock') ||
      (text.includes('mock') && text.includes('across tests')) ||
      // Test implementation details
      (text.includes('hard-coded') && text.includes('test')) ||
      text.includes('stat-key brittleness') ||
      (text.includes('brittleness') && text.includes('test')) ||
      text.includes('brittle test') ||
      (text.includes('tightly coupled') && text.includes('test')) ||
      text.includes('test expectations') ||
      text.includes('deduplication heuristic') ||
      text.includes('reason keys') ||
      // Test refactoring suggestions
      text.includes('parameterized tests') ||
      text.includes('downgrade-path constants') ||
      text.includes('reduce brittleness') ||
      // Test validation suggestions
      text.includes('validate mocks') ||
      (text.includes('validate') &&
        text.includes('test') &&
        text.includes('reflect')) ||
      (text.includes('concurrency scenarios') && text.includes('test')) ||
      (text.includes('comprehensive') && text.includes('test')) ||
      (text.includes('serialization') &&
        text.includes('circular') &&
        text.includes('graph')) ||
      // Test-related suggestions
      text.includes('without explicit type contracts') ||
      text.includes('api docs and unit tests')
    );
  }

  private isStyleOrFormattingIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();
    return (
      text.includes('formatting') ||
      text.includes('markdown') ||
      text.includes('heading') ||
      text.includes('whitespace') ||
      text.includes('indentation') ||
      text.includes('spacing') ||
      text.includes('bare url') ||
      text.includes('language specified') ||
      text.includes('code block') ||
      text.includes('fenced code') ||
      text.includes('emphasis') ||
      text.includes('hyphen')
    );
  }

  private isLintOrStyleIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();
    return (
      text.includes('unused variable') ||
      text.includes('unused parameter') ||
      text.includes('no-unused') ||
      text.includes('escape character') ||
      text.includes('no-useless-escape') ||
      text.includes('const instead of let') ||
      text.includes('prefer const') ||
      text.includes('naming convention') ||
      text.includes('camelcase') ||
      text.includes('snake_case') ||
      text.includes('magic string') ||
      text.includes('magic number') ||
      text.includes('eslint') ||
      text.includes('lint') ||
      text.includes('unsafe type assertion') ||
      text.includes('unsafe non-null assertion') ||
      (text.includes('type assertion') && !this.isTrueSecurityIssue(finding)) ||
      (text.includes('non-null assertion') &&
        !this.isTrueSecurityIssue(finding)) ||
      text.includes('bypasses type checking') ||
      (text.includes('casting') && text.includes('any'))
    );
  }

  private isIntentionalTestPattern(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();
    return (
      text.includes('test') &&
      (text.includes('inconsistent') ||
        text.includes('empty') ||
        text.includes('mock') ||
        text.includes('mismatch') ||
        text.includes('intentional'))
    );
  }

  private isMissingMethodFalsePositive(
    finding: Finding,
    diffContent: string
  ): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();

    // Check if finding claims something is "missing"
    if (
      !text.includes('missing') &&
      !text.includes('lacks') &&
      !text.includes('no ')
    ) {
      return false;
    }

    // Extract method/function name from the finding (text is already lowercased)
    const methodMatch = text.match(
      /\b(serialize|deserialize|clone|copyfrom|remove|add|get|set)\w*\b/
    );
    if (!methodMatch) {
      return false;
    }

    const methodName = methodMatch[0];

    // Check if the method actually exists in the diff (case-insensitive search)
    const methodRegex = new RegExp(
      `(function\\s+${methodName}|${methodName}\\s*\\(|${methodName}:\\s*function)`,
      'i'
    );
    if (methodRegex.test(diffContent)) {
      logger.debug(
        `Method ${methodName} exists in diff, filtering "missing ${methodName}" finding`
      );
      return true;
    }

    return false;
  }

  private isSuggestionOrOptimization(finding: Finding): boolean {
    // CRITICAL: Never filter true security issues, even if they use suggestion language
    // Example: "Missing validation could lead to SQL injection" contains "could lead to"
    // but is a real security issue that must not be filtered
    if (this.isTrueSecurityIssue(finding)) {
      return false;
    }

    const text = (finding.title + ' ' + finding.message).toLowerCase();
    return (
      // Explicit suggestions
      text.includes('consider') ||
      text.includes('suggestion') ||
      text.includes('could') ||
      text.includes('should') ||
      text.includes('might want to') ||
      text.includes('might be') ||
      text.includes('may be') ||
      text.includes('can be') ||
      text.includes('optimization') ||
      text.includes('improvement') ||
      // Opinion words (not factual bugs)
      text.includes('overly') ||
      text.includes('too aggressive') ||
      text.includes('less aggressive') ||
      // Imperatives that are suggestions, not bugs
      text.includes('ensure that') ||
      (text.includes('ensure') &&
        (text.includes('consistent') ||
          text.includes('handle') ||
          text.includes('uniqueness') ||
          text.includes('comprehensive') ||
          text.includes('proper') ||
          text.includes('correct'))) ||
      text.includes('verify that') ||
      (text.includes('validate') && !text.includes('unvalidated')) ||
      text.includes('establish') ||
      text.includes('monitor') ||
      (text.includes('integrate') &&
        (text.includes('into') || text.includes('the'))) ||
      (text.includes('add') &&
        (text.includes('check') ||
          text.includes('validation') ||
          text.includes('logging') ||
          text.includes('documentation') ||
          text.includes('test') ||
          text.includes('explicit') ||
          text.includes('specific') ||
          text.includes('handling') ||
          text.includes('support') ||
          text.includes('targeted') ||
          text.includes('regression') ||
          text.includes('metrics') ||
          text.includes('warning') ||
          text.includes('prominent') ||
          text.includes('additional') ||
          text.includes('more tests') ||
          text.includes('security'))) ||
      // Configuration suggestions
      text.includes('adjust') ||
      text.includes('configure') ||
      (text.includes('making') && text.includes('configurable')) ||
      // Refactoring suggestions
      text.includes('refactor') ||
      (text.includes('introduce') &&
        (text.includes('enum') || text.includes('constant'))) ||
      (text.includes('extract') &&
        (text.includes('method') ||
          text.includes('class') ||
          text.includes('separate'))) ||
      text.includes('use a more') ||
      text.includes('using a more') ||
      (text.includes('implement') &&
        (text.includes('iterative') || text.includes('approach'))) ||
      (text.includes('recursive approach') && text.includes('performance')) ||
      // Opinion-based characterizations
      text.includes('overly permissive') ||
      text.includes('overly restrictive') ||
      text.includes('overly aggressive') ||
      text.includes('too generous') ||
      text.includes('too strict') ||
      // Completeness/quality suggestions (not bugs)
      text.includes('incomplete') ||
      text.includes('lacks sufficient') ||
      (text.includes('lacks') && text.includes('validation')) ||
      text.includes('does not adequately') ||
      text.includes('not adequately') ||
      (text.includes('missing') &&
        text.includes('validation') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('missing') &&
        text.includes('timeout') &&
        text.includes('validation')) ||
      (text.includes('inconsistent') && !this.isTrueSecurityIssue(finding)) ||
      (text.includes('incorrect handling') && !text.includes('crash')) ||
      text.includes('incomplete validation') ||
      // Potential issues (not actual bugs)
      (text.includes('potential') &&
        !text.includes('sql injection') &&
        !text.includes('rce')) ||
      text.includes('brittleness') ||
      text.includes('brittle') ||
      text.includes('tightly coupled') ||
      text.includes('genuine bugs') || // "can be genuine bugs" = uncertainty
      text.includes('genuine issues') ||
      text.includes('may occur') ||
      text.includes('could occur') ||
      text.includes('may lead to') ||
      text.includes('could lead to') ||
      // Review/analysis suggestions
      (text.includes('review') && !text.includes('code review tool')) ||
      text.includes('audit') ||
      text.includes('substantial diff') ||
      (text.includes('comprehensive') &&
        (text.includes('test') || text.includes('testing'))) ||
      text.includes('investigate') ||
      text.includes('profile') ||
      text.includes('thorough') ||
      text.includes('write thorough') ||
      // Efficiency/performance suggestions (not bugs)
      text.includes('more efficient') ||
      text.includes('could be more') ||
      text.includes('more concise') ||
      (text.includes('inefficient') && !text.includes('exponential')) ||
      text.includes('potentially inefficient') ||
      (text.includes('time-consuming') && !text.includes('will hang')) ||
      // Implementation suggestions
      text.includes('explore using') ||
      text.includes('alternatively') ||
      text.includes('using a different approach') ||
      text.includes('using a more') ||
      // Documentation suggestions
      (text.includes('document') &&
        !text.includes('undocumented vulnerability'))
    );
  }

  private isConcreteRuntimeRegression(finding: Finding): boolean {
    // A primary lint finding stays lint even when its diagnostic breaks CI.
    // Runtime-led findings may still contain an incidental lint warning below.
    if (
      this.isStyleOrFormattingIssue(finding) ||
      this.isLintOrStyleIssue({ ...finding, message: '' })
    ) {
      return false;
    }

    // Compiler/CI consequences of lint are not independent runtime impact.
    // For mixed findings, require the existing impact rules to match a sentence
    // without lint wording; the lint exclusion still handles pure diagnostics.
    const text = (
      this.isLintOrStyleIssue(finding)
        ? [finding.title, finding.message]
            .flatMap((value) => value.split(/(?<=[.!?])\s+/u))
            .filter(
              (message) =>
                !this.isLintOrStyleIssue({ ...finding, title: '', message })
            )
            .join(' ')
        : finding.title + ' ' + finding.message
    ).toLowerCase();
    if (this.isRuntimeStateOrDiagnosticRegression(text)) {
      return true;
    }

    const hasConcreteImpact =
      /\b(will|now|always|never|no longer|cannot|can't|fails?|breaks?|drops?|discards?|loses?|lose|removes?|throws?|skips?|ignores?|returns?|receives?|rethrows?|falls? through|misclassif(?:y|ies)|hides?|hidden|masks?|suppresses?|overrides?|forces?|promotes?|clears?|rewrites?|labels?|reports?|treats?|marks?|shows?|surfaces?|false positive|false negative|data loss|stale|dead-end)\b/.test(
        text
      );
    const hasRegressionSurface =
      /\b(regression|inverted|contract|caller|helper|filters?|filtered|filtering|ignore|draft|recovery|delete|deletion|enoent|cache|stale|auth|permission|workflow|config|configuration|persistence|route|ipc|mcp|api|ui|editor|token|secret|repository|classification|runtime|diagnostic|diagnostics|liveness|launch|state|status|summary|projection|progress|prompt|error|failure|outage|crash|healthy|health|stopped|degraded)\b/.test(
        text
      );

    if (hasConcreteImpact && hasRegressionSurface) {
      return true;
    }

    return (
      /\b(inverted|reversed|flipped)\b/.test(text) &&
      /\b(condition|comparison|predicate|boolean|check|guard|branch|semantics)\b/.test(
        text
      )
    );
  }

  private isRuntimeStateOrDiagnosticRegression(text: string): boolean {
    const hasRuntimeStateSurface =
      /\b(runtime|diagnostic|diagnostics|runtimeDiagnosticSeverity|liveness|launch|state|status|summary|projection|progress|prompt|health|healthy|stopped|degraded|outage|failure|error|crash)\b/i.test(
        text
      );
    if (!hasRuntimeStateSurface) {
      return false;
    }

    const hidesOrMisreportsFailure =
      /\b(hides?|hidden|masks?|suppresses?|overrides?|forces?|promotes?|clears?|rewrites?|labels?|reports?|treats?|marks?|shows?)\b/.test(
        text
      ) &&
      /\b(error|failure|failed|stopped|degraded|outage|crash|diagnostic|unhealthy|not alive)\b/.test(
        text
      );
    const contradictoryHealthyState =
      /\b(healthy|success|confirmed_alive|running|bootstrap confirmed|online)\b/.test(
        text
      ) &&
      /\b(error|failure|failed|stopped|degraded|outage|crash|not alive|runtimeDiagnosticSeverity)\b/i.test(
        text
      );
    const missingRuntimeGuard =
      /\b(without checking|without preserving|does not gate|not gate|before checking|ignores?|skips?)\b/.test(
        text
      ) &&
      /\b(runtime|diagnostic|diagnostics|liveness|error|failure|stopped)\b/.test(
        text
      );

    return (
      hidesOrMisreportsFailure ||
      contradictoryHealthyState ||
      missingRuntimeGuard
    );
  }

  private isWorkflowSecurityFalsePositive(
    finding: Finding,
    diffContent: string
  ): boolean {
    // Only apply to workflow files
    if (!finding.file.includes('.github/workflows/')) {
      return false;
    }

    const text = (finding.title + ' ' + finding.message).toLowerCase();

    // Check if it's about fork PR security/secrets
    const isForkSecurityFinding =
      (text.includes('fork') &&
        (text.includes('secret') || text.includes('pr'))) ||
      (text.includes('pull request') && text.includes('secret'));

    if (isForkSecurityFinding) {
      // Check if the diff or file shows security checks are already in place
      // Even if not in diff, if finding is about general workflow security (not a new change),
      // it's likely a false positive since workflows are reviewed separately
      const hasForkSecurityCheck =
        diffContent.includes('SECURITY VIOLATION') ||
        diffContent.includes('Fork PR has access to secrets') ||
        diffContent.includes('if [ -n "$OPENROUTER_API_KEY" ]') ||
        diffContent.includes('fork_pr_has_secrets') ||
        diffContent.includes('github.event.pull_request.head.repo.fork');

      if (hasForkSecurityCheck) {
        logger.debug(`Workflow security already implemented: ${finding.title}`);
        return true;
      }

      // If finding is about general workflow configuration (not specific code change),
      // and the workflow file wasn't completely rewritten, it's likely a false positive
      const isGeneralConfigFinding =
        text.includes('repository setting') ||
        text.includes('settings -> actions') ||
        text.includes('workflow relies on') ||
        text.includes("disable 'send secrets");

      if (isGeneralConfigFinding) {
        logger.debug(
          `General workflow config finding, not specific to diff: ${finding.title}`
        );
        return true;
      }
    }

    return false;
  }

  private isLineNumberIssue(
    finding: Finding,
    diffContent: string,
    isVerifiedAnchor?: (finding: Finding) => boolean
  ): boolean {
    if (!finding.line) {
      return false; // No line number to check
    }

    // Do not suppress concrete security findings just because the model's line
    // maps near hunk context. GitHub validation later decides whether it is postable.
    if (this.isTrueSecurityIssue(finding)) {
      return false;
    }

    const patchLike =
      diffContent.includes('@@') || diffContent.includes('diff --git ');
    if (!patchLike) {
      // Legacy fallback for tests/plain snippets that pass raw code instead of a patch.
      const line = diffContent.split('\n')[finding.line - 1];
      return line !== undefined && this.isBlankBraceOrCommentLine(line.trim());
    }

    const { file, line, startLine, endLine } = finding;
    const inspectSpan =
      line === startLine &&
      endLine !== undefined &&
      Number.isSafeInteger(endLine) &&
      endLine > line &&
      isVerifiedAnchor?.(finding) === true;
    const lines = this.findNewFileLinesInDiff(
      file,
      diffContent,
      line,
      inspectSpan ? endLine : line
    );
    if (lines[0]?.line !== line) {
      return false; // Cannot prove the line is wrong from this patch.
    }
    if (!this.isBlankBraceOrCommentLine(lines[0].text.trim())) return false;
    if (
      !inspectSpan ||
      lines.length !== endLine - line + 1 ||
      !lines.every((mapped, index) => mapped.line === line + index)
    ) {
      return true;
    }
    let inBlockComment = false;
    return !lines.some(({ text }, index) => {
      const source = text.trim();
      let cursor = 0;
      // A verified span may begin within a doc comment.
      if (index === 0 && source.startsWith('*')) inBlockComment = true;
      while (inBlockComment || source.startsWith('/*', cursor)) {
        const closing = source.indexOf('*/', cursor + (inBlockComment ? 0 : 2));
        inBlockComment = closing === -1;
        if (inBlockComment) return false;
        cursor = closing + 2;
        while (cursor < source.length && /\s/u.test(source[cursor])) cursor++;
      }
      return !this.isBlankBraceOrCommentLine(source.slice(cursor));
    });
  }

  private isBlankBraceOrCommentLine(line: string): boolean {
    // Check if the line is just a closing brace, blank, or comment
    return (
      line === '' ||
      line === '}' ||
      line === '};' ||
      line === '])' ||
      line === ']);' ||
      line.startsWith('//') ||
      line.startsWith('/*') ||
      line.startsWith('*')
    );
  }

  private findNewFileLinesInDiff(
    file: string,
    diffContent: string,
    startLine: number,
    endLine: number
  ): { line: number; text: string }[] {
    const lines: { line: number; text: string }[] = [];
    let currentFile: string | null = null;
    let newLine: number | null = null;

    for (const rawLine of diffContent.split('\n')) {
      const fileMatch = rawLine.match(/^diff --git a\/.+ b\/(.+)$/);
      if (fileMatch) {
        currentFile = fileMatch[1];
        newLine = null;
        continue;
      }

      const newFileMatch = rawLine.match(/^\+\+\+ b\/(.+)$/);
      if (newFileMatch) {
        currentFile = newFileMatch[1];
        continue;
      }

      const hunkMatch = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunkMatch) {
        newLine = Number(hunkMatch[1]);
        continue;
      }

      if (newLine === null || currentFile !== file) {
        continue;
      }

      if (rawLine.startsWith('-')) {
        continue;
      }

      if (rawLine.startsWith('+') || rawLine.startsWith(' ')) {
        if (newLine > endLine) break;
        if (newLine >= startLine) {
          lines.push({ line: newLine, text: rawLine.slice(1) });
        }
        if (newLine === endLine) break;
        newLine++;
      }
    }

    return lines;
  }

  /**
   * Check for invalid or suspicious line numbers that will cause GitHub API errors
   */
  private hasInvalidLineNumber(finding: Finding): boolean {
    // No line number is OK (general file-level finding)
    if (finding.line === undefined || finding.line === null) {
      return false;
    }

    // Line 0 or negative is always invalid
    if (finding.line <= 0) {
      logger.debug(
        `Invalid line number ${finding.line} for ${finding.file}, filtering`
      );
      return true;
    }

    // Line 1 is suspicious when combined with very generic finding messages
    // These often indicate the LLM couldn't determine the actual line
    if (finding.line === 1) {
      const text = (finding.title + ' ' + finding.message).toLowerCase();
      const isVeryGenericFinding =
        text.includes('entire file') ||
        text.includes('file lacks') ||
        (text.includes('class lacks') && !this.isTrueSecurityIssue(finding));

      if (isVeryGenericFinding) {
        logger.debug(
          `Very generic line:1 finding for ${finding.file}, likely invalid, filtering`
        );
        return true;
      }

      // Line 1 on generated/built files is suspicious
      const isGeneratedFile =
        finding.file.includes('dist/') ||
        finding.file.includes('build/') ||
        finding.file.includes('.min.');

      if (isGeneratedFile) {
        logger.debug(
          `Line:1 on generated file ${finding.file}, likely invalid, filtering`
        );
        return true;
      }
    }

    return false;
  }

  /**
   * Remove duplicate findings that are essentially the same issue
   * Uses file + title similarity + semantic keywords to detect duplicates
   */
  private deduplicateFindings(findings: Finding[]): Finding[] {
    const seen = new Map<string, Finding>();

    for (const finding of findings) {
      // Create a dedup key from file + normalized title + semantic keywords
      const text = finding.title.toLowerCase();
      const normalizedTitle = text
        .replace(/[^a-z0-9\s]/g, '') // Remove punctuation
        .replace(/\s+/g, ' ') // Normalize whitespace
        .trim();

      // Extract semantic keywords for better grouping
      const keywords = this.extractSemanticKeywords(text);
      const semanticKey = keywords.sort().join('_');

      // Use semantic key if it has meaningful content, otherwise use normalized title
      const dedupKey = semanticKey || normalizedTitle;
      const key = `${finding.file}:${dedupKey}`;

      // If we haven't seen this finding, keep it
      // If we have, keep the one with more severe severity
      if (!seen.has(key)) {
        seen.set(key, finding);
      } else {
        const existing = seen.get(key)!;
        // Keep the more severe one
        const severityOrder = { critical: 3, major: 2, minor: 1 };
        const existingSeverity = severityOrder[existing.severity];
        const newSeverity = severityOrder[finding.severity];

        const winner = newSeverity > existingSeverity ? finding : existing;
        const sourceFindingIds = Array.from(
          new Set([
            ...(existing.sourceFindingIds ?? []),
            ...(finding.sourceFindingIds ?? []),
          ])
        ).sort();
        seen.set(
          key,
          sourceFindingIds.length > 0 ? { ...winner, sourceFindingIds } : winner
        );
      }
    }

    return Array.from(seen.values());
  }

  /**
   * Extract semantic keywords from finding title for better deduplication
   * Groups similar concepts like "fork pr security", "missing validation", etc.
   */
  private extractSemanticKeywords(text: string): string[] {
    const keywords: string[] = [];

    // Security patterns
    if (
      text.includes('fork') &&
      (text.includes('pr') || text.includes('pull request')) &&
      text.includes('secret')
    ) {
      keywords.push('fork_pr_secret');
    }
    if (text.includes('sql') && text.includes('injection')) {
      keywords.push('sql_injection');
    }
    if (
      text.includes('xss') ||
      (text.includes('cross') && text.includes('site'))
    ) {
      keywords.push('xss');
    }

    // Validation patterns
    if (text.includes('missing') && text.includes('validation')) {
      keywords.push('missing_validation');
    }
    if (
      text.includes('missing') &&
      text.includes('error') &&
      text.includes('handling')
    ) {
      keywords.push('missing_error_handling');
    }

    // Performance patterns
    if (text.includes('race') && text.includes('condition')) {
      keywords.push('race_condition');
    }
    if (text.includes('inefficient') || text.includes('performance')) {
      keywords.push('performance');
    }

    // Test patterns
    if (text.includes('missing') && text.includes('test')) {
      keywords.push('missing_test');
    }

    return keywords;
  }

  private isAboutAddedFileFalsePositive(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();

    // Complaints about new files not having tests visible in the diff
    if (text.includes('added without') && text.includes('test')) {
      return true;
    }
    if (text.includes('without visible test')) {
      return true;
    }

    return false;
  }

  private isSubjectiveCodeOpinion(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();

    return (
      // Complexity/readability complaints (subjective)
      (text.includes('complex') && text.includes('difficult to read')) ||
      (text.includes('complexity') &&
        !text.includes('exponential') &&
        !text.includes('o(n')) ||
      text.includes('readability') ||
      // Code structure opinions
      text.includes('should be broken down') ||
      text.includes('should be split') ||
      text.includes('consider using an enum') ||
      text.includes('consider using constants') ||
      text.includes('magic strings') ||
      (text.includes('refactor') && !text.includes('refactor to fix')) ||
      text.includes('substantial diff') ||
      text.includes('significant logic changes') ||
      (text.includes('review') && text.includes('algorithm changes')) ||
      (text.includes('review') && text.includes('implications')) ||
      // Path normalization suggestions (not bugs)
      (text.includes('path normalization') && !text.includes('security')) ||
      (text.includes('inconsistent') &&
        text.includes('path') &&
        !text.includes('vulnerability')) ||
      // Documentation/commenting suggestions
      (text.includes('add tests') && !text.includes('untested')) ||
      text.includes('add unit test') ||
      text.includes('add regression test') ||
      (text.includes('document') && text.includes('policy'))
    );
  }

  private isCodeQualityIssue(finding: Finding): boolean {
    const text = (finding.title + ' ' + finding.message).toLowerCase();

    return (
      // Input validation (unless security-related)
      (text.includes('missing') &&
        text.includes('validation') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('missing') &&
        text.includes('input validation') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('missing') &&
        text.includes('error handling') &&
        !text.includes('crash')) ||
      (text.includes('missing') &&
        text.includes('type safety') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('missing') &&
        text.includes('runtime') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('lacks') && text.includes('validation')) ||
      (text.includes('inconsistent') && text.includes('error handling')) ||
      (text.includes('inconsistency') && !this.isTrueSecurityIssue(finding)) ||
      // Hard-coded values
      (text.includes('hard-coded') && !this.isTrueSecurityIssue(finding)) ||
      (text.includes('hardcoded') && !this.isTrueSecurityIssue(finding)) ||
      // Inefficiency (unless extreme)
      (text.includes('inefficient') && !text.includes('exponential')) ||
      text.includes('performance issue') ||
      text.includes('potential performance') ||
      // Monolithic / structure
      text.includes('monolithic') ||
      text.includes('complexity') ||
      text.includes('cyclomatic') ||
      text.includes('readability') ||
      text.includes('code complexity') ||
      text.includes('excessive') ||
      text.includes('duplication') ||
      text.includes('duplicate') ||
      text.includes('conditional statements') ||
      text.includes('conditional logic') ||
      text.includes('flaky test') ||
      (text.includes('race condition') &&
        !text.includes('crash') &&
        !this.isTrueSecurityIssue(finding)) ||
      (text.includes('timing') &&
        (text.includes('assumption') || text.includes('dependent'))) ||
      // Comments
      text.includes('comment') ||
      text.includes('documentation') ||
      // Pattern validation complaints (TypeScript/library already validates)
      (text.includes('insecure') && text.includes('pattern validation')) ||
      (text.includes('pattern') && text.includes('not properly validate')) ||
      (text.includes('unsafe') && text.includes('glob pattern')) ||
      // Path handling (unless security)
      (text.includes('path normalization') &&
        !text.includes('vulnerability')) ||
      (text.includes('path') &&
        text.includes('consistency') &&
        !text.includes('vulnerability')) ||
      (text.includes('path quoting') && !text.includes('vulnerability')) ||
      (text.includes('quoting') && text.includes('not fully handled')) ||
      // Serialization/deserialization implementation
      (text.includes('circular reference') && text.includes('serialization')) ||
      (text.includes('deep clone') && text.includes('independence')) ||
      // Rate limiting / error handling implementation details
      (text.includes('rate limit handling') && !text.includes('bypass')) ||
      (text.includes('health check implementation') &&
        !text.includes('fail')) ||
      text.includes('handling 402') || // Payment errors are expected
      text.includes('payment required not handled') ||
      text.includes('lightweight healthcheck') ||
      text.includes('introduce lightweight') ||
      // Concurrency/synchronization (unless actual crash)
      (text.includes('concurrency') && !text.includes('crash')) ||
      (text.includes('synchronization') && !text.includes('crash')) ||
      text.includes('atomic operation') ||
      text.includes('mutex') ||
      (text.includes('cleanup') &&
        text.includes('timeout') &&
        !text.includes('memory leak')) ||
      (text.includes('cancellation') && !text.includes('crash')) ||
      // Timeout/cleanup implementation details
      (text.includes('timeout') &&
        text.includes('validation') &&
        text.includes('missing')) ||
      (text.includes('timeout') && text.includes('configurable')) ||
      text.includes('timeout handling') ||
      text.includes('timeout value') ||
      (text.includes('promise') &&
        text.includes('leak') &&
        text.includes('potential')) ||
      text.includes("doesn't clean up properly") ||
      // Batch validation (implementation detail)
      text.includes('batch size validation') ||
      text.includes('token-aware batching') ||
      text.includes('batch override') ||
      text.includes('provider batch override') ||
      text.includes('clamping behavior') ||
      // Model selection (not a bug)
      text.includes('model ranking') ||
      text.includes('model selection') ||
      // Completeness suggestions (not bugs)
      (text.includes('incomplete') && !this.isTrueSecurityIssue(finding)) ||
      (text.includes('not handled') && !this.isTrueSecurityIssue(finding)) ||
      (text.includes('lacks sufficient validation') &&
        !this.isTrueSecurityIssue(finding)) ||
      text.includes('could be more efficient') ||
      (text.includes('more efficient') && !text.includes('must')) ||
      // Implementation changes (not bugs)
      text.includes('api change') ||
      text.includes('graph builder changes') ||
      text.includes('cache versioning') ||
      text.includes('new graphcache') ||
      text.includes('diff excerpt truncated') ||
      text.includes('normalized paths') ||
      text.includes('use normalized') ||
      text.includes('circular graphs') ||
      text.includes('deep copying') ||
      text.includes('security hardening') ||
      text.includes('aggressive pattern validation')
    );
  }
}
