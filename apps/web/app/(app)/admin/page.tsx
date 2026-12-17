import { redirect } from 'next/navigation';
import { routes } from '@/shared/config';

/** `/admin` itself shows nothing; the nav's first section opens instead. */
export default function AdminPage() {
  redirect(routes.adminSettings());
}
