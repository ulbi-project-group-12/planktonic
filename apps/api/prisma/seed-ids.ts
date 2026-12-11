// Fixed ids shared by the development seeds (seed.ts, seed-long-channel.ts): they keep every
// seed idempotent — re-running updates the same rows instead of duplicating them. The load users
// of UL-425 get UUIDv5 ids from their number instead (seed-uuid.ts), so any count stays stable.
export const TEST_CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
export const LONG_CHANNEL_ID = '00000000-0000-7000-8000-000000000006';
export const OWNER_USER_ID = '00000000-0000-7000-8000-000000000002';
export const WORKSPACE_ID = '00000000-0000-7000-8000-000000000003';
export const PROJECT_ID = '00000000-0000-7000-8000-000000000004';
export const MEMBER_USER_ID = '00000000-0000-7000-8000-000000000005';
