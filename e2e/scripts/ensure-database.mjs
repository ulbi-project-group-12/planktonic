import pg from 'pg';

const target = process.env.DATABASE_URL;
if (!target) throw new Error('DATABASE_URL is not set');

const targetUrl = new URL(target);
const database = decodeURIComponent(targetUrl.pathname.replace(/^\//, ''));
if (!/^[A-Za-z0-9_]+$/.test(database)) {
  throw new Error('The e2e database name may contain only letters, digits and underscores');
}

const adminUrl = new URL(targetUrl);
adminUrl.pathname = '/postgres';
const client = new pg.Client({ connectionString: adminUrl.toString() });
await client.connect();
try {
  const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
  if (existing.rowCount === 0) {
    await client.query(`CREATE DATABASE "${database}"`);
    console.log(`e2e database ${database} created`);
  }
} finally {
  await client.end();
}
