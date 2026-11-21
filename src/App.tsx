import { Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { BootstrapPage, LoginPage } from './auth/LoginPage';
import { Layout } from './components/Layout';
import { envErrors } from './lib/env';
import { ProductsPage } from './pages/ProductsPage';
import { SuppliersPage } from './pages/SuppliersPage';
import { SchedulesPage } from './pages/SchedulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { ReceivePage } from './pages/ReceivePage';
import { LedgerPage } from './pages/LedgerPage';
import { BatchHistoryPage } from './pages/BatchHistoryPage';
import { DashboardPage } from './pages/DashboardPage';
import { SalesPage } from './pages/SalesPage';
import { ExpiryPage } from './pages/ExpiryPage';
import { TransfersPage } from './pages/TransfersPage';
import { ReturnsPage } from './pages/ReturnsPage';
import { AdjustmentsPage } from './pages/AdjustmentsPage';
import { MovementsPage } from './pages/MovementsPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { ReadinessPage } from './pages/ReadinessPage';
import { DemandForecastPage } from './pages/DemandForecastPage';
import { ExpiryRiskPage } from './pages/ExpiryRiskPage';
import { OrderPlannerPage } from './pages/OrderPlannerPage';
import { SupplierPerformancePage } from './pages/SupplierPerformancePage';
import { ProposedLposPage } from './pages/ProposedLposPage';
import { LpoDetailPage } from './pages/LpoDetailPage';
import { OfficialLposPage } from './pages/OfficialLposPage';

function Gate() {
  const { session, shopId, loading, error } = useAuth();
  if (loading) return <p className="center-card muted">Loading…</p>;
  if (!session) return <LoginPage />;
  if (error && !shopId) return <main className="center-card"><p className="error" role="alert">{error}</p></main>;
  if (!shopId) return <BootstrapPage />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<DashboardPage />} />
        <Route path="products" element={<ProductsPage />} />
        <Route path="suppliers" element={<SuppliersPage />} />
        <Route path="schedules" element={<SchedulesPage />} />
        <Route path="receive" element={<ReceivePage />} />
        <Route path="sales" element={<SalesPage />} />
        <Route path="expiry" element={<ExpiryPage />} />
        <Route path="transfers" element={<TransfersPage />} />
        <Route path="returns" element={<ReturnsPage />} />
        <Route path="adjustments" element={<AdjustmentsPage />} />
        <Route path="movements" element={<MovementsPage />} />
        <Route path="analytics" element={<AnalyticsPage />} />
        <Route path="analytics/readiness" element={<ReadinessPage />} />
        <Route path="forecasts" element={<DemandForecastPage />} />
        <Route path="expiry-risk" element={<ExpiryRiskPage />} />
        <Route path="planner" element={<OrderPlannerPage />} />
        <Route path="lpos" element={<ProposedLposPage />} />
        <Route path="lpos/:id" element={<LpoDetailPage />} />
        <Route path="official-lpos" element={<OfficialLposPage />} />
        <Route path="supplier-performance" element={<SupplierPerformancePage />} />
        <Route path="ledger" element={<LedgerPage />} />
        <Route path="ledger/:batchId" element={<BatchHistoryPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<p>Page not found.</p>} />
      </Route>
    </Routes>
  );
}

export default function App() {
  if (envErrors.length > 0) {
    return (
      <main className="center-card">
        <h1>Configuration needed</h1>
        <p>These settings were missing when the app was built:</p>
        <ul>{envErrors.map((e) => <li key={e}><code>{e}</code></li>)}</ul>
        <p className="muted">Locally: copy <code>.env.example</code> to <code>.env</code> and restart. On Netlify: add both variables under Environment variables, then <strong>build again</strong>. The values are baked in at build time, so adding them after a finished or drag-and-drop deploy changes nothing.</p>
      </main>
    );
  }
  return <AuthProvider><Gate /></AuthProvider>;
}
