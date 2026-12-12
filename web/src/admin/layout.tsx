import { useQuery } from '@tanstack/react-query';
import { Navigate, Outlet, useLocation } from '@tanstack/react-router';
import { profileQuery } from '../api/queries';
import { SectionLayout } from '../components/ui/section-layout';
import { InsecureHTTPNotice } from './notices';
import { adminGroups, adminSectionFor } from './sections';
import '../settings/settings.css';
import './admin.css';

export function AdminLayout() {
  const { data: user } = useQuery(profileQuery);
  const { pathname } = useLocation();
  if (!user) return null;
  if (!user.is_admin) return <Navigate to="/mail" replace />;
  const section = adminSectionFor(pathname);
  // The list route shows Users & invites beside the list on desktop.
  const wide = section ? section.wide : true;
  return (
    <>
      <header className="workspace-heading settings-heading">
        <h1>{section ? section.label : 'Admin'}</h1>
      </header>
      <InsecureHTTPNotice />
      <SectionLayout title="Admin" home="/admin" current={section?.id ?? null} fallback="users"
        groups={adminGroups} testID="admin-layout">
        <div className="admin-content account-page" data-width={wide ? 'wide' : 'narrow'}><Outlet /></div>
      </SectionLayout>
    </>
  );
}
