import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { useHistoryTab } from "../hooks/useHistoryTab";
// Each admin tab is its own file, fetched when the tab is first opened: the
// panel used to ship every tab (1.2 MB) before it could paint the dashboard.
import { lazyRetry } from "../utils/lazyRetry";
import { useNavFocus } from "../contexts/FocusContext";
import { useAuth } from "../contexts/AuthContext";
import { useCopyGuard } from "../hooks/useCopyGuard";
import { roBeacon } from "../utils/roActivityBeacon";
import { useVersionCheck } from "../hooks/useVersionCheck";
import UpdateBanner from "../components/UI/UpdateBanner";
import { useTheme } from "../contexts/ThemeContext";
import { useNavigate } from "react-router-dom";
import DevCredit from "../components/DevCredit";
import AdminHeader from "../components/Admin/Layout/AdminHeader";
import AdminSidebar from "../components/Admin/Layout/AdminSidebar";
import { CompanyManagement } from "../components/Admin/CompanyManagement";
const TeamManager = lazyRetry(() => import("../components/Admin/Teams/TeamManager"));
const QuotaReport = lazyRetry(() => import("../components/Teams/QuotaReport"));
import { useNotifications } from "../hooks/useNotifications";
import AdminAnalyticsDashboard from "../components/Admin/AdminAnalyticsDashboard";
const LeadIntelligence = lazyRetry(() => import("../components/Admin/LeadIntelligence"));
const CustomerProfile = lazyRetry(() => import("../components/Admin/CustomerProfile/CustomerProfile"));
const FormBuilder = lazy(() => import("../components/Admin/FormBuilder/FormBuilder"));
const CustomerLookupPanel = lazy(() => import("../components/Shared/CustomerLookupPanel"));
const FeatureFlagsManager = lazyRetry(() => import("../components/Admin/FeatureFlagsManager"));
const FAQManager = lazyRetry(() => import("../components/Admin/FAQManager/FAQManager"));
const ScriptManager = lazyRetry(() => import("../components/Admin/ScriptManager/ScriptManager"));
const QuizManager = lazyRetry(() => import("../components/Quiz/QuizManager"));
// Training portal (mig 311) -- one component, every shell. See
// components/Training/TrainingPortal.jsx.
const TrainingPortal = lazyRetry(() => import("../components/Training/TrainingPortal"));
const BulkUploadHub = lazyRetry(() => import("../components/Admin/BulkUploader/BulkUploadHub"));
const AnnouncementsManager = lazyRetry(() => import("../components/Admin/Engagement/AnnouncementsManager"));
const MarqueeManager = lazyRetry(() => import("../components/Admin/Engagement/MarqueeManager"));
const PollsManager = lazyRetry(() => import("../components/Admin/Engagement/PollsManager"));
const SpiffManager = lazyRetry(() => import("../components/Admin/Engagement/SpiffManager"));
const ChatAdmin = lazyRetry(() => import("../components/Admin/Chat/ChatAdmin"));
const DataAnalyzer = lazyRetry(() => import("../components/Admin/DataAnalyzer/DataAnalyzer"));
const DataCleanup = lazyRetry(() => import("../components/Admin/DataCleanup/DataCleanup"));
const VicidialAdmin = lazyRetry(() => import("../components/Admin/Vicidial/VicidialAdmin"));
// Every OTHER dialer (CallTools and anything else with a webhook) — mig 320.
const DialerHub = lazyRetry(() => import("../components/Admin/Dialers/DialerHub"));
const TaskBoardsAdmin = lazyRetry(() => import("../components/Admin/TaskBoards/TaskBoardsAdmin"));
const VehicleManager = lazyRetry(() => import("../components/Admin/Vehicles/VehicleManager"));
const ClientsPlansHub = lazyRetry(() => import("../components/Admin/ClientsPlans/ClientsPlansHub"));
const BusinessRulesHub = lazyRetry(() => import("../components/Admin/BusinessRules/BusinessRulesHub"));
const BlacklistSettings = lazyRetry(() => import("../components/Admin/Blacklist/BlacklistSettings"));
const ReadonlyAdminManager = lazyRetry(() => import("../components/Admin/ReadonlyAdmins/ReadonlyAdminManager"));
const UserControlCenter = lazyRetry(() => import("../components/Admin/UserControlCenter"));
const EgressGovernance = lazyRetry(() => import("../components/Admin/EgressGovernance/EgressGovernance"));
const IpAccessManager = lazyRetry(() => import("../components/Admin/IpAccess/IpAccessManager"));
const BrandingManager = lazyRetry(() => import("../components/Admin/Branding/BrandingManager"));
const AppearanceManager = lazyRetry(() => import("../components/Admin/Appearance/AppearanceManager"));
const PwaManager = lazyRetry(() => import("../components/Admin/Pwa/PwaManager"));
// Connections (mig 348): API keys + webhooks for other apps, and the HR / QA
// "runs in another app" switches.
const ConnectionsManager = lazyRetry(() => import("../components/Admin/Connections/ConnectionsManager"));
import { useFeatureFlags } from "../contexts/FeatureFlagsContext";
const EventsCalendar = lazyRetry(() => import("../components/Calendar/EventsCalendar"));
import EngagementBanners from "../components/Engagement/EngagementBanners";
const PaymentRemindersPanel = lazyRetry(() => import("../components/Payments/PaymentRemindersPanel"));
import ActivityPanel from "../components/Admin/ActivityPanel";
const BatchInbox = lazyRetry(() => import("../components/Distribution/BatchInbox"));
const NoteShortcodesManager = lazyRetry(() => import("../components/Numbers/NoteShortcodesManager"));
import client from "../api/client";
import DotGridBg from "../components/UI/DotGridBg";
import { Loading } from "../components/UI/kit";
import AdminHub from "../components/Admin/Layout/AdminHub";
const CompanyReports = lazyRetry(() => import("../components/Reports/CompanyReports"));
const SupportReports = lazyRetry(() => import("../components/Support/SupportReports"));
const ClientInvoices = lazyRetry(() => import("../components/Admin/ClientInvoices"));
import { resolveHub, HUB_MEMBER_IDS, ADMIN_HUBS } from "../config/adminHubs";

// ============================================================================
// AdminPanel — main component
// ============================================================================
const AdminPanel = () => {
  const { user, logout, hasPermission, roTabAllowed, roNoCopy, roFlag } = useAuth();
  const rootRef = useRef(null);
  const { isEnabled } = useFeatureFlags();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const updateAvailable = useVersionCheck();
  // Same localStorage key it always used — the tab choice still survives a
  // reload. What is new is that changing tabs now leaves a history entry, so
  // the iOS edge swipe has somewhere to go back to instead of dismissing the
  // installed app. See useHistoryTab for the measurement behind this.
  const [activeTab, setActiveTab]     = useHistoryTab("biztrix.adminTab", "dashboard");
  // Two separate things, deliberately. `sidebarOpen` is the DESKTOP collapse
  // toggle (lg+). `mobileNavOpen` is the off-canvas drawer below lg and always
  // starts closed — it used to share one flag defaulting to true, which is why
  // a 390px phone opened with 256px of sidebar and 82px of content.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const notifHook = useNotifications();

  const handleLogout = () => { logout(); navigate("/login"); };

  const isReadOnly = user?.role === 'readonly_admin';

  // Copy-protection: when the SuperAdmin turns on `no_copy` for this RO, the
  // shell root carries the `copy-locked` class (CSS user-select:none) from the
  // FIRST paint — governance rides on the user object synchronously, so there
  // is no flash. useCopyGuard adds the JS block layer + reports blocked copies.
  useCopyGuard(roNoCopy, rootRef, (kind) => roBeacon.copyBlocked(kind));

  // Navigation telemetry for readonly_admin (soft, best-effort) — the SuperAdmin
  // sees which tabs the RO opened on the Readonly Admins → Activity timeline.
  useEffect(() => { if (isReadOnly) roBeacon.install(); }, [isReadOnly]);
  useEffect(() => { if (isReadOnly && activeTab) roBeacon.tabOpen(activeTab); }, [isReadOnly, activeTab]);
  // A persisted/deep-linked activeTab must never render a tab the SuperAdmin
  // removed — the render switch below isn't nav-gated, so bounce a disallowed
  // tab back to the dashboard (the backend still enforces the data separately).
  useEffect(() => {
    // `replace`: a bounce is a correction, not a place the user went, so it must
    // not leave a history entry that swiping back would land on and re-bounce.
    if (isReadOnly && activeTab && !roTabAllowed(activeTab)) setActiveTab('dashboard', { replace: true });
  }, [isReadOnly, activeTab, roTabAllowed, setActiveTab]);

  // ── Notification deep-link ────────────────────────────────────────────────
  // THIS WAS THE BIGGEST HALF OF "tapping a notification shows nothing".
  // AdminHeader has always called openFromNotification, which sets a focus
  // target — but this panel never read it. Every other shell (Staff, Manager,
  // Compliance) has had a target→tab effect for ages; the admin shell did not,
  // so for a superadmin a tapped notification set some state that nothing in
  // the tree was listening to. Bell and OS push were equally dead.
  //
  // An admin's RECORDS live in the Compliance shell (that is what the sidebar's
  // cross-company rows open), so a record target routes there and lets
  // ComplianceShell pick the tab — its own focus effect already does that, and
  // the router state gives it the right initial tab without waiting a frame.
  // chat + email are deliberately absent: their header launchers open a drawer
  // in place, so switching tabs underneath them would be wrong.
  const navFocus = useNavFocus();
  useEffect(() => {
    if (!navFocus) return;
    const CC_TAB  = { sale: 'sales', transfer: 'transfers', callback: 'callbacks', number: 'numbers' };
    // The readonly-admin nav id that governs each destination, so a target the
    // SuperAdmin took away from this RO does not become a back door into it.
    const CC_NAV  = { sale: 'cc-sales', transfer: 'cc-transfers', callback: 'cc-callbacks', number: 'cc-callbacks' };
    const ccTab = CC_TAB[navFocus.kind];
    if (ccTab) {
      if (roTabAllowed(CC_NAV[navFocus.kind])) navigate('/compliance', { state: { tab: ccTab } });
      return;
    }
    if (navFocus.kind === 'batch' && roTabAllowed('batches')) setActiveTab('batches');
  }, [navFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  // Allow AdminAnalyticsDashboard quick-action buttons to navigate
  useEffect(() => {
    const handler = e => setActiveTab(e.detail);
    document.addEventListener('admin-nav', handler);
    return () => document.removeEventListener('admin-nav', handler);
  }, []);

  // Tell the assistant which section is open so its guidance is section-specific.
  useEffect(() => { window.crmAssistant?.setSection?.(activeTab); }, [activeTab]);

  // readonly_admin = SuperAdmin replica without writes. UI shows the same
  // tabs the superadmin sees; the backend readonlyGuard (middleware) 403s
  // every POST/PUT/DELETE so any visible Save/Delete button is a no-op.
  // Companies inside each per-page surface respect isReadOnly individually
  // (forms/business-rules render disabled inputs, etc).
  const isSAorRO = user?.role === 'superadmin' || isReadOnly;
  const navItems = [
    { id: "dashboard",   label: "Dashboard"    },
    { id: "calendar",    label: "Calendar"     },
    // Cross-company shortcuts → ComplianceShell. RO sees them too (no writes).
    ...(isSAorRO ? [
      { id: "cc-sales",     label: "All Sales"     },
      { id: "cc-transfers", label: "All Transfers" },
      { id: "cc-callbacks", label: "All Callbacks" },
      // The QA Department shortcut was listed in the sidebar but never here, so
      // the row was filtered out and rendered for nobody.
    ] : []),
    ...(isSAorRO                                       ? [{ id: "companies",      label: "Companies"            }] : []),
    ...(isSAorRO                                       ? [{ id: "teams",          label: "Teams"                }] : []),
    // Must be listed HERE as well as in AdminSidebar — the sidebar is filtered
    // against navItems, so a row present only there renders for nobody (the
    // exact bug the QA Department shortcut hit). Read-only, so RO gets it too.
    ...(isSAorRO                                       ? [{ id: "quota_report",   label: "Quotas"               }] : []),
    // Company Reports (mig 332): per-agent performance with a company picker and
    // an All-companies comparison. Read-only, so a readonly admin gets it too --
    // the server scopes them to their governance companies.
    ...(isSAorRO                                       ? [{ id: "company-reports", label: "Company Reports"     }] : []),
    // Support / retention desk (mig 356): approvals, agent reports, call log,
    // and which clients each support agent works.
    ...(isSAorRO                                       ? [{ id: "support-reports", label: "Support Reports"     }] : []),
    // Client Invoices (mig 374): superadmin only -- the server refuses anyone else.
    ...(user?.role === 'superadmin'                    ? [{ id: "client-invoices", label: "Client Invoices"     }] : []),
    ...(isSAorRO && hasPermission('manage_forms')      ? [{ id: "forms",          label: "Form Builder"         }] : []),
    ...(hasPermission('search_sales')                  ? [{ id: "sale-search",    label: "Lead Search"          }] : []),
    ...(isSAorRO                                       ? [{ id: "customer-profiles", label: "Customer Profiles"  }] : []),
    // Superadmin only: access is implicit for them server-side, so the tab
    // always works. A readonly admin has no implicit grant and would only
    // meet a 403, so they do not get the row.
    ...(user?.role === 'superadmin'                    ? [{ id: "customer-lookup",   label: "Customer Lookup"    }] : []),
    ...(isSAorRO                                       ? [{ id: "data-analyzer",  label: "Data Analyzer"        }] : []),
    // Numbers Intelligence / Assigned Numbers / Number Assignment are retired
    // from the nav: Batches is now the one place numbers are uploaded, assigned,
    // worked and reported on. The tab ids + renderers stay so old deep-links and
    // the readonly-admin governance rows keep resolving.
    ...(user?.role === 'superadmin'                    ? [{ id: "batches",        label: "Batches"              }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "note-shortcodes",label: "Note Shortcuts"       }] : []),
    // Data Cleanup is a destructive batch tool — superadmin only (never RO).
    ...(user?.role === 'superadmin'                    ? [{ id: "data-cleanup",   label: "Data Cleanup"         }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "vicidial",       label: "VICIdial"             }] : []),
    // Every other connected dialer (CallTools, generic webhook) — mig 320.
    ...(user?.role === 'superadmin'                    ? [{ id: "dialers",        label: "Dialers"              }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "task-boards",    label: "Task Boards"          }] : []),
    ...((isSAorRO || hasPermission('manage_faqs'))     ? [{ id: "faqs",           label: "FAQs"                 }] : []),
    ...((isSAorRO || hasPermission('manage_faqs'))     ? [{ id: "scripts",        label: "Scripts"              }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "quizzes",        label: "Quizzes"              }] : []),
    ...(isSAorRO                                       ? [{ id: "training",       label: "Training"             }] : []),
    ...(isSAorRO                                       ? [{ id: "bulk-upload",    label: "Bulk Upload"          }] : []),
    ...(isSAorRO                                       ? [{ id: "announcements",  label: "Announcements"        }] : []),
    ...(isSAorRO                                       ? [{ id: "marquee",        label: "Marquee"              }] : []),
    ...(isSAorRO                                       ? [{ id: "polls",          label: "Polls"                }] : []),
    ...(isSAorRO                                       ? [{ id: "spiff",          label: "SPIFF"                }] : []),
    ...(isSAorRO                                       ? [{ id: "payments",       label: "Payment Reminders"    }] : []),
    ...(isSAorRO                                       ? [{ id: "chat",           label: "Chat Control"         }] : []),
    ...(isSAorRO                                       ? [{ id: "features",       label: "Features"             }] : []),
    ...(isSAorRO                                       ? [{ id: "business-rules", label: "Business Rules"       }] : []),
    ...(isSAorRO                                       ? [{ id: "clients-plans",  label: "Clients & Plans"      }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "blacklist",      label: "Blacklist / DNC"      }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "egress",         label: "Data Egress"          }] : []),
    // IP access control (mig 319). Superadmin only, never a readonly_admin: it
    // decides who can reach the CRM at all.
    ...(user?.role === 'superadmin'                    ? [{ id: "ip-access",      label: "IP Access"            }] : []),
    // Connections (mig 348). Superadmin only: it hands out machine access to
    // CRM data, so never a readonly_admin.
    ...(user?.role === 'superadmin'                    ? [{ id: "connections",    label: "Connections"          }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "branding",       label: "Branding & SEO"       }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "appearance",     label: "Appearance"           }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "pwa",            label: "Progressive Web App"  }] : []),
    // SuperAdmin-only management of readonly_admin users (count, nav config, create/revoke).
    ...(user?.role === 'superadmin'                    ? [{ id: "readonly-admins", label: "Readonly Admins"     }] : []),
    ...(user?.role === 'superadmin'                    ? [{ id: "user-control",   label: "User Control Center"  }] : []),
  ].filter(item => roTabAllowed(item.id));   // RO: governance.nav allowlist (null = parity); non-RO = always true

  // Fold hub members into their hub for the SIDEBAR only. A hub shows if the
  // viewer may see at least one of its members, so readonly-admin governance
  // still decides visibility per surface — it just presents as one row.
  const sidebarItems = (() => {
    const visible = new Set(navItems.map(i => i.id));
    // The three cross-company shortcuts all land in the Compliance shell, which
    // has its own Records nav — collapse them to one row, but keep the row if
    // ANY of them is permitted so a narrower RO grant still gets in.
    const CC = ['cc-sales', 'cc-transfers', 'cc-callbacks'];
    const out = [];
    const emitted = new Set();
    for (const item of navItems) {
      if (CC.includes(item.id)) {
        if (emitted.has('cc')) continue;
        emitted.add('cc');
        out.push({ id: 'cc-sales', label: 'Records', memberIds: CC.filter(id => visible.has(id)) });
        continue;
      }
      if (!HUB_MEMBER_IDS.has(item.id)) { out.push(item); continue; }
      const hub = ADMIN_HUBS.find(h => h.members.some(m => m.id === item.id));
      if (!hub || emitted.has(hub.id)) continue;
      emitted.add(hub.id);
      out.push({ id: hub.id, label: hub.label, memberIds: hub.members.map(m => m.id).filter(id => visible.has(id)) });
    }
    return out;
  })();

  // One place that maps a tab id -> its component. Hubs call this too, so a
  // grouped surface renders exactly what it rendered as a standalone tab.
  const tabElement = (id) => {
    switch (id) {
      case 'dashboard':         return <AdminAnalyticsDashboard isReadOnly={isReadOnly} user={user} />;
      case 'calendar':          return <EventsCalendar canEdit={user?.role === 'superadmin'} />;
      case 'teams':             return <TeamManager />;
      case 'quota_report':      return <QuotaReport />;
      case 'company-reports':   return <CompanyReports />;
      case 'support-reports':   return <SupportReports />;
      case 'client-invoices':   return user?.role === 'superadmin' ? <ClientInvoices /> : null;
      case 'sale-search':       return <LeadIntelligence />;
      case 'customer-profiles': return <CustomerProfile />;
      // Its own boundary, like the form builder: without one the lazy chunk
      // suspends up to the router and the whole admin page blinks to a spinner.
      case 'customer-lookup':   return (
        <Suspense fallback={<Loading variant="rows" rows={6} label="Loading customer lookup…" />}>
          <CustomerLookupPanel />
        </Suspense>
      );
      case 'data-analyzer':     return <DataAnalyzer />;
      case 'batches':           return <BatchInbox />;
      case 'note-shortcodes':   return <NoteShortcodesManager />;
      case 'data-cleanup':      return <DataCleanup />;
      case 'vicidial':          return <VicidialAdmin />;
      case 'dialers':           return <DialerHub />;
      case 'task-boards':       return <TaskBoardsAdmin />;
      case 'vehicles':          return <VehicleManager />;
      case 'clients-plans':     return <ClientsPlansHub />;
      case 'faqs':              return <FAQManager />;
      case 'scripts':           return <ScriptManager />;
      case 'quizzes':           return <QuizManager />;
      // The same portal every shell mounts -- a superadmin manages the material
      // for any company from the one company picker inside it.
      case 'training':          return <TrainingPortal />;
      case 'bulk-upload':       return <BulkUploadHub />;
      case 'announcements':     return <AnnouncementsManager />;
      case 'marquee':           return <MarqueeManager />;
      case 'polls':             return <PollsManager />;
      case 'spiff':             return <SpiffManager />;
      case 'payments':          return <PaymentRemindersPanel />;
      case 'chat':              return <ChatAdmin />;
      case 'features':          return <FeatureFlagsManager />;
      case 'business-rules':    return <BusinessRulesHub />;
      case 'blacklist':         return <BlacklistSettings />;
      case 'egress':            return <EgressGovernance />;
      case 'ip-access':         return user?.role === 'superadmin' ? <IpAccessManager /> : null;
      case 'connections':       return user?.role === 'superadmin' ? <ConnectionsManager /> : null;
      case 'branding':          return <BrandingManager />;
      case 'appearance':        return <AppearanceManager />;
      case 'pwa':               return <PwaManager />;
      case 'readonly-admins':   return <ReadonlyAdminManager />;
      case 'user-control':      return user?.role === 'superadmin' ? <UserControlCenter /> : null;
      default:                  return null;
    }
  };
  // One boundary per tab, INSIDE the hub: a tab that is still loading shows
  // rows in its own place and the sidebar, header and hub strip stay put.
  const renderTab = (id) => {
    const el = tabElement(id);
    if (!el) return el;
    return <Suspense key={id} fallback={<Loading variant="rows" rows={6} label="Loading…" />}>{el}</Suspense>;
  };

  // null for a plain tab; { hub, member } when this id belongs to a hub.
  const hubView = resolveHub(activeTab);

  return (
    <div ref={rootRef} className={`min-h-screen bg-bg relative${roNoCopy ? ' copy-locked' : ''}`}>
      <DotGridBg />
      {updateAvailable && <UpdateBanner />}
      <AdminHeader
        theme={theme} onToggleTheme={toggleTheme} onLogout={handleLogout}
        notifications={notifHook.notifications}
        unreadCount={notifHook.unreadCount}
        onMarkRead={notifHook.markRead}
        onMarkAllRead={notifHook.markAllRead}
        onDeleteNotification={notifHook.deleteNotification}
        onClearNotifications={notifHook.clearAll}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(o => !o)}
        onOpenMobileNav={() => setMobileNavOpen(true)}
        onBrandClick={() => setActiveTab('dashboard')}
      />

      <EngagementBanners />
      {/* dvh, not vh: mobile browsers count the collapsing URL bar in `vh`, so
          `100vh` left the row taller than the screen and produced a dead scroll. */}
      <div className="flex" style={{ height: 'calc(100dvh - 64px)' }}>
        <AdminSidebar
          navItems={sidebarItems}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          desktopOpen={sidebarOpen}
          mobileOpen={mobileNavOpen}
          onClose={() => setMobileNavOpen(false)}
        />

        {/* `min-w-0`: a flex child defaults to min-width:auto, so any wide child
            (a table, a long tab strip) stretched this column and pushed the
            whole PAGE horizontally instead of scrolling inside its own box. */}
        <main className="flex-1 min-w-0 overflow-auto relative z-10">
          {activeTab === 'forms' ? (
            <Suspense fallback={<div className="px-4 sm:px-6 lg:px-8 xl:px-10 py-6"><Loading variant="rows" rows={6} label="Loading form builder…" /></div>}>
              <FormBuilder />
            </Suspense>
          ) : activeTab === 'companies' ? (
            <div className="p-3 h-full">
              <CompanyManagement />
            </div>
          ) : (
            // Every admin tab fills the full content width (Compliance-shell
            // style) with responsive padding — no centered max-w cap that
            // strands empty margins on wide monitors. Individual panels lay
            // their own content out in grids so the space is used, not stretched.
            (() => {
              // Same responsive padding as the Compliance shell, so every admin
              // tab sits on the identical page rhythm. Surfaces must NOT add
              // their own p-6/max-w — this wrapper is the single source.
              const wrap = 'px-4 sm:px-6 lg:px-8 xl:px-10 py-6 sm:py-8 w-full';
              return (
                <div className={wrap}>
                  {/* One read-only alert on EVERY admin tab, toggleable by the
                      SuperAdmin (show_readonly_badge). When off, no banner shows. */}
                  {isReadOnly && roFlag('show_readonly_badge') && (
                    <div className="flex items-center gap-2 px-3 py-2 mb-3 rounded-lg text-xs font-medium"
                      style={{ backgroundColor: 'var(--color-warning-50, #fffbeb)', border: '1px solid var(--color-warning-200, #fde68a)', color: 'var(--color-warning-700, #b45309)' }}>
                      <span aria-hidden>🔒</span>
                      Read-only admin — view only, no modifications.
                    </div>
                  )}
                  {/* Hub tabs (config/adminHubs.js) group related surfaces
                      behind one sidebar row. A member id still routes here —
                      the hub just opens on that member — so deep links and a
                      persisted adminTab keep working. */}
                  {hubView
                    ? <AdminHub
                        hub={hubView.hub}
                        activeMember={hubView.member}
                        onMemberChange={setActiveTab}
                        allowed={roTabAllowed}
                        renderTab={renderTab}
                      />
                    : renderTab(activeTab)}
                  <DevCredit />
                </div>
              );
            })()
          )}
        </main>
      </div>

      {/* Slide-out user-activity monitor — arrow tab on the right edge,
          opposite the sidebar. Live presence + per-user activity insights. */}
      <ActivityPanel />
    </div>
  );
};

export default AdminPanel;
