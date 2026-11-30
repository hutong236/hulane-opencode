import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function projectIdOf(request: { params: unknown }, reply: FastifyReply): string | null {
  const id = (request.params as { id?: string }).id;
  if (typeof id !== 'string' || !UUID.test(id)) {
    void reply.code(400).send({ error: 'Invalid project ID' });
    return null;
  }
  return id;
}

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The project signals the impact rules read (WB-007): the capability/dependency tags and the interface paths a
 * project exposes. The tags are replaced as a whole under the project's revision, like a rename; interfaces are
 * added and removed one by one.
 */
export function registerProjectSignalRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  app.get<{ Params: { id: string } }>('/api/projects/:id/tags', async (request, reply) => {
    const id = projectIdOf(request, reply);
    if (id === null) return reply;
    const tags = database().projects.tags(id);
    if (tags === null) return reply.code(404).send({ error: 'Project not found' });
    return tags;
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/api/projects/:id/tags', async (request, reply) => {
    const id = projectIdOf(request, reply);
    if (id === null) return reply;
    const body = bodyOf(request.body);
    if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1) {
      return reply.code(400).send({ error: 'Invalid project tags request' });
    }
    try {
      const tags = database().projects.updateTags(id, body.expectedRevision as number, {
        capability: body.capability as string[],
        dependency: body.dependency as string[],
      });
      if (tags === null) return reply.code(409).send({ error: 'Project changed since it was loaded' });
      return tags;
    } catch {
      return reply.code(400).send({ error: 'Invalid project tags' });
    }
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/interfaces', async (request, reply) => {
    const id = projectIdOf(request, reply);
    if (id === null) return reply;
    if (database().projects.find(id) === null) return reply.code(404).send({ error: 'Project not found' });
    return { interfaces: database().projectInterfaces.forProject(id) };
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/projects/:id/interfaces', async (request, reply) => {
    const id = projectIdOf(request, reply);
    if (id === null) return reply;
    if (database().projects.find(id) === null) return reply.code(404).send({ error: 'Project not found' });
    const body = bodyOf(request.body);
    try {
      const created = database().projectInterfaces.add({
        projectId: id, path: body.path as string, description: body.description as string | undefined,
      });
      return reply.code(201).send(created);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('already declares')) return reply.code(409).send({ error: message });
      return reply.code(400).send({ error: 'Invalid interface path' });
    }
  });

  app.delete<{ Params: { id: string; interfaceId: string } }>('/api/projects/:id/interfaces/:interfaceId',
    async (request, reply) => {
      const id = projectIdOf(request, reply);
      if (id === null) return reply;
      const interfaceId = (request.params as { interfaceId?: string }).interfaceId;
      if (typeof interfaceId !== 'string' || !UUID.test(interfaceId)) {
        return reply.code(400).send({ error: 'Invalid interface ID' });
      }
      const row = database().projectInterfaces.find(interfaceId);
      if (row === null || row.project_id !== id) return reply.code(404).send({ error: 'Interface not found' });
      database().projectInterfaces.remove(interfaceId);
      return reply.code(204).send();
    });
}
