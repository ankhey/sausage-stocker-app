import { useState } from 'react';
import { useAuth, useCanWrite, useShopId } from '../auth/AuthProvider';
import { PageHeader, State } from '../components/ui';
import { addTeamMember, listTeam, removeTeamMember } from '../data/ops';
import { can, ROLE_LABEL } from '../domain/permissions';
import { useQuery } from '../hooks/useQuery';
import { toAppError } from '../lib/errors';
import { supabase } from '../lib/supabase';


function TeamPanel() {
  const shopId = useShopId();
  const { role, session } = useAuth();
  const isOwner = can(role, 'manage_team');
  const team = useQuery(() => listTeam(shopId), [shopId]);
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [newRole, setNewRole] = useState('sales_operator');
  const [err, setErr] = useState<string | null>(null); const [ok, setOk] = useState<string | null>(null);
  async function add(r?: { email: string; role: string }) {
    setErr(null); setOk(null);
    try { await addTeamMember(shopId, r?.email ?? email.trim(), r?.role ?? newRole, name); setOk('Saved.'); setEmail(''); setName(''); team.reload(); }
    catch (e) { setErr(toAppError(e).message); }
  }
  return (
    <div className="card stack">
      <h2>Team</h2>
      <State loading={team.loading} error={team.error} empty={team.data?.length === 0} emptyText="No members." onRetry={team.reload} />
      <ul className="list">{(team.data ?? []).map((m) => (
        <li key={m.user_id} className="row between">
          <span>{m.display_name ?? m.email}{m.user_id === session?.user.id && ' (you)'}<small className="muted block">{m.email}</small></span>
          {isOwner && m.role !== 'owner'
            ? <span className="row">
                <select aria-label={`Role for ${m.email}`} value={m.role} onChange={(e) => void add({ email: m.email, role: e.target.value })}>
                  {(['admin', 'inventory_operator', 'sales_operator'] as const).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                </select>
                <button onClick={async () => { if (window.confirm(`Remove ${m.email}?`)) { try { await removeTeamMember(shopId, m.user_id); team.reload(); } catch (e) { setErr(toAppError(e).message); } } }}>Remove</button>
              </span>
            : <span className="chip">{ROLE_LABEL[m.role]}</span>}
        </li>))}</ul>
      {isOwner && <>
        <p className="muted">Create the person's account in Supabase (Authentication, Users) first, then add their email here.</p>
        <div className="grid2">
          <label className="field"><span>Email of existing account</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <label className="field"><span>Display name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field"><span>Role</span><select value={newRole} onChange={(e) => setNewRole(e.target.value)}>
            {(['admin', 'inventory_operator', 'sales_operator'] as const).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></label>
        </div>
        <button className="primary" onClick={() => void add()} disabled={!email.trim()}>Add / update member</button>
      </>}
      {ok && <p role="status">{ok}</p>}{err && <p className="error" role="alert">{err}</p>}
    </div>
  );
}

export function SettingsPage() {
  const shopId = useShopId();
  const canWrite = useCanWrite();
  const { session, role } = useAuth();
  const shop = useQuery(async () => {
    const { data, error } = await supabase.from('shops').select('name, timezone, address, phone, email').eq('id', shopId).single();
    if (error) throw toAppError(error);
    return data as { name: string; timezone: string; address: string | null; phone: string | null; email: string | null };
  }, [shopId]);
  const [tz, setTz] = useState<string | null>(null);
  const [contact, setContact] = useState<{ address?: string; phone?: string; email?: string }>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function saveShop() {
    setMsg(null); setErr(null);
    const timezone = (tz ?? shop.data?.timezone ?? 'UTC').trim();
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { setErr('Unknown timezone. Use a name like Region/City.'); return; }
    const val = (k: 'address' | 'phone' | 'email') => ((contact[k] ?? shop.data?.[k] ?? '') as string).trim() || null;
    const { error } = await supabase.from('shops').update({ timezone, address: val('address'), phone: val('phone'), email: val('email') }).eq('id', shopId);
    if (error) setErr(toAppError(error).message); else { setMsg('Saved.'); shop.reload(); }
  }

  async function seed() {
    setMsg(null); setErr(null);
    const { data, error } = await supabase.rpc('seed_initial_suppliers', { p_shop_id: shopId });
    if (error) setErr(toAppError(error).message);
    else setMsg(data === 0 ? 'Nothing added: the three suppliers already exist.' : `Added ${data} supplier(s) with their known schedules. Rename them on the Suppliers page.`);
  }

  return <>
    <PageHeader title="Settings" />
    <State loading={shop.loading} error={shop.error} empty={false} emptyText="" onRetry={shop.reload} />
    {shop.data && <div className="card stack">
      <p><strong>{shop.data.name}</strong><small className="muted block">{session?.user.email} · {role}</small></p>
      <label className="field"><span>Timezone (used to decide when a batch has expired)</span>
        <input value={tz ?? shop.data.timezone} onChange={(e) => setTz(e.target.value)} disabled={!canWrite} /></label>
      <p className="muted">Shop details printed on purchase documents:</p>
      <label className="field"><span>Address</span><input value={contact.address ?? shop.data.address ?? ''} onChange={(e) => setContact({ ...contact, address: e.target.value })} disabled={!canWrite} /></label>
      <div className="pair">
        <label className="field"><span>Phone</span><input value={contact.phone ?? shop.data.phone ?? ''} onChange={(e) => setContact({ ...contact, phone: e.target.value })} disabled={!canWrite} /></label>
        <label className="field"><span>Email</span><input type="email" value={contact.email ?? shop.data.email ?? ''} onChange={(e) => setContact({ ...contact, email: e.target.value })} disabled={!canWrite} /></label>
      </div>
      <p className="muted">Expiry warning thresholds are edited on the Expiry page.</p>
      {canWrite && <div className="row"><button className="primary" onClick={saveShop}>Save settings</button><button onClick={seed}>Seed 3 starter suppliers</button></div>}
      {msg && <p role="status">{msg}</p>}
      {err && <p className="error" role="alert">{err}</p>}
    </div>}
    <TeamPanel />
  </>;
}
