import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';

export interface ProjectInterface {
  id: string;
  project_id: string;
  /** The API path the project serves, as `/api/assets` (a prefix) or `/api/assets/*`. Never a bare word. */
  path: string;
  description: string;
  created_at: string;
}

export interface NewProjectInterface {
  projectId: string;
  path: string;
  description?: string;
}

const PATH = /^\/[a-z0-9._~!$&'()*+,;=:@[\]-]+(?:\/[a-z0-9._~!$&'()*+,;=:@[\]-]+)*\/?\*?$/i;

/** The API paths a registered project exposes — the 接口契约 the impact rules match requirement text against. */
export class ProjectInterfaceRepository {
  constructor(private readonly db: Sqlite.Database) {}

  add(input: NewProjectInterface): ProjectInterface {
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    if (!PATH.test(path)) {
      throw new Error('A project interface path must look like /api/assets or /api/assets/*');
    }
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (description.length > 500) throw new Error('A project interface description exceeds 500 characters');
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO project_interfaces(id, project_id, path, description, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, input.projectId, path, description, now);
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new Error('This project already declares that interface path');
      }
      throw error;
    }
    return this.find(id)!;
  }

  find(id: string): ProjectInterface | null {
    return (this.db.prepare('SELECT * FROM project_interfaces WHERE id = ?').get(id) ?? null) as ProjectInterface | null;
  }

  /** The project's paths, sorted, for the impact rules and the page. */
  forProject(projectId: string): ProjectInterface[] {
    return this.db.prepare(
      'SELECT * FROM project_interfaces WHERE project_id = ? ORDER BY path ASC',
    ).all(projectId) as ProjectInterface[];
  }

  remove(id: string): boolean {
    return this.db.prepare('DELETE FROM project_interfaces WHERE id = ?').run(id).changes === 1;
  }
}
