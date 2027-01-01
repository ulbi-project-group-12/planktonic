-- UL-848: the place of a request in the line and the sweep of lost jobs read only the QUEUED rows;
-- without this index each read goes through every AI request there ever was. A plain CREATE INDEX
-- blocks writes to the table (not reads) while it builds: the table holds at most a month of finished
-- requests, so that is a moment. The previous version is not affected.

-- CreateIndex
CREATE INDEX "ai_requests_queued_idx" ON "ai_requests"("priority", "created_at", "id") WHERE (status = 'QUEUED'::ai_request_status);
