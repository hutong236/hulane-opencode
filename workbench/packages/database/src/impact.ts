import type { Project, ProjectTags } from './projects.js';
import type { RequirementContent } from './requirements.js';

/**
 * The static impact rules of WB-007: what in a requirement's content could touch a registered project. Deterministic
 * and explainable — every match carries the rule kind, the matched value and where in the content it was seen. This
 * is the baseline result; an AI recommendation may add candidates later, and a failure there never changes this.
 */

/** One project as the rules see it: its identity, its tags and the API paths it serves. */
export interface ImpactProjectInput {
  project: Pick<Project, 'id' | 'slug' | 'name'>;
  tags: ProjectTags;
  interfaces: readonly string[];
}

/** One explainable hit: which rule matched what, and where in the requirement content. */
export interface ImpactEvidence {
  kind: 'capability' | 'dependency' | 'interface' | 'name';
  /** The matched tag, path pattern or project name. */
  value: string;
  /** Where in the content the signal came from, in the same pointer style as the diff engine. */
  pointer: string;
}

/** One project the rules would flag, best first. */
export interface ImpactMatch {
  projectId: string;
  evidence: ImpactEvidence[];
}

interface Signal { token: string; pointer: string }

const KIND_WEIGHT: Record<ImpactEvidence['kind'], number> = { capability: 3, dependency: 3, interface: 2, name: 1 };

/**
 * The content signals the rules read: lowercase word tokens (which tags, slugs and names compare against) and path
 * tokens starting with `/` (which interface patterns match). Each carries the pointer of the field it came from.
 */
export function collectContentSignals(content: RequirementContent): Signal[] {
  const signals: Signal[] = [];
  const push = (text: string, pointer: string): void => {
    const seen = new Set<string>();
    for (const token of tokenize(text)) {
      if (seen.has(token)) continue;
      seen.add(token);
      signals.push({ token, pointer });
    }
  };
  push(content.title, '/title');
  push(content.background, '/background');
  push(content.goal, '/goal');
  push(content.scope, '/scope');
  if (content.environment !== undefined) push(content.environment, '/environment');
  push(content.risk, '/risk');
  for (const criterion of content.acceptanceCriteria) {
    push(criterion.text, `/acceptanceCriteria[id=${criterion.id}]/text`);
  }
  return signals;
}

/** Words start and end with a letter or digit; paths start with `/` and keep path characters. */
function* tokenize(text: string): Generator<string> {
  const lower = text.toLowerCase();
  const word = /[a-z0-9][a-z0-9._-]*[a-z0-9]|[a-z0-9]/g;
  for (const match of lower.matchAll(word)) yield match[0];
  // A run of Chinese characters is one token: Chinese has no spaces, so a name like 网关 must be findable inside
  // a longer run, and a mixed word like 扩容cmdb must still yield its ASCII part for the tags.
  const han = /\p{Script=Han}+/gu;
  for (const match of lower.matchAll(han)) yield match[0];
  const path = /\/[a-z0-9._~!$&'()*+,;=:@[\]-]+(?:\/[a-z0-9._~!$&'()*+,;=:@[\]-]+)*/g;
  for (const match of lower.matchAll(path)) yield match[0];
}

/** `/api/assets` matches the path and anything below it; `/api/assets/*` is the same, written explicitly. */
export function interfacePathMatches(pattern: string, token: string): boolean {
  if (token === pattern) return true;
  const base = pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern;
  return token === base || token.startsWith(`${base}/`);
}

/**
 * Runs the static rules: for every project, every signal that names one of its tags, one of its interface paths, or
 * the project itself is an explainable hit. Projects with no signal are simply absent — a project without tags or
 * interfaces can never be flagged by the rules.
 */
export function matchImpact(content: RequirementContent, projects: readonly ImpactProjectInput[]): ImpactMatch[] {
  const signals = collectContentSignals(content);
  const matches: ImpactMatch[] = [];
  for (const input of projects) {
    const evidence: ImpactEvidence[] = [];
    const seen = new Set<string>();
    const add = (hit: ImpactEvidence): void => {
      const key = `${hit.kind}|${hit.value}|${hit.pointer}`;
      if (seen.has(key)) return;
      seen.add(key);
      evidence.push(hit);
    };
    const tagKinds = new Map<string, ImpactEvidence['kind']>();
    for (const tag of input.tags?.capability ?? []) tagKinds.set(tag, 'capability');
    for (const tag of input.tags?.dependency ?? []) if (!tagKinds.has(tag)) tagKinds.set(tag, 'dependency');
    const name = input.project.name.toLowerCase();
    // A Chinese name is matched inside a Han run — Chinese text has no word boundaries to rely on.
    const cjkName = /\p{Script=Han}/u.test(name);
    for (const signal of signals) {
      const kind = tagKinds.get(signal.token);
      if (kind) add({ kind, value: signal.token, pointer: signal.pointer });
      for (const pattern of input.interfaces ?? []) {
        const lower = pattern.toLowerCase();
        if (signal.token.startsWith('/') && interfacePathMatches(lower, signal.token)) {
          add({ kind: 'interface', value: lower, pointer: signal.pointer });
        }
      }
      const isName = signal.token === input.project.slug.toLowerCase() || signal.token === name ||
        (cjkName && /\p{Script=Han}/u.test(signal.token) && signal.token.includes(name));
      if (isName) add({ kind: 'name', value: input.project.slug, pointer: signal.pointer });
    }
    if (evidence.length > 0) {
      evidence.sort((left, right) =>
        KIND_WEIGHT[right.kind] - KIND_WEIGHT[left.kind] ||
        (left.value < right.value ? -1 : left.value > right.value ? 1 : 0) ||
        (left.pointer < right.pointer ? -1 : 1));
      matches.push({ projectId: input.project.id, evidence });
    }
  }
  // Best first: most evidence, then the strongest kind, then the registry's own order is not available here, so the
  // project id decides ties. Deterministic on the same input, always.
  matches.sort((left, right) =>
    right.evidence.length - left.evidence.length ||
    KIND_WEIGHT[right.evidence[0].kind] - KIND_WEIGHT[left.evidence[0].kind] ||
    (left.projectId < right.projectId ? -1 : 1));
  return matches;
}

/** One candidate's reasons as the human-readable lines a page shows and a user may edit. */
export function evidenceToReasons(evidence: readonly ImpactEvidence[]): string[] {
  const label: Record<ImpactEvidence['kind'], string> = {
    capability: '能力标签',
    dependency: '服务依赖',
    interface: '接口路径',
    name: '项目名称',
  };
  return evidence.map(hit => `${label[hit.kind]}「${hit.value}」命中 ${hit.pointer}`);
}
