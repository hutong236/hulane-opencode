import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SuiteDefinition } from './suites/req-001.js';

/**
 * The reporter (D6): at the end of a run it writes `junit.xml` (the generic `<testsuites>` shape, no extra
 * dependency) and `report.json` into `<dataDirectory>/test-reports/<runId>/`, and returns the sha256 of both
 * files — the DB stores the directory and the hashes, the API serves the files only after re-verifying them.
 */

export interface ReportCase {
  caseId: string;
  title: string;
  service: string;
  status: 'passed' | 'failed' | 'skipped';
  error: string | null;
  durationMs: number | null;
}

export interface ReportInput {
  runId: string;
  suite: SuiteDefinition;
  codeCommitSha: string;
  contractSha256: string | null;
  services: Record<string, unknown>;
  injection: string;
  startedAt: string;
  finishedAt: string;
  status: 'succeeded' | 'failed' | 'error';
  cases: ReportCase[];
}

export interface WrittenReport {
  reportDir: string;
  reportJsonSha256: string;
  reportJunitSha256: string;
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function seconds(ms: number | null): string {
  return ((ms ?? 0) / 1000).toFixed(3);
}

export function buildJunitXml(input: ReportInput): string {
  const total = input.cases.length;
  const failures = input.cases.filter(entry => entry.status === 'failed').length;
  const skipped = input.cases.filter(entry => entry.status === 'skipped').length;
  const duration = new Date(input.finishedAt).getTime() - new Date(input.startedAt).getTime();
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xmlEscape(input.suite.suiteId)}" tests="${total}" failures="${failures}"` +
      ` skipped="${skipped}" time="${seconds(duration)}">`,
    `  <testsuite name="${xmlEscape(input.suite.suiteId)} v${input.suite.suiteVersion}"` +
      ` tests="${total}" failures="${failures}" skipped="${skipped}" time="${seconds(duration)}"` +
      ` timestamp="${xmlEscape(input.startedAt)}">`,
  ];
  for (const entry of input.cases) {
    lines.push(`    <testcase name="${xmlEscape(entry.caseId)} ${xmlEscape(entry.title)}"` +
      ` classname="${xmlEscape(entry.service)}" time="${seconds(entry.durationMs)}">`);
    if (entry.status === 'failed' && entry.error !== null) {
      lines.push(`      <failure message="${xmlEscape(entry.error.slice(0, 300))}">${xmlEscape(entry.error)}</failure>`);
    }
    if (entry.status === 'skipped') {
      lines.push(`      <skipped message="${xmlEscape(entry.error ?? 'skipped')}"/>`);
    }
    lines.push('    </testcase>');
  }
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return lines.join('\n');
}

export function buildReportJson(input: ReportInput): string {
  return JSON.stringify({
    run_id: input.runId,
    suite_id: input.suite.suiteId,
    suite_version: input.suite.suiteVersion,
    code_commit_sha: input.codeCommitSha,
    contract_sha256: input.contractSha256,
    services: input.services,
    injection: input.injection,
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    status: input.status,
    totals: {
      total: input.cases.length,
      passed: input.cases.filter(entry => entry.status === 'passed').length,
      failed: input.cases.filter(entry => entry.status === 'failed').length,
      skipped: input.cases.filter(entry => entry.status === 'skipped').length,
    },
    cases: input.cases.map(entry => ({
      case_id: entry.caseId, title: entry.title, service: entry.service, status: entry.status,
      error: entry.error, duration_ms: entry.durationMs,
    })),
  }, null, 2);
}

/** Writes both report files and returns their hashes; the DB row only ever points at verified bytes. */
export function writeReports(dataDirectory: string, input: ReportInput): WrittenReport {
  const reportDir = join(dataDirectory, 'test-reports', input.runId);
  mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  const junit = buildJunitXml(input);
  const reportJson = buildReportJson(input);
  writeFileSync(join(reportDir, 'junit.xml'), junit, { mode: 0o600 });
  writeFileSync(join(reportDir, 'report.json'), reportJson, { mode: 0o600 });
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  return { reportDir, reportJsonSha256: sha256(reportJson), reportJunitSha256: sha256(junit) };
}
