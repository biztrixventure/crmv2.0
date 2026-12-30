// ============================================================================
// QAHomeShell -- where a QA login lands now that QA is out of the CRM.
//
// QA v1 and QA v2 were removed on 2026-12-20: the QA work is done in its own
// app. The QA USERS stay, because they still talk to the floor here. So this
// shell is the shared AppHeader -- chat, mail, the notification bell, the
// profile card, logout -- and one card pointing at the QA app. Nothing else.
//
// The address comes from GET /external-modules (QA_APP_URL on the server), the
// same source the "QA" link in the other shells uses.
// ============================================================================
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Building2, ClipboardCheck, ExternalLink, MessagesSquare } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { useNotifications } from '../hooks/useNotifications';
import { useVersionCheck } from '../hooks/useVersionCheck';
import client from '../api/client';
import { AppHeader } from '../components/Layout';
import PollPopup from '../components/Engagement/PollPopup';
import DotGridBg from '../components/UI/DotGridBg';
import UpdateBanner from '../components/UI/UpdateBanner';
import DevCredit from '../components/DevCredit';

const DEFAULT_QA_URL = 'https://qa.vertexpakistan.com';

export default function QAHomeShell() {
  const { user, logout, updateUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const notifHook = useNotifications();
  const updateAvailable = useVersionCheck();
  const [qaUrl, setQaUrl] = useState(DEFAULT_QA_URL);

  useEffect(() => {
    let dead = false;
    client.get('external-modules')
      .then((r) => { if (!dead && r.data?.qa_url) setQaUrl(r.data.qa_url); })
      .catch(() => { /* the default address stands */ });
    return () => { dead = true; };
  }, []);

  const handleLogout = () => { logout(); navigate('/login'); };

  return (
    <div className="min-h-screen relative" style={{ backgroundColor: 'var(--color-bg)' }}>
      <DotGridBg />
      {updateAvailable && <UpdateBanner />}
      <PollPopup />

      <AppHeader
        title="Quality"
        logo={
          <div className="w-10 h-10 rounded-lg flex items-center justify-center"
            style={{ background: 'var(--gradient-sidebar)' }}>
            <Building2 className="text-white" size={22} />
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
      />

      <main className="w-full px-4 sm:px-6 lg:px-8 py-10 relative z-10">
        <div className="max-w-xl mx-auto rounded-2xl p-6 sm:p-8 text-center"
          style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
          <div className="w-12 h-12 rounded-xl mx-auto mb-4 flex items-center justify-center"
            style={{ backgroundColor: 'var(--color-primary-50, #eff6ff)' }}>
            <ClipboardCheck size={24} style={{ color: 'var(--color-primary-600)' }} />
          </div>
          <h1 className="text-lg font-bold" style={{ color: 'var(--color-text)' }}>
            Quality reviews are in the QA app
          </h1>
          <p className="text-sm mt-2" style={{ color: 'var(--color-text-secondary)' }}>
            Calls are reviewed and scored in the QA app now. Open it to do your reviews.
          </p>
          <a href={qaUrl} target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-2 mt-5 px-4 py-2 rounded-lg text-sm font-semibold text-white"
            style={{ backgroundColor: 'var(--color-primary-600)' }}>
            Open the QA app <ExternalLink size={15} />
          </a>
          <p className="text-sm mt-6 pt-5 flex items-center justify-center gap-2"
            style={{ color: 'var(--color-text-secondary)', borderTop: '1px solid var(--color-border)' }}>
            <MessagesSquare size={16} />
            Chat, mail and your notifications are in the bar at the top.
          </p>
        </div>
        <DevCredit />
      </main>
    </div>
  );
}
