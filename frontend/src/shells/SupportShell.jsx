// ============================================================================
// SupportShell -- the support agent's home (/support, role level
// `support_agent`, mig 355-356).
//
// Thin on purpose: the REAL AppHeader on top (bell, chat, mail, profile,
// logout -- the same one every shell carries, so a support agent does not lose
// their notifications), and the classic-looking desk underneath it. All of the
// desk lives in components/Support.
// ============================================================================
import { useState, useEffect, lazy, Suspense } from 'react';
// Tabs and dialogs are fetched when first opened (utils/lazyRetry.js).
import { lazyScreen, lazyRetry } from '../utils/lazyRetry';
import { useNavigate } from 'react-router-dom';
import { Headset } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { useNotifications } from '../hooks/useNotifications';
import { useVersionCheck } from '../hooks/useVersionCheck';
import { getRoleRoute } from '../utils/roleRouting';
import { AppHeader } from '../components/Layout';
import PollPopup from '../components/Engagement/PollPopup';
import UpdateBanner from '../components/UI/UpdateBanner';
import SupportWorkspace from '../components/Support/SupportWorkspace';
const SupportReports = lazyScreen(() => import('../components/Support/SupportReports'));
import { useSupportManager } from '../hooks/useSupportManager';
import client from '../api/client';

// The same lazy panel every other shell mounts, so the tool cannot differ here.
const CustomerLookupPanel = lazyRetry(() => import('../components/Shared/CustomerLookupPanel'));

export default function SupportShell() {
  const { user, logout, updateUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const notifHook = useNotifications();
  const updateAvailable = useVersionCheck();
  // A support agent who is ALSO the support manager (mig 358) can flip between
  // their own desk and the admin view.
  const supportManager = useSupportManager(user?.id);
  const [view, setView] = useState('desk');

  // Customer Lookup is switched on per person (User Control Center -> Customer
  // Lookup). The token cannot know that, so the shell asks -- the same call
  // StaffShell and ManagerShell make.
  const [lookupAccess, setLookupAccess] = useState(null);
  useEffect(() => {
    let dead = false;
    client.get('customer-lookup/my-access')
      .then(r => { if (!dead) setLookupAccess(r.data); })
      .catch(() => { if (!dead) setLookupAccess(null); });
    return () => { dead = true; };
  }, [user?.id]);
  const canLookup = !!lookupAccess?.any;

  const views = [
    ['desk', 'My Desk'],
    ...(canLookup ? [['lookup', 'Customer Lookup']] : []),
    ...(supportManager ? [['reports', 'Support Reports']] : []),
  ];

  const handleLogout = () => { logout(); navigate('/login'); };

  return (
    <div className="min-h-screen" style={{ backgroundColor: '#f0f0f0' }}>
      {updateAvailable && <UpdateBanner />}
      <PollPopup />
      <AppHeader
        title="Customer Support"
        logo={
          <div className="w-10 h-10 rounded-lg flex items-center justify-center" style={{ background: 'var(--gradient-sidebar)' }}>
            <Headset className="text-white" size={22} />
          </div>
        }
        companyLogoUrl={user?.company_logo_url}
        theme={theme} onThemeToggle={toggleTheme}
        userEmail={user?.email}
        userRole={user?.role_name || user?.role}
        onLogout={handleLogout}
        user={user} onUpdateUser={updateUser}
        notifications={notifHook.notifications}
        unreadCount={notifHook.unreadCount}
        onMarkRead={notifHook.markRead}
        onMarkAllRead={notifHook.markAllRead}
        onDeleteNotification={notifHook.deleteNotification}
        onClearNotifications={notifHook.clearAll}
        onBrandClick={() => navigate(getRoleRoute(user?.role))}
      />
      {views.length > 1 && (
        <div className="flex gap-2 px-4 pt-3">
          {views.map(([k, label]) => (
            <button key={k} type="button" onClick={() => setView(k)} aria-pressed={view === k}
              className="px-3 py-1.5 rounded text-sm font-semibold border"
              style={view === k
                ? { background: '#1f4e8c', color: '#fff', borderColor: '#1f4e8c' }
                : { background: '#fff', color: '#222', borderColor: '#999' }}>
              {label}
            </button>
          ))}
        </div>
      )}
      {/* Each view re-checks its own gate: a switched-off tool must not keep
          rendering for whoever was parked on it. */}
      {supportManager && view === 'reports' ? <SupportReports />
        : canLookup && view === 'lookup' ? (
          // The lookup tool keeps the CRM's own look (theme tokens), on its own
          // panel, like in the other shells. It is not part of the classic desk.
          <div className="p-4">
            <div className="rounded-lg p-4" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
              <Suspense fallback={<div className="p-6 text-sm">Loading...</div>}>
                <CustomerLookupPanel access={lookupAccess} />
              </Suspense>
            </div>
          </div>
        ) : <SupportWorkspace />}
    </div>
  );
}
