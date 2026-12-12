import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  ImpactCandidateConflictError, ImpactSubtaskBindingError, RequirementNotFoundError,
  type WorkbenchDatabase,
} from '@hulane/workbench-database';
import { actorGuard } from './query-guards.js';
import { sessionFailure, type OpenCodeServers } from './opencode.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,8}$/;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** What went wrong, as a status and a fixed message. Repository internals never reach a response. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof RequirementNotFoundError) return reply.code(404).send({ error: 'Requirement not found' });
  if (error instanceof ImpactCandidateConflictError) {
    return reply.code(409).send({ error: 'The candidate changed since it was loaded; reload and retry' });
  }
  // REQ-49 删除通道守卫:分析仍被子任务绑定时 409 携带 reason 字段。
  if (error instanceof ImpactSubtaskBindingError) {
    return reply.code(409).send({ error: error.message, reason: 'subtask_binding' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Project not found') return reply.code(404).send({ error: 'Project not found' });
  if (message === 'That project is already a candidate of this analysis') {
    return reply.code(409).send({ error: message });
  }
  return reply.code(400).send({ error: 'Invalid impact request' });
}

/**
 * The impact API of WB-007: run the static rules for a requirement version, read the analyses and their candidates,
 * and let a person review them — approve or reject a candidate, edit its reasons, add one by hand or remove one.
 * The response of every read carries `approved`, the gate any later execution path must respect: pending and
 * rejected candidates never trigger anything.
 */
export function registerImpactRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, servers: () => OpenCodeServers,
): void {
  const BASE = '/api/requirements/:id/impact';

  const notFoundUnder = (reply: FastifyReply) => reply.code(404).send({ error: 'Impact analysis not found' });

  /** The analysis, only under the requirement the route names. */
  const analysisOf = (database: () => WorkbenchDatabase, requirementId: string, analysisId: string) => {
    const analysis = database().impactAnalyses.find(analysisId);
    return analysis !== null && analysis.requirement_id === requirementId ? analysis : null;
  };

  const withApproved = (database: () => WorkbenchDatabase, analysisId: string) => ({
    approved: database().impactAnalyses.approvedProjectIds(analysisId),
  });

  app.post<{ Params: { id: string }; Body: unknown }>(BASE, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const body = bodyOf(request.body);
    let versionId: string;
    if (body.version === undefined) {
      const current = database().requirements.versions(request.params.id).at(-1);
      if (current === undefined) return reply.code(404).send({ error: 'Requirement not found' });
      versionId = current.id;
    } else {
      if (typeof body.version !== 'number' || !VERSION.test(String(body.version))) {
        return reply.code(400).send({ error: 'Invalid impact request' });
      }
      const version = database().requirements.version(request.params.id, body.version);
      if (version === null) return reply.code(404).send({ error: 'Requirement version not found' });
      versionId = version.id;
    }
    try {
      const result = database().impactAnalyses.analyze(request.params.id, versionId);
      return reply.code(result.created ? 201 : 200).send({
        analysis: result.analysis, candidates: result.candidates, created: result.created,
        ...withApproved(database, result.analysis.id),
      });
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string } }>(BASE, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    return { analyses: database().impactAnalyses.list(request.params.id) };
  });

  app.get<{ Params: { id: string; analysisId: string } }>(`${BASE}/:analysisId`, async (request, reply) => {
    const requirementId = request.params.id;
    if (!UUID.test(requirementId) || !UUID.test(request.params.analysisId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    const analysis = analysisOf(database, requirementId, request.params.analysisId);
    if (analysis === null) return notFoundUnder(reply);
    return {
      analysis, candidates: database().impactAnalyses.candidatesOf(analysis.id),
      ...withApproved(database, analysis.id),
    };
  });

  // REQ-49: deletes one whole analysis — its candidates go by CASCADE, and a re-analysis of the same
  // version afterwards starts from the rules again. An analysis that is unknown, or not under the
  // requirement the route names (the analysisOf convention), is a 404; one a subtask is still bound to is
  // a 409 `subtask_binding`.
  app.delete<{ Params: { id: string; analysisId: string }; Querystring: { actor?: string } }>(
    `${BASE}/:analysisId`, async (request, reply) => {
      const requirementId = request.params.id;
      if (!UUID.test(requirementId) || !UUID.test(request.params.analysisId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid impact request' });
      }
      if (analysisOf(database, requirementId, request.params.analysisId) === null) return notFoundUnder(reply);
      try {
        return database().impactAnalyses.deleteAnalysis(request.params.analysisId)
          ? reply.code(204).send()
          : notFoundUnder(reply);
      } catch (error) { return failure(reply, error); }
    });

  app.post<{ Params: { id: string; analysisId: string }; Body: unknown }>(`${BASE}/:analysisId/candidates`,
    async (request, reply) => {
      const requirementId = request.params.id;
      if (!UUID.test(requirementId) || !UUID.test(request.params.analysisId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      if (analysisOf(database, requirementId, request.params.analysisId) === null) return notFoundUnder(reply);
      const body = bodyOf(request.body);
      if (typeof body.projectId !== 'string' || !UUID.test(body.projectId)) {
        return reply.code(400).send({ error: 'Invalid impact request' });
      }
      const reasons = Array.isArray(body.reasons) ? body.reasons : [];
      try {
        const candidate = database().impactAnalyses.addCandidate(
          request.params.analysisId, body.projectId, reasons as string[],
        );
        return reply.code(201).send(candidate);
      } catch (error) { return failure(reply, error); }
    });

  app.patch<{ Params: { id: string; analysisId: string; candidateId: string } }>(
    `${BASE}/:analysisId/candidates/:candidateId`,
    async (request, reply) => {
      const requirementId = request.params.id;
      if (!UUID.test(requirementId) || !UUID.test(request.params.analysisId) ||
          !UUID.test(request.params.candidateId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      if (analysisOf(database, requirementId, request.params.analysisId) === null) return notFoundUnder(reply);
      const body = bodyOf(request.body);
      if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1 ||
          (body.status === undefined && body.reasons === undefined)) {
        return reply.code(400).send({ error: 'Invalid impact request' });
      }
      const candidateId = request.params.candidateId;
      try {
        let candidate = database().impactAnalyses.candidate(request.params.analysisId, candidateId);
        if (candidate === null) return notFoundUnder(reply);
        if (body.status !== undefined) {
          if (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'rejected') {
            return reply.code(400).send({ error: 'Invalid impact request' });
          }
          candidate = database().impactAnalyses.setCandidateStatus(
            request.params.analysisId, candidateId, body.expectedRevision as number, body.status,
          );
        }
        if (body.reasons !== undefined) {
          if (!Array.isArray(body.reasons)) return reply.code(400).send({ error: 'Invalid impact request' });
          // A status change moved the revision forward; the reasons apply to the candidate as it is now.
          candidate = database().impactAnalyses.setCandidateReasons(
            request.params.analysisId, candidateId, candidate!.revision, body.reasons as string[],
          );
        }
        return { candidate, ...withApproved(database, request.params.analysisId) };
      } catch (error) { return failure(reply, error); }
    });

  /** The optional AI recommendation. A failure degrades to the rule result; nothing here is automatic. */
  app.post<{ Params: { id: string; analysisId: string } }>(`${BASE}/:analysisId/recommend`, async (request, reply) => {
    if (!UUID.test(request.params.id) || !UUID.test(request.params.analysisId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    try {
      const result = await servers().recommendViaAi(request.params.id, request.params.analysisId);
      const candidates = database().impactAnalyses.candidatesOf(request.params.analysisId);
      const approved = database().impactAnalyses.approvedProjectIds(request.params.analysisId);
      return { added: result.added, aiError: result.aiError ?? null, candidates, approved };
    } catch (error) { return sessionFailure(reply, error); }
  });

  app.delete<{ Params: { id: string; analysisId: string; candidateId: string } }>(
    `${BASE}/:analysisId/candidates/:candidateId`,
    async (request, reply) => {
      const requirementId = request.params.id;
      if (!UUID.test(requirementId) || !UUID.test(request.params.analysisId) ||
          !UUID.test(request.params.candidateId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      if (analysisOf(database, requirementId, request.params.analysisId) === null) return notFoundUnder(reply);
      const removed = database().impactAnalyses.removeCandidate(request.params.analysisId, request.params.candidateId);
      if (removed === false) return reply.code(404).send({ error: 'Impact candidate not found' });
      return reply.code(204).send();
    });
}
