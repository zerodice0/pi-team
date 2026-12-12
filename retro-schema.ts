import { Type, type Static, type TSchema } from 'typebox';
import { Check, Clean, Errors } from 'typebox/value';
import { retroLimits, retroSchemaVersion, reviewStates } from './retro-export.ts';
import { leadBashParts, leadWorkKinds, leadWorkSampleLimit } from './lead-bash.ts';
import { skillSearchMethods } from './skill-hits.ts';
import { briefHeadings, reportHeadings } from './brief-report.ts';
import { reworkCauses } from './quality.ts';

const number = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const label = (maxLength = 255) => Type.String({ minLength: 1, maxLength, pattern: '^[^\\x00-\\x1f\\x7f]+$' });
const path = label(4096);
const iso = Type.String({ pattern: '^(?:[+-]\\d{6}|\\d{4})-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' });
const counts = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(key => [key, count])) as Record<K, typeof count>;
const table = <T extends TSchema>(item: T, maxItems = retroLimits.all) => ({
  total: count, omitted: count, items: Type.Array(item, { maxItems }),
});
const timing = { turns: count, cost: number, compactions: count };
const totals = { ...timing, runs: count, runsWithCompactionCount: count };
const participant = { team: label(), member: label(), role: label() };
const evidence = { ...participant, path, line: positive };
const bySide = Type.Object(counts(['lead', 'member']));
const signals = Type.Object(table(Type.String({ minLength: 1, maxLength: 400 }), retroLimits.signals));

const enumeration = <const K extends string>(items: readonly K[]) => Type.Enum([...items]);
const mode = enumeration(['main', 'worktree', 'unknown']);
const optionalCounts = (keys: readonly string[]) => Object.fromEntries(keys.map(key => [key, Type.Optional(count)]));
const leadWork = Type.Object({
  ...counts(['research', 'edits', 'shell', 'build', 'test', 'acceptance', 'git', 'watch', 'mixedWork', 'mixedActivity', 'mixedCoordination', 'legacyCoordination']),
  checks: Type.Optional(Type.Object(counts(['merge', 'shortTest', 'acceptance']))),
  mixedParts: Type.Object(optionalCounts(leadBashParts)),
  evidence: Type.Object(table(Type.Object({ member: label(), kind: enumeration(leadWorkKinds), tool: label(), turn: count,
    path: Type.Optional(path), line: Type.Optional(positive), callId: Type.Optional(label()),
  }), leadWorkSampleLimit)),
});

// Project untrusted reports onto the public export fields, including at nested levels.
const schema = Type.Object({
  schemaVersion: Type.Literal(retroSchemaVersion), host: label(),
  window: Type.Object({ since: iso, until: iso, timeZone: label(), bases: Type.Object({ drafts: label(), runs: label(), sessions: label() }) }),
  coverage: Type.Object({
    ...counts(['registeredMainTeams', 'knownMainTeams', 'teamsWithRunsOrDrafts', 'sessionsRead', 'unreadableDirectories',
      'unreadableParticipantRecords', 'sessionsUnreadable', 'malformedLines', 'untimedEntries', 'runStatsWithoutSessionRef']),
    ...optionalCounts(['sessionsResolvedViaArchive', 'sessionsNotFound', 'sessionReadErrors', 'sessionsWithoutReference']),
    missingSessions: Type.Object(table(Type.Object({ ...participant, path: Type.Optional(path),
      reason: Type.Optional(enumeration(['not-found', 'read-error', 'no-reference'])) }))),
  }),
  worktreeDrafts: Type.Object({ ...table(Type.Object({ team: label(), path, savedAt: iso,
    saved: Type.Object({ runs: count, turns: count, cost: number, signals }),
    current: Type.Object({ ...totals, ...counts(['measuredSessions', 'savedStatsFallback', 'directLeadCalls']), leadWork: Type.Optional(leadWork),
      signals: Type.Object({ ...signals.properties, basis: Type.Optional(Type.Array(enumeration(['saved', 'measured', 'mixed']), { maxItems: retroLimits.signals })) }) }),
  })), savedTotals: Type.Object({ runs: count, cost: number }) }),
  mainActivity: Type.Object({ memberStatsOnly: Type.Literal(true), ...counts(['activeTeams', 'teamsWithRuns', 'inProgress']),
    startedInWindow: Type.Object(totals), overlappingWindow: Type.Object(totals),
    teams: Type.Object(table(Type.Object({ team: label(), ...totals }))),
  }),
  runTotals: Type.Object(totals),
  roleTotals: Type.Object(table(Type.Object({ role: label(), ...totals }))),
  sessionTotals: Type.Object({ lead: Type.Object(timing), member: Type.Object(timing), ...counts(['sessionsWithActivity', 'leadSessions', 'memberSessions']) }),
  expensiveRuns: Type.Object(table(Type.Object({ ...participant, path: Type.Optional(path), startedAt: iso, endedAt: iso,
    state: label(), mode: Type.Union([Type.Literal('main'), Type.Literal('worktree'), Type.Literal('unknown')]), ...timing, compactions: Type.Optional(count),
  }))),
  expensiveSessionWindows: Type.Object(table(Type.Object({ ...participant, path, ...timing }))),
  checkpointNotices: Type.Object(table(Type.Object({ ...participant, path: Type.Optional(path), at: iso,
    ...timing, level: positive, mailId: label(), lastOutputAt: Type.Optional(count),
  }))),
  toolErrors: Type.Object({ count, bySide, kinds: Type.Object(table(Type.Object({
    kind: Type.String({ pattern: '^[\\w.-]{1,80}:[\\w.-]{1,80}$' }), count, bySide,
    examples: Type.Object(table(Type.Object(evidence), 2 * retroLimits.evidence)),
  }))) }),
  checks: Type.Object({
    brief: Type.Object({ ...counts(['complete', 'partial', 'notStandard', 'fileReference', 'unavailable', 'remeasured']), missing: Type.Object(counts(briefHeadings)), missingInForm: Type.Optional(Type.Object(counts(briefHeadings))),
      mainMode: Type.Optional(count), modeUnknown: Type.Optional(count),
      content: Type.Optional(Type.Object(counts(['notAssessed', 'externalUnverified', 'unavailable']))) }),
    report: Type.Object({ ...counts(['complete', 'incomplete', 'silent', 'unfinished', 'unavailable', 'remeasured', 'structured', 'failed', 'notRun', 'unmet']),
      missing: Type.Object(counts(reportHeadings)),
      format: Type.Optional(Type.Object(counts(['proseComplete', 'proseIncomplete', 'proseUnknown', 'structuredValid', 'structuredInvalid', 'structuredOpen']))) }),
    examples: Type.Object(table(Type.Object({ ...evidence, kind: label(),
      briefContent: Type.Optional(enumeration(['notAssessed', 'externalUnverified', 'unavailable'])),
      proseMissing: Type.Optional(Type.Array(enumeration(reportHeadings), { maxItems: reportHeadings.length })),
      missing: Type.Array(Type.String({ enum: [...briefHeadings, ...reportHeadings] }), { maxItems: briefHeadings.length }),
    }))),
  }),
  skillUse: Type.Object({ ...table(Type.Object({ role: label(), name: label(), ...counts(['listedRuns', 'unlistedUseRuns', 'coreRuns', 'fullReadRuns']),
    sources: Type.Object(Object.fromEntries(['role', 'optional', 'repository', 'instructions', 'other', 'unknown'].map(key => [key, Type.Optional(count)]))),
    reads: Type.Object({ ...counts(['full', 'partial', 'reference', 'partialReference', 'scripts']), rereadAfterResume: Type.Optional(count) }),
  })), unresolvedNames: Type.Optional(count) }),
  // Optional so a report from a host that has not recorded team_skills calls yet still validates.
  skillSearch: Type.Optional(Type.Object({ calls: count, uses: count, unsearched: count, minUses: positive, comparable: Type.Boolean(),
    groups: Type.Array(Type.Object({ method: enumeration(skillSearchMethods), ...counts(['calls', 'uses', 'hit1', 'hit3', 'hitLimit', 'notShown']) }),
      { maxItems: skillSearchMethods.length }) })),
  reviews: Type.Optional(Type.Object({ ...table(Type.Object({ team: label(), mode, state: enumeration(reviewStates),
    ...counts(['completedRuns', 'endedWithoutReport', 'inProgress', 'attempts', 'failedStarts']) })), counts: Type.Object(counts(reviewStates)) })),
  // Optional: a host without request linking omits it, and an absent value is unknown, not zero.
  // Observations of delegated requests; never added to runTotals or sessionTotals, which already include the same cost.
  requests: Type.Optional(Type.Object({
    ...table(Type.Object({ ...evidence, origin: enumeration(['user', 'teamGoal', 'automaticResume']), startedAt: Type.Optional(iso), startedBeforeWindow: Type.Boolean(),
      coordination: Type.Object({ ...timing, turnsWithoutCost: count }), memberCost: number, knownCost: number, unknownRounds: count, unlinkedDelegations: count, failedLaunches: count, costComplete: Type.Boolean(),
      rounds: Type.Object(table(Type.Object({ runId: label(), role: label(), kind: enumeration(['run', 'resume']), resumedFrom: Type.Optional(label()), state: Type.Optional(label()),
        cost: Type.Optional(number), turns: Type.Optional(count), startedAt: Type.Optional(iso), endedAt: Type.Optional(iso), endedAfterWindow: Type.Optional(Type.Literal(true)),
        quality: Type.Optional(Type.Object({
          firstResult: Type.Optional(Type.Object({ accepted: Type.Optional(Type.Boolean()), reworkRounds: Type.Optional(count), reworkCauses: Type.Optional(Type.Array(enumeration(reworkCauses), { maxItems: retroLimits.all })), userRejectedOrReverted: Type.Optional(Type.Boolean()),
            followUp: Type.Optional(Type.Boolean()), reviewerP0: Type.Optional(count), reviewerP1: Type.Optional(count), candidateRework: Type.Optional(Type.Union([Type.Literal(0), Type.Literal(1)])) })),
          verification: Type.Optional(Type.Object(counts(['failed', 'notRun', 'unmet']))),
        })),
      }), retroLimits.rounds)),
    }), retroLimits.all),
    coverage: Type.Object({ ...counts(['orchestratorSessions', 'delegatingRequests', 'linkedRounds', 'duplicateRounds', 'roundsWithoutRecord', 'roundsEndedAfterWindow', 'roundsWithoutCost', 'unlinkedDelegations', 'failedLaunches']),
      requestsSeen: Type.Object(counts(['user', 'teamGoal', 'automaticResume'])) }),
    notAddedToTotals: Type.Literal(true),
  })),
  sequentialReadOverlap: Type.Object(table(Type.Object({ team: label(), role: label(), first: label(), next: label(), shared: count, smaller: count,
    firstPath: Type.Optional(path), nextPath: Type.Optional(path),
  }))),
});

function consistentTables(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const { total, omitted, items } = value as { total?: number; omitted?: number; items?: unknown[] };
  if (items && total !== items.length + omitted!) return false;
  return Object.values(value).every(consistentTables);
}

export type RetroReport = Static<typeof schema>;

type ReportFailure = { kind: 'truncated-json' | 'invalid-json' | 'schema-version' | 'schema' | 'window'; detail: string };

function endedEarly(error: unknown, length: number) {
  if (!(error instanceof SyntaxError)) return false;
  // Node's JSON parser also reports an end position for incomplete strings, escapes and containers.
  // Use its position, not the input's last character: syntax errors inside an open object aren't truncation.
  const at = / in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
  return error.message === 'Unexpected end of JSON input' || (at !== null && Number(at[1]) === length);
}

export function checkRetroReport(text: string, since: Date, until: Date): { report: RetroReport } | ReportFailure {
  let data: unknown;
  try { data = JSON.parse(text); }
  catch (error) {
    return endedEarly(error, text.length) ? { kind: 'truncated-json', detail: 'truncated retrospective JSON' }
      : { kind: 'invalid-json', detail: 'invalid retrospective JSON' };
  }
  try {
    const version = data !== null && typeof data === 'object' && 'schemaVersion' in data ? data.schemaVersion : undefined;
    if (typeof version === 'number' && version !== retroSchemaVersion) {
      return { kind: 'schema-version', detail: `retrospective schema version mismatch (received ${version}, expected ${retroSchemaVersion})` };
    }
    if (!Check(schema, data)) {
      const path = Errors(schema, data)[0]?.instancePath;
      return { kind: 'schema', detail: `retrospective schema mismatch${path ? ` at ${path}` : ''}` };
    }
    const report = Clean(schema, data);
    if (!consistentTables(report)) return { kind: 'schema', detail: 'retrospective schema mismatch (inconsistent table totals)' };
    if (data.window.since !== since.toISOString() || data.window.until !== until.toISOString()) {
      return { kind: 'window', detail: 'retrospective time window mismatch' };
    }
    return { report: report as RetroReport };
  } catch { return { kind: 'schema', detail: 'retrospective schema mismatch' }; }
}

export function validateRetroReport(text: string, since: Date, until: Date): RetroReport | undefined {
  const result = checkRetroReport(text, since, until);
  if ('report' in result) return result.report;
}
