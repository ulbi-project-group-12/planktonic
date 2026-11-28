/**
 * Project types mirror the MSW mock until UL-146 lands the contract in @app/contracts —
 * then they go away in favour of the generated client types.
 */
export interface ProjectSummary {
  id: string;
  name: string;
  key: string;
  description: string | null;
}

export interface ProjectListResponse {
  items: ProjectSummary[];
  /**
   * The api answers "may the caller create a project here?" ('project.create' is OWNER/ADMIN
   * in ADR-0002). The UI only reads the flag — it never reimplements the matrix.
   */
  canCreate: boolean;
}

export interface CreateProjectRequest {
  name: string;
  key: string;
  description?: string;
}
