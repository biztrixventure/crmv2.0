import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
// Tabs and dialogs are fetched when first opened (utils/lazyRetry.js).
import { lazyScreen, lazyRetry } from '../utils/lazyRetry';
import { useHistoryTab } from '../hooks/useHistoryTab';
import { useShellLayout } from '../hooks/useShellLayout';
import { Shield, Building2, Clock, FileText, ArrowRight, PhoneCall, Star, Hash, CalendarDays, Info, ListChecks, ScrollText, HelpCircle, ClipboardCheck, CreditCard, Headphones, ClipboardList , GraduationCap } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useVersionCheck } from '../hooks/useVersionCheck';
import UpdateBanner from '../components/UI/UpdateBanner';
import ChromeTabs from '../components/UI/ChromeTabs';
import DotGridBg from '../components/UI/DotGridBg';
import { useTheme } from '../contexts/ThemeContext';
import { useNavigate, useLocation } from 'react-router-dom';
import { AppHeader } from '../components/Layout';
import EngagementBanners from '../components/Engagement/EngagementBanners';
import ModuleNavLinks from '../components/Modules/ModuleNavLinks';
import { useNotifications } from '../hooks/useNotifications';
import { useFormFields } from '../hooks/useFormFields';
import { useNavFocus } from '../contexts/FocusContext';
import { dispositionTabs, isPostDateDispo } from '../utils/dispositions';
import client from '../api/client';
import DevCredit from '../components/DevCredit';
import { CalendarClock, AlertTriangle } from 'lucide-react';
const PaymentRemindersPanel = lazyScreen(() => import('../components/Payments/PaymentRemindersPanel'));
const ComplianceDncReport = lazyScreen(() => import('../components/Shared/ComplianceDncReport'));
const CardValidator = lazyScreen(() => import('../components/Shared/CardValidator'));
import { useFeatureFlags } from '../contexts/FeatureFlagsContext';
import { useReportAccess } from '../hooks/useReportAccess';

const CompaniesTab = lazyScreen(() => import('../components/Compliance/CompaniesTab'));
const QueueTab = lazyScreen(() => import('../components/Compliance/QueueTab'));
const SalesTab = lazyScreen(() => import('../components/Compliance/SalesTab'));
const TransfersTab = lazyScreen(() => import('../components/Compliance/TransfersTab'));
const CallbacksTab = lazyScreen(() => import('../components/Compliance/CallbacksTab'));
const ReviewsTab = lazyScreen(() => import('../components/Compliance/ReviewsTab'));
const CallbackNumbersTab = lazyScreen(() => import('../components/Compliance/CallbackNumbersTab'));
const BulkStatusUpdate = lazyScreen(() => import('../components/Compliance/BulkStatusUpdate'));
const EventsCalendar = lazyScreen(() => import('../components/Calendar/EventsCalendar'));
const ComplianceInfoModal = lazyScreen(() => import('../components/Compliance/ComplianceInfoModal'), null);
const ScriptManager = lazyScreen(() => import('../components/Admin/ScriptManager/ScriptManager'));
const FAQManager = lazyScreen(() => import('../components/Admin/FAQManager/FAQManager'));
const CallQuestionsManager = lazyScreen(() => import('../components/Compliance/CallQuestionsManager'));
const RecordingReviewTab = lazyScreen(() => import('../components/Compliance/RecordingReviewTab'));
const QaAdminTab = lazyScreen(() => import('../components/Compliance/QaAdminTab'));
const DoubleSoldTab = lazyScreen(() => import('../components/Compliance/DoubleSoldTab'));
const BatchInbox = lazyScreen(() => import('../components/Distribution/BatchInbox'));
const QuizManager = lazyScreen(() => import('../components/Quiz/QuizManager'));
const MyQuizzes = lazyScreen(() => import('../components/Quiz/MyQuizzes'));
// Training portal (mig 311) -- the same component the staff and manager shells
// mount. Compliance is usually who runs it, via the superadmin designation.
const TrainingPortal = lazyScreen(() => import('../components/Training/TrainingPortal'));
// My HR (stage 2): the compliance manager's own record, payslips, leave,
// attendance and expense claims -- same component every shell mounts.
import useExternalModules  from '../hooks/useExternalModules';
import { IdCard, BarChart3, Headset } from 'lucide-react';
// Company Reports (mig 332) -- per-agent performance, any company (compliance is estate-wide).
const CompanyReports = lazyScreen(() => import('../components/Reports/CompanyReports'));
const SupportReports = lazyScreen(() => import('../components/Support/SupportReports'));

const CODE_TABS = [
  { key: 'companies',   label: 'Companies',          icon: Building2 },
  { key: 'calendar',    label: 'Calendar',           icon: CalendarDays },
  { key: 'company_reports', label: 'Agent Reports',  icon: BarChart3 },
  { key: 'queue',       label: 'Review Queue',       icon: Clock },
  // Retention desk (mig 356): saved customers waiting for final approval, the
  // support agents' reports and call log, and their client assignment.
  { key: 'support',     label: 'Support Desk',       icon: Headset },
  { key: 'payments',    label: 'Payments at Risk',   icon: AlertTriangle },
  { key: 'sales',       label: 'All Sales',          icon: FileText },
  { key: 'rec_review',  label: 'Recording Review',   icon: Headphones },
  { key: 'batches',     label: 'Batches',            icon: Building2 },
  { key: 'bulk_status', label: 'Bulk Status Update', icon: ListChecks },
  { key: 'transfers',   label: 'Transfers',          icon: ArrowRight },
  { key: 'double_sold', label: 'Duplicate Sold',     icon: AlertTriangle },
  { key: 'callbacks',   label: 'Callbacks',          icon: PhoneCall },
  { key: 'reviews',     label: 'Call Reviews',       icon: Star },
  { key: 'numbers',     label: 'Call Numbers',       icon: Hash },
  { key: 'scripts',     label: 'Scripts & Rebuttals', icon: ScrollText },
  { key: 'faqs',        label: 'FAQs',               icon: HelpCircle },
  { key: 'questions',   label: 'Call Questions',     icon: ClipboardCheck },
  { key: 'dnc',         label: 'DNC Check',          icon: Shield, flag: 'tool_blacklist_lookup' },
  { key: 'card_validator', label: 'Card Validator',  icon: CreditCard, flag: 'tool_card_validator' },
  { key: 'qa_admin',    label: 'QA Department',      icon: ClipboardCheck, perm: 'manage_qa_department' },
  { key: 'quizzes',     label: 'Quizzes',            icon: ClipboardList },
  { key: 'my_quizzes',  label: 'My Quizzes',         icon: ClipboardList },
  // Training (mig 311). Compliance is who the portal is usually run by -- the
  // superadmin designation (User Control Center -> Modules -> Training) points
  // one compliance manager at named companies, and this tab is where they do it.
  { key: 'training',    label: 'Training',           icon: GraduationCap },
];

// ── Two-tier navigation (UX cleanup) ─────────────────────────────────────────
// 18 flat tabs were unusable — group them into 6 task-shaped clusters. This is
// pure chrome: tab KEYS, content rendering, admin layout (useShellLayout),
// deep-links and persistence are untouched. Tabs the admin layout hides simply
// drop out of their group; a key we don't recognize (future tabs) lands in
// "More" so nothing can ever disappear.
const TAB_GROUPS = [
  { id: 'overview', label: 'Overview',        icon: Building2,      keys: ['companies', 'calendar', 'company_reports'] },
  { id: 'review',   label: 'Compliance Work', icon: Clock,          keys: ['queue', 'support', 'rec_review', 'payments', 'double_sold', 'bulk_status'] },
  { id: 'records',  label: 'Records',         icon: FileText,       keys: ['sales', 'transfers', 'callbacks'] },
  // Batches owns upload → assign → dispositions; Assigned Numbers / Number
  // Assignment are retired from the nav (their keys still render if deep-linked).
  { id: 'numbers',  label: 'Numbers',         icon: Hash,           keys: ['batches', 'numbers'] },
  { id: 'quality',  label: 'Quality',         icon: Star,           keys: ['reviews', 'qa_admin', 'questions', 'scripts', 'faqs', 'quizzes', 'my_quizzes', 'training'] },
  { id: 'tools',    label: 'Tools',           icon: Shield,         keys: ['dnc', 'card_validator'] },
];

// Compliance tab -> the readonly-admin tick that governs it (config/adminTabs.js).
const RO_TAB_NAV = { sales: 'cc-sales', transfers: 'cc-transfers', callbacks: 'cc-callbacks', qa_admin: 'cc-qa' };

const ComplianceShell = () => {
  const { user, logout, updateUser, hasPermission, roTabAllowed } = useAuth();
  const { theme, toggleTheme }       = useTheme();
  const navigate = useNavigate();
  const notifHook = useNotifications();
  const updateAvailable = useVersionCheck();
  const { isEnabledStrict } = useFeatureFlags();
  // Connections (mig 348): HR / QA run in another app for this company. The
  // header's ModuleNavLinks carries the link out; My HR / QA Department drop
  // out of the tabs. Flags off (the default) = nothing changes.
  const ext = useExternalModules();
  const extHr = !!ext.hr;
  const extQa = !!ext.qa;
  const reportAccess = useReportAccess(user?.id);

  // Layer admin override onto the code-defined catalog. Feature-gated tabs
  // (e.g. DNC) drop out unless their flag is on for this company — but superadmin
  // always sees them (superadmin bypasses feature gating everywhere).
  const isSuperadmin = user?.role === 'superadmin';
  const { applyTabs: applyComplianceLayout, defaultTab: complianceDefaultTab } = useShellLayout('compliance');
  // A readonly admin arrives from the admin sidebar (Records / QA Department).
  // The tabs a superadmin unticked for them stay out of this shell too; a tab
  // with no tick of its own follows the shell. roTabAllowed is true for
  // everyone who is not a readonly admin.
  const isReadonlyAdmin = user?.role === 'readonly_admin';
  const TABS = useMemo(
    () => applyComplianceLayout(CODE_TABS.filter(t =>
      (!RO_TAB_NAV[t.key] || roTabAllowed(RO_TAB_NAV[t.key])) &&
      (!t.flag || isSuperadmin || isEnabledStrict(t.flag)) &&
      (!t.perm || isSuperadmin || (isReadonlyAdmin && RO_TAB_NAV[t.key]) || hasPermission(t.perm)) &&
      // Company Reports: gone for a person a superadmin switched it off for.
      (t.key !== 'company_reports' || !reportAccess || reportAccess.can) &&
      !(extHr && t.key === 'my_hr') &&
      !(extQa && t.key === 'qa_admin'))),
    [applyComplianceLayout, isEnabledStrict, isSuperadmin, isReadonlyAdmin, roTabAllowed, hasPermission, reportAccess, extHr, extQa],
  );

  // Dynamic disposition tabs (e.g. "Post Date") — one per non-"sale" disposition
  // the admin configured on the sale-disposition form field. Renaming a
  // disposition in Form Builder retitles the tab automatically.
  const { fields: dispoFields, fetchFields } = useFormFields();
  useEffect(() => { fetchFields(); }, [fetchFields]);
  const dispoTabs = useMemo(() => dispositionTabs(dispoFields), [dispoFields]);

  // Honor an initial-tab hint passed via router state (the AdminPanel sidebar
  // links straight into specific tabs, e.g. "All Sales", so superadmin lands on
  // the right view instead of always on Companies).
  const location = useLocation();
  const initialTab = TABS.find(t => t.key === location.state?.tab)?.key
    || complianceDefaultTab(TABS)
    || TABS[0]?.key
    || 'companies';
  // `persist: false` on purpose: this shell's tab has never been remembered
  // across reloads, and this change is about the back stack, not about quietly
  // giving it a restore behaviour it never had. What it DOES gain is a real
  // history entry per tab switch, so an installed-PWA edge swipe goes back a
  // tab instead of dismissing the app.
  const [activeTab, setActiveTab]   = useHistoryTab(null, initialTab, { persist: false });

  // Reconcile activeTab when admin layout hides the persisted tab key.
  // Dynamic disposition tabs (dispo:*) are exempt — they aren't in TABS.
  useEffect(() => {
    if (activeTab.startsWith('dispo:')) return;
    if (TABS.length && !TABS.some(t => t.key === activeTab)) {
      const fallback = complianceDefaultTab(TABS) || TABS[0]?.key;
      // `replace`: a reconcile is a correction, not a place the user went, so
      // it must not become an entry that swiping back lands on and re-bounces.
      if (fallback) setActiveTab(fallback, { replace: true });
    }
  }, [TABS, activeTab, complianceDefaultTab]);
  const [tabInit, setTabInit]       = useState({});
  const [infoOpen, setInfoOpen]     = useState(false);

  // Group the (admin-filtered, admin-ordered) TABS into the fixed clusters,
  // preserving the layout's order inside each group. Unknown keys → "More".
  const groups = useMemo(() => {
    const groupOf = new Map();
    TAB_GROUPS.forEach(g => g.keys.forEach(k => groupOf.set(k, g.id)));
    const byId = Object.fromEntries(TAB_GROUPS.map(g => [g.id, { ...g, tabs: [] }]));
    const more = { id: 'more', label: 'More', icon: ListChecks, tabs: [] };
    TABS.forEach(t => { const gid = groupOf.get(t.key); (gid ? byId[gid] : more).tabs.push(t); });
    const list = TAB_GROUPS.map(g => byId[g.id]).filter(g => g.tabs.length);
    if (more.tabs.length) list.push(more);
    return list;
  }, [TABS]);

  // The group that owns the active tab (dispo:* tabs live beside All Sales).
  const dispoHostId = useMemo(
    () => groups.find(g => g.tabs.some(t => t.key === 'sales'))?.id || groups[0]?.id,
    [groups],
  );
  const activeGroupId = useMemo(() => {
    if (activeTab.startsWith('dispo:')) return dispoHostId;
    return groups.find(g => g.tabs.some(t => t.key === activeTab))?.id || groups[0]?.id;
  }, [groups, activeTab, dispoHostId]);
  const activeGroup = groups.find(g => g.id === activeGroupId);

  // Report the active section to the assistant for section-specific guidance.
  useEffect(() => { window.crmAssistant?.setSection?.(activeTab); }, [activeTab]);

  // Notification deep-link: a clicked notification (bell or OS push) sets a
  // focus target → jump to the matching tab so the record is in view + the row
  // self-highlights (useFocusHighlight) for ~5s.
  const focus = useNavFocus();
  // ONE jump per notification. TABS is rebuilt on every render (its memo
  // depends on isEnabledStrict / hasPermission, which are new functions each
  // render), so this effect runs on every render -- and the focus target lives
  // for five minutes. Without the guard, every tab the user clicked in those
  // five minutes was pulled straight back to the notification's tab. It only
  // showed once "sale awaiting review" / "sale approved" actually reached the
  // bell (2026-12-11); before that there was rarely a sale notification to click.
  const jumpedFor = useRef(null);
  useEffect(() => {
    if (!focus) return;
    if (jumpedFor.current === focus.ts) return;
    // batch + qa were missing: this shell has both tabs, so a batch_received or
    // qa_review notification resolved to a kind nobody here consumed.
    const KIND_TAB = { sale: 'sales', transfer: 'transfers', callback: 'callbacks', number: 'numbers', batch: 'batches', qa: 'qa_admin' };
    const tab = KIND_TAB[focus.kind];
    // Marked done only once the tab exists: TABS can still be loading on a cold open.
    if (tab && TABS.some(t => t.key === tab)) { jumpedFor.current = focus.ts; setActiveTab(tab); }
    else if (!tab) jumpedFor.current = focus.ts;
  }, [focus, TABS]);
  const [companyList, setCompanyList] = useState([]);
  const [loadingCo, setLoadingCo]   = useState(false);

  const loadCompanies = useCallback(async () => {
    setLoadingCo(true);
    try {
      const res = await client.get('compliance/companies');
      setCompanyList(res.data.companies || []);
    } catch { /* non-critical */ } finally { setLoadingCo(false); }
  }, []);

  useEffect(() => { loadCompanies(); }, [loadCompanies]);

  // Cross-tab navigation: CompaniesTab "View Sales" → SalesTab pre-filtered
  const navigateTo = useCallback((tab, init = {}) => {
    setTabInit(init);
    setActiveTab(tab);
  }, []);

  const handleLogout = () => { logout(); navigate('/login'); };

  return (
    <div className="min-h-screen relative" style={{ backgroundColor: 'var(--color-bg)' }}>
      <DotGridBg />
      {updateAvailable && <UpdateBanner />}
      <AppHeader
        title="Compliance"
        logo={
          <div className="w-10 h-10 rounded-lg flex items-center justify-center"
            style={{ background: 'var(--gradient-sidebar)' }}>
            <Shield className="text-white" size={22} />
          </div>
        }
        companyLogoUrl={user?.company_logo_url}
        theme={theme} onThemeToggle={toggleTheme}
        userEmail={user?.email}
        userRole={user?.role_name || 'Compliance Manager'}
        onLogout={handleLogout}
        user={user} onUpdateUser={updateUser}
        notifications={notifHook.notifications}
        unreadCount={notifHook.unreadCount}
        onMarkRead={notifHook.markRead}
        onMarkAllRead={notifHook.markAllRead}
        onDeleteNotification={notifHook.deleteNotification}
        onClearNotifications={notifHook.clearAll}
        onBrandClick={() => (isSuperadmin || isReadonlyAdmin) ? navigate('/admin') : setActiveTab(complianceDefaultTab(TABS) || TABS[0]?.key || 'companies')}
      />

      {/* Accounting / People. Renders nothing unless the server says this

          person can reach one -- a designation (mig 290) is invisible to a

          client-side permission check, so the link has to be asked for. */}

      <ModuleNavLinks className="px-4 sm:px-6 lg:px-8 pt-3 relative z-10" />

      <EngagementBanners />
      <main className="w-full px-4 sm:px-6 lg:px-8 xl:px-10 py-6 sm:py-8 relative z-10">

        {/* Two-tier nav: 6 task groups on top, the active group's tabs below.
            Clicking a group jumps straight to its first tab (no dead clicks). */}
        {/* `basis-full` below `sm` pushes "Numbers info" onto its own line
            instead of letting it eat ~140px out of the tab strip on a phone —
            with flex-1 the tabs shrank rather than the button wrapping. */}
        <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
          <ChromeTabs variant="chrome" className="basis-full sm:basis-0 sm:flex-1 min-w-0"
            items={groups.map(g => ({
              key: g.id, label: g.label, icon: g.icon,
              count: g.tabs.length > 1 ? g.tabs.length + (g.id === dispoHostId ? dispoTabs.length : 0) : null,
            }))}
            value={activeGroupId}
            onChange={gid => { const g = groups.find(x => x.id === gid); if (g?.tabs[0]) setActiveTab(g.tabs[0].key); }} />
          {user?.role === 'superadmin' && (
            <button onClick={() => setInfoOpen(true)} title="What do these numbers mean?"
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold transition-colors flex-shrink-0"
              style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', backgroundColor: 'var(--color-surface)' }}>
              <Info size={15} /> Numbers info
            </button>
          )}
        </div>

        {/* Second tier — the active group's tabs (+ dispo tabs beside All Sales). */}
        {activeGroup && (activeGroup.tabs.length > 1 || (activeGroupId === dispoHostId && dispoTabs.length > 0)) && (
          <ChromeTabs variant="pill" size="sm" className="mt-4 mb-6"
            items={[
              ...activeGroup.tabs.map(t => ({ key: t.key, label: t.label, icon: t.icon })),
              ...(activeGroupId === dispoHostId ? dispoTabs.map(d => ({ key: `dispo:${d.value}`, label: d.label, icon: CalendarClock })) : []),
            ]}
            value={activeTab}
            onChange={setActiveTab} />
        )}
        {/* single-tab group still needs its bottom margin */}
        {activeGroup && activeGroup.tabs.length <= 1 && !(activeGroupId === dispoHostId && dispoTabs.length > 0) && <div className="mb-3" />}

        {infoOpen && <ComplianceInfoModal onClose={() => setInfoOpen(false)} />}

        {/* Tab content */}
        {activeTab === 'companies' && (
          <CompaniesTab
            companyList={companyList}
            loading={loadingCo}
            onRefresh={loadCompanies}
            onNavigate={navigateTo}
          />
        )}
        {activeTab === 'company_reports' && <CompanyReports />}
        {activeTab === 'support' && <SupportReports />}
        {activeTab === 'calendar' && (
          <EventsCalendar canEdit={false} />
        )}
        {activeTab === 'queue' && (
          <QueueTab companyList={companyList} />
        )}
        {activeTab === 'sales' && (
          <SalesTab
            key={`${tabInit.company || 'all'}:${tabInit.status || ''}`}
            companyList={companyList}
            initCompany={tabInit.company || ''}
            initStatus={tabInit.status || ''}
          />
        )}
        {/* Disposition tab content — same SalesTab, scoped to one disposition. */}
        {activeTab.startsWith('dispo:') && (
          <SalesTab
            key={activeTab}
            companyList={companyList}
            disposition={activeTab.slice(6)}
            isPostDate={isPostDateDispo(activeTab.slice(6))}
          />
        )}
        {activeTab === 'rec_review' && <RecordingReviewTab companyList={companyList} />}
        {activeTab === 'batches' && <BatchInbox />}
        {activeTab === 'payments' && <PaymentRemindersPanel />}
        {activeTab === 'dnc' && <ComplianceDncReport />}
        {activeTab === 'card_validator' && <CardValidator />}
        {activeTab === 'qa_admin' && <QaAdminTab />}
        {activeTab === 'double_sold' && <DoubleSoldTab />}
        {activeTab === 'bulk_status' && <BulkStatusUpdate />}
        {activeTab === 'transfers' && (
          <TransfersTab
            key={`${tabInit.company || 'all'}:${tabInit.status || ''}`}
            companyList={companyList}
            initCompany={tabInit.company || ''}
            initStatus={tabInit.status || ''}
          />
        )}
        {activeTab === 'callbacks' && (
          <CallbacksTab companyList={companyList} />
        )}
        {activeTab === 'reviews' && (
          <ReviewsTab companyList={companyList} />
        )}
        {activeTab === 'numbers' && (
          <CallbackNumbersTab companyList={companyList} />
        )}
        {/* Full knowledge-base CRUD — compliance manages scripts/rebuttals + FAQs
            for every audience (fronter + closer + both), same as the superadmin. */}
        {activeTab === 'scripts' && <ScriptManager />}
        {activeTab === 'faqs'    && <FAQManager />}
        {activeTab === 'questions' && <CallQuestionsManager />}
        {activeTab === 'quizzes'    && <QuizManager />}
        {activeTab === 'my_quizzes' && <MyQuizzes />}
        {activeTab === 'training'   && <TrainingPortal />}
        <DevCredit />
      </main>
    </div>
  );
};

export default ComplianceShell;
