-- UL-807: tasks of people removed from a workspace before UL-771 are still assigned to them. Take
-- the assignee off, as the removal does now: bump the version, so an open card that still shows
-- the old assignee gets a conflict and not a silent overwrite, and write the same ASSIGNEE event.
--
-- The actor of the event is SYSTEM with no id: the schema has it for changes no person made, and
-- who removed the member back then was not recorded.
--
-- Safe while the api serves: one statement, row locks only, on the affected tasks alone and in id
-- order, like the removals. Memberships are read without a lock, so nothing waits for this while
-- it waits for a task. A task reassigned while we wait for its row no longer joins its old
-- assignee and is skipped. A second run finds nothing to do.
WITH "stale" AS (
  SELECT t."id", u."id" AS "assignee_id", u."name" AS "assignee_name"
  FROM "tasks" t
  JOIN "projects" p ON p."id" = t."project_id"
  JOIN "users" u ON u."id" = t."assignee_id"
  WHERE NOT EXISTS (
    SELECT 1 FROM "workspace_members" wm
    WHERE wm."workspace_id" = p."workspace_id" AND wm."user_id" = t."assignee_id"
  )
  ORDER BY t."id"
  FOR UPDATE OF t
), "cleared" AS (
  UPDATE "tasks" t
  SET "assignee_id" = NULL, "version" = t."version" + 1
  FROM "stale" s
  WHERE t."id" = s."id"
  RETURNING t."id", s."assignee_id", s."assignee_name"
)
INSERT INTO "task_events" ("task_id", "actor_type", "actor_id", "kind", "before", "after")
SELECT "id", 'SYSTEM', NULL, 'ASSIGNEE',
  jsonb_build_object('id', "assignee_id", 'name', "assignee_name"), 'null'::jsonb
FROM "cleared"
ORDER BY "id";
