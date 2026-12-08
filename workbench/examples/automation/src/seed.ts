export const ENVIRONMENTS = ['dev', 'test', 'prod'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface AutomationJob {
  id: string;
  name: string;
  command: string;
  environment: Environment;
}

export interface AutomationRun {
  runId: string;
  jobId: string;
  status: 'succeeded';
  output: string;
  environment: Environment;
}

/** Fixed sandbox jobs. Commands are inert strings; nothing is executed. REQ-001 v2: each job owns one environment. */
const SEED_JOBS: readonly AutomationJob[] = [
  { id: 'job-001', name: 'deploy-web', command: 'deploy --dry-run', environment: 'prod' },
  { id: 'job-002', name: 'rotate-logs', command: 'rotate --dry-run', environment: 'dev' },
];

/** A fresh copy per application instance, so two fixtures can never share mutable rows. */
export function seedJobs(): AutomationJob[] {
  return SEED_JOBS.map(job => ({ ...job }));
}
