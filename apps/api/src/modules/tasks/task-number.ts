import { apiError } from '../../core/errors/api-error.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

/**
 * The project-local number part of a composite task key under this route's project. A key of
 * another well-formed project is a missing task here, exactly like a number nobody took.
 */
export function taskNumberForProject(projectKey: string, taskKey: string): number {
  if (!taskKey.startsWith(`${projectKey}-`)) {
    throw apiError(404, 'task.not_found');
  }
  const number = Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
  if (number > POSTGRES_INT4_MAX) throw apiError(404, 'task.not_found');
  return number;
}
