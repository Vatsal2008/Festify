// pages/organizer/OrgPages.jsx — event builder, bulk requests and team chat.
// The workspace pages (overview, events, attendees, sales, team, gate,
// payouts) are in WorkspacePages.jsx.
import { Fragment, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { DashboardShell } from '@/components/layout';
import Button from '@/components/primitives/Button';
import { Avatar } from '@/components/primitives/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { bulkApi, eventsApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { queryKeys } from '@/constants/queryKeys';
import QueryBoundary from '@/components/primitives/QueryBoundary';
import {
  CameraIcon, CheckIcon, XIcon, AlertTriangleIcon, PlusIcon,
  ArrowRightIcon, ArrowLeftIcon, BarChartIcon
} from '@/components/icons/Icons';
import { format } from 'date-fns';
import {
  PRESETS, DEFAULT_PRESET, POLICY_OPTIONS, ORGANIZER_CANCEL_NOTE, describeTiers,
} from '@/lib/refundPolicy';
import '@/pages/pages.css';

// ── Event Builder ─────────────────────────────────────────────────
const CATEGORIES = ['Hackathon','Cultural','Music','Sports','Talk','Workshop','Party','Comedy','Theatre'];

// Custom refund windows as typed: an amount in days or hours, and a percent.
const CUSTOM_START = [
  { amount: 7, unit: 'days', percent: 100 },
  { amount: 3, unit: 'days', percent: 75 },
  { amount: 1, unit: 'days', percent: 50 },
];
const rowsToTiers = (rows) => rows.map(r => ({
  hours_before: Math.round((Number(r.amount) || 0) * (r.unit === 'days' ? 24 : 1)),
  percent: Math.round(Number(r.percent) || 0),
}));

/** The admin's limits on custom refund policies (server fills defaults). */
function useRefundLimits() {
  const { data } = useQuery({ queryKey: ['refund-limits'], queryFn: eventsApi.refundLimits, staleTime: 300_000 });
  return { maxTiers: data?.max_tiers ?? 4, floor: data?.floor_pct ?? 0 };
}

export function EventBuilderPage() {
  const { orgId } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [step, setStep] = useState(1);
  const STEPS = ['Basic Info', 'Details', 'Tickets', 'Review & Publish'];

  const [form, setForm] = useState({
    title: '', category: 'Hackathon', venue: '', start_date: '', end_date: '',
    capacity: '', description: '', visibility: 'public', waitlist: true,
    tiers: [{ name: 'General', type: 'general', price: 0, quantity: 100 }],
    // Left as is, the event gets the default policy.
    refund_preset: DEFAULT_PRESET,
    refund_rows: CUSTOM_START,
  });
  const { maxTiers, floor } = useRefundLimits();
  const isCustom = form.refund_preset === 'custom';
  const refundTiers = isCustom ? rowsToTiers(form.refund_rows) : PRESETS[form.refund_preset];
  const refundLabel = POLICY_OPTIONS.find(o => o.value === form.refund_preset)?.label;
  const setRow = (i, field, val) => update('refund_rows', form.refund_rows.map((r, j) => (j === i ? { ...r, [field]: val } : r)));

  const update = (field, val) => setForm(f => ({ ...f, [field]: val }));

  // Capacity is the pool every tier draws from, not a separate number.
  const totalCapacity = Number(form.capacity) || 0;
  const allocated = form.tiers.reduce((sum, t) => sum + (Number(t.quantity) || 0), 0);
  const remaining = totalCapacity - allocated;

  // This used to raise a success toast and navigate away without calling
  // the API at all, so every event "published" here was never created --
  // it appeared in no dashboard, no listing, and no database.
  const publish = useMutation({
    mutationFn: async () => {
      if (!form.title.trim()) throw new Error('Give the event a title.');
      if (!form.start_date) throw new Error('Set a start date.');
      if (totalCapacity && allocated > totalCapacity) {
        throw new Error(`Tiers allocate ${allocated} tickets but capacity is ${totalCapacity}.`);
      }
      if (isCustom && refundTiers.some(t => t.percent < 1 || t.percent > 100)) {
        throw new Error('Each refund window must give back between 1% and 100%.');
      }

      const event = await eventsApi.create({
        org_group_id: orgId,
        title: form.title.trim(),
        description: form.description || null,
        category: form.category,
        venue: form.venue || null,
        // datetime-local gives no timezone; send it as an ISO instant so
        // the server does not have to guess what the organizer meant.
        starts_at: new Date(form.start_date).toISOString(),
        ends_at: form.end_date ? new Date(form.end_date).toISOString() : null,
        capacity: form.capacity ? Number(form.capacity) : null,
        visibility: form.visibility,
        status: 'on_sale',
        // The server checks custom windows against the admin's limits.
        refund_policy: isCustom
          ? { preset: 'custom', tiers: refundTiers }
          : { preset: form.refund_preset },
      });

      // Tiers are a separate resource, so an event with none would be
      // published with nothing to buy.
      for (const tier of form.tiers) {
        await eventsApi.createTier(event.id, {
          name: tier.name,
          price: Number(tier.price) || 0,
          pool_capacity: Number(tier.quantity) || 0,
          is_college_only: tier.type === 'college_only',
        });
      }
      return event;
    },
    onSuccess: (event) => {
      qc.invalidateQueries({ queryKey: ['org', orgId] });
      qc.invalidateQueries({ queryKey: ['events'] });
      toast.success(`"${event.title}" is live.`);
      navigate(`/org/${orgId}/events`);
    },
    // Locally-thrown validation messages are already user-facing;
    // apiError would replace them with a generic string.
    onError: (e) => toast.error(e?.response ? apiError(e) : (e?.message || apiError(e))),
  });

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <div className="builder">
        <header className="ws-head">
          <div>
            <h1>{step === 1 ? 'Create New Event' : form.title || 'New Event'}</h1>
          </div>
        </header>

        {/* Steps */}
        <ol className="builder-steps" aria-label="Steps">
          {STEPS.map((s, i) => (
            <li
              key={s}
              className={`builder-step ${step === i + 1 ? 'builder-step--active' : ''} ${step > i + 1 ? 'builder-step--done' : ''}`}
              aria-current={step === i + 1 ? 'step' : undefined}
            >
              {step > i + 1
                ? <CheckIcon size={14} aria-hidden="true" />
                : <span className="builder-step__num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>}
              {s}
            </li>
          ))}
        </ol>

        {/* Step 1: Basic Info */}
        {step === 1 && (
          <div className="ws-card builder-form org-form">
            <label className="input-wrapper">
              <span className="input-label">Event Title *</span>
              <input className="input-field" value={form.title} onChange={e => update('title', e.target.value)} placeholder="e.g., HackSprint 2026" />
            </label>
            {/* Each category carries its wristband colour on the poster. */}
            <fieldset className="builder-cats">
              <legend>Category * · sets the wristband colour</legend>
              <div className="builder-cats__list">
                {CATEGORIES.map(c => (
                  <button
                    key={c}
                    type="button"
                    className="builder-cat"
                    aria-pressed={form.category === c}
                    onClick={() => update('category', c)}
                  >
                    <span className={`builder-cat__swatch band--${c.toLowerCase()}`} aria-hidden="true" />
                    {c}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="builder-form__row">
              <label className="input-wrapper">
                <span className="input-label">Visibility</span>
                <select className="select-field" value={form.visibility} onChange={e => update('visibility', e.target.value)}>
                  <option value="public">Public</option>
                  <option value="college_only">College Only</option>
                </select>
              </label>
              <label className="input-wrapper">
                <span className="input-label">Total Capacity *</span>
                <input type="number" className="input-field tnum" value={form.capacity} onChange={e => update('capacity', e.target.value)} placeholder="e.g., 500" />
              </label>
            </div>
            <label className="input-wrapper">
              <span className="input-label">Venue *</span>
              <input className="input-field" value={form.venue} onChange={e => update('venue', e.target.value)} placeholder="e.g., BITS Pilani, Rajasthan" />
            </label>
            <div className="builder-form__row">
              <label className="input-wrapper">
                <span className="input-label">Start Date & Time *</span>
                <input type="datetime-local" className="input-field" value={form.start_date} onChange={e => update('start_date', e.target.value)} />
              </label>
              <label className="input-wrapper">
                <span className="input-label">End Date & Time *</span>
                <input type="datetime-local" className="input-field" value={form.end_date} onChange={e => update('end_date', e.target.value)} />
              </label>
            </div>
          </div>
        )}

        {/* Step 2: Details */}
        {step === 2 && (
          <div className="ws-card builder-form org-form">
            <label className="input-wrapper">
              <span className="input-label">Event Description *</span>
              <textarea className="textarea-field" rows={8} value={form.description} onChange={e => update('description', e.target.value)} placeholder="Describe your event, what to expect, schedule, rules..." />
            </label>
            <label className="input-wrapper">
              <span className="input-label">Cover Image (URL)</span>
              <input type="url" className="input-field" placeholder="https://..." />
            </label>
            <label className="org-check" htmlFor="waitlist">
              <input type="checkbox" id="waitlist" defaultChecked onChange={e => update('waitlist', e.target.checked)} />
              Enable waitlist when sold out
            </label>
          </div>
        )}

        {/* Step 3: Tickets */}
        {step === 3 && (
          <div className="ws-card builder-form org-form">
            <div className="org-section-head">
              <h2 className="org-section-title">Ticket Tiers</h2>
              {/* Tiers divide the event capacity, they do not add to it.
                  Without showing the remainder an organizer has to do the
                  arithmetic in their head and only finds out they
                  over-allocated when tickets oversell. */}
              <div className="tier-budget" aria-live="polite">
                <span className={allocated > totalCapacity ? 'tier-budget__over' : ''}>
                  {allocated.toLocaleString('en-IN')} of {totalCapacity.toLocaleString('en-IN')} allocated
                </span>
                <strong className={remaining < 0 ? 'tier-budget__over' : ''}>
                  {remaining >= 0 ? `${remaining.toLocaleString('en-IN')} left` : `${Math.abs(remaining).toLocaleString('en-IN')} over`}
                </strong>
              </div>
            </div>

            <div className="tier-budget__bar" aria-hidden="true">
              <div
                className={`tier-budget__fill ${remaining < 0 ? 'tier-budget__fill--over' : ''}`}
                style={{ width: `${Math.min(100, totalCapacity ? (allocated / totalCapacity) * 100 : 0)}%` }}
              />
            </div>

            {remaining < 0 && (
              <p className="tier-budget__warn">
                <AlertTriangleIcon size={15} /> These tiers allocate more tickets than the event capacity of {totalCapacity.toLocaleString('en-IN')}.
              </p>
            )}

            {form.tiers.map((tier, i) => (
              <div key={i} className="builder-tier">
                <div className="builder-form__row">
                  <label className="input-wrapper">
                    <span className="input-label">Tier Name</span>
                    <input className="input-field" value={tier.name} onChange={e => { const t = [...form.tiers]; t[i].name = e.target.value; update('tiers', t); }} />
                  </label>
                  <label className="input-wrapper">
                    <span className="input-label">Type</span>
                    <select className="select-field" value={tier.type} onChange={e => { const t = [...form.tiers]; t[i].type = e.target.value; update('tiers', t); }}>
                      <option value="general">General</option>
                      <option value="vip">VIP</option>
                      <option value="early_bird">Early Bird</option>
                      <option value="college_only">College Only</option>
                    </select>
                  </label>
                </div>
                <div className="builder-form__row">
                  <label className="input-wrapper">
                    <span className="input-label">Price (₹)</span>
                    <input type="number" className="input-field tnum" value={tier.price} onChange={e => { const t = [...form.tiers]; t[i].price = Number(e.target.value); update('tiers', t); }} />
                  </label>
                  <label className="input-wrapper">
                    <span className="input-label">Quantity</span>
                    <input type="number" className="input-field tnum" value={tier.quantity} onChange={e => { const t = [...form.tiers]; t[i].quantity = Number(e.target.value); update('tiers', t); }} />
                  </label>
                </div>
                {form.tiers.length > 1 && (
                  <button
                    type="button"
                    className="tier-remove"
                    onClick={() => update('tiers', form.tiers.filter((_, j) => j !== i))}
                    aria-label={`Remove ${tier.name || 'tier'}`}
                  >
                    <XIcon size={14} /> Remove tier
                  </button>
                )}
              </div>
            ))}
            <div>
              <Button variant="secondary" size="sm" leftIcon={<PlusIcon size={16} />} onClick={() => update('tiers', [...form.tiers, { name: 'VIP', type: 'vip', price: 999, quantity: Math.max(0, remaining) }])}>
                Add Tier
              </Button>
            </div>

            {/* Refund policy: Standard unless the organizer picks another. */}
            <fieldset className="builder-refund">
              <legend className="org-section-title">Refund policy</legend>
              <p className="builder-refund__sub">Buyers see this before they pay. Leave it on Standard if you&apos;re not sure.</p>
              <div className="builder-refund__options">
                {POLICY_OPTIONS.map(o => (
                  <button
                    key={o.value}
                    type="button"
                    className="builder-policy"
                    aria-pressed={form.refund_preset === o.value}
                    onClick={() => update('refund_preset', o.value)}
                  >
                    <span className="builder-policy__label">
                      {o.label}{o.value === DEFAULT_PRESET && <span className="builder-policy__tag">Default</span>}
                    </span>
                    <span className="builder-policy__blurb">{o.blurb}</span>
                  </button>
                ))}
              </div>

              {isCustom && (
                <div className="builder-refund__custom">
                  {form.refund_rows.map((r, i) => (
                    <div key={i} className="builder-refund__row">
                      <label className="input-wrapper">
                        <span className="input-label">Cancelled at least</span>
                        <input type="number" min="0" className="input-field tnum" value={r.amount} onChange={e => setRow(i, 'amount', e.target.value)} />
                      </label>
                      <label className="input-wrapper">
                        <span className="input-label"><span className="visually-hidden">Unit</span>&nbsp;</span>
                        <select className="select-field" value={r.unit} onChange={e => setRow(i, 'unit', e.target.value)}>
                          <option value="days">days before</option>
                          <option value="hours">hours before</option>
                        </select>
                      </label>
                      <label className="input-wrapper">
                        <span className="input-label">Refund (%)</span>
                        <input type="number" min={Math.max(1, floor)} max="100" className="input-field tnum" value={r.percent} onChange={e => setRow(i, 'percent', e.target.value)} />
                      </label>
                      {form.refund_rows.length > 1 && (
                        <button
                          type="button"
                          className="tier-remove builder-refund__remove"
                          onClick={() => update('refund_rows', form.refund_rows.filter((_, j) => j !== i))}
                          aria-label={`Remove refund window ${i + 1}`}
                        >
                          <XIcon size={14} />
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="builder-refund__foot">
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<PlusIcon size={16} />}
                      isDisabled={form.refund_rows.length >= maxTiers}
                      onClick={() => update('refund_rows', [...form.refund_rows, { amount: 0, unit: 'hours', percent: Math.max(floor, 25) }])}
                    >
                      Add window
                    </Button>
                    <span className="input-hint">
                      Up to {maxTiers} windows{floor > 0 ? `, each refunding at least ${floor}%` : ''}.
                    </span>
                  </div>
                </div>
              )}

              <div className="builder-refund__preview" aria-live="polite">
                <p className="builder-refund__preview-title">What buyers will see</p>
                <ul role="list">
                  {describeTiers(refundTiers).map(line => <li key={line}>{line}</li>)}
                  <li>{ORGANIZER_CANCEL_NOTE}</li>
                </ul>
              </div>
            </fieldset>
          </div>
        )}

        {/* Step 4: Review */}
        {step === 4 && (
          <div className="org-stack">
            <section className="ws-card builder-review">
              <h2 className="builder-review__title">{form.title || 'Untitled Event'}</h2>
              <dl className="builder-review__list">
                {[
                  ['Category', form.category], ['Venue', form.venue || '—'],
                  ['Starts', form.start_date ? format(new Date(form.start_date), 'EEE d MMM yyyy, h:mm a') : '—'],
                  ['Capacity', form.capacity ? Number(form.capacity).toLocaleString('en-IN') : '—'],
                  ['Ticket Tiers', form.tiers.map(t => `${t.name} (₹${Number(t.price || 0).toLocaleString('en-IN')})`).join(', ')],
                  ['Refund Policy', `${refundLabel}: ${describeTiers(refundTiers).join(' · ')}`],
                ].map(([label, val]) => (
                  <Fragment key={label}>
                    <dt>{label}</dt>
                    <dd>{val}</dd>
                  </Fragment>
                ))}
              </dl>
            </section>
            {/* Approval happens once, when the organizer account is
                granted -- not per event. Telling an already-approved
                organizer their event goes for review was simply wrong,
                and made publishing feel like it might not have worked. */}
            <div className="ws-card builder-note">
              <CheckIcon size={20} className="builder-note__icon" aria-hidden="true" />
              <p>
                Publishing puts this event live immediately. You can edit it or take it down at any time from your events list.
              </p>
            </div>
          </div>
        )}

        <div className="builder-nav">
          <Button variant="secondary" size="sm" onClick={() => step > 1 ? setStep(s => s - 1) : navigate(-1)}>
            {step > 1 ? <><ArrowLeftIcon size={16} /> Back</> : 'Cancel'}
          </Button>
          {step < 4
            ? <Button variant="primary" size="sm" onClick={() => setStep(s => s + 1)}>Next <ArrowRightIcon size={16} /></Button>
            : <Button variant="primary" size="sm" isLoading={publish.isPending} onClick={() => publish.mutate()}>Publish Event</Button>
          }
        </div>
      </div>
    </DashboardShell>
  );
}

// ── QR Scanner ────────────────────────────────────────────────────
export function QRScannerPage() {
  const { orgId } = useParams();
  const [lastResult, setLastResult] = useState(null);
  const [manualCode, setManualCode] = useState('');
  const toast = useToast();

  const handleManualCheck = () => {
    if (!manualCode.trim()) return;
    const isValid = manualCode.startsWith('FTF-');
    setLastResult({ code: manualCode, valid: isValid });
    if (!isValid) toast.error('Invalid ticket code');
    setManualCode('');
  };

  const mockScan = () => {
    setLastResult({ code: 'FTF-7291-VIP', valid: true, name: 'Vatsal Shah', tier: 'VIP — Includes Merch Kit' });
    toast.success('Valid ticket — entry granted!');
  };

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <div className="scanner-page">
        <header className="ws-head">
          <div>
            <h1>QR Scanner</h1>
            <p>Scan attendee QR codes at the gate</p>
          </div>
        </header>

        <div className="scanner-viewport" onClick={mockScan} role="button" aria-label="Tap to simulate scan">
          <div className="scanner-viewport__inner">
            <CameraIcon size={48} />
          </div>
          <div className="scanner-viewport__line" aria-hidden="true" />
        </div>
        <p className="org-small">Tap the viewport to simulate a scan</p>

        {lastResult && (
          <div className={`scanner-result ${lastResult.valid ? 'scanner-result--success' : 'scanner-result--error'}`}>
            {lastResult.valid ? <CheckIcon size={36} aria-hidden="true" /> : <XIcon size={36} aria-hidden="true" />}
            <p className="scanner-result__title">{lastResult.valid ? 'Valid Ticket' : 'Invalid Ticket'}</p>
            <p className="scanner-result__code">{lastResult.code}</p>
            {lastResult.name && <p>{lastResult.name} · {lastResult.tier}</p>}
          </div>
        )}

        <div className="scanner-manual">
          <label className="org-field__label" htmlFor="manual-code">Manual Code Entry</label>
          <div className="scanner-manual__row">
            <input
              id="manual-code"
              className="ws-field"
              placeholder="FTF-XXXX-YYYY"
              value={manualCode}
              onChange={e => setManualCode(e.target.value.toUpperCase())}
              onKeyDown={e => e.key === 'Enter' && handleManualCheck()}
            />
            <Button variant="secondary" size="sm" onClick={handleManualCheck}>Check</Button>
          </div>
        </div>
      </div>
    </DashboardShell>
  );
}

// ── Bulk Requests ─────────────────────────────────────────────────
const BULK_TONE = { approved: 'ws-pill--ok', rejected: 'ws-pill--bad' };
const bulkStatus = (s) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1).replace(/_/g, ' ')}` : s);
// "Sat 12 Dec", with the year only when it isn't this year.
const bulkDay = (iso) => {
  const d = new Date(iso);
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');
};

export function BulkRequestsPage() {
  const { orgId, eventId } = useParams();
  const toast = useToast();
  const qc = useQueryClient();
  const bulkQuery = useQuery({
    queryKey: queryKeys.org.bulkReqs(orgId, eventId),
    queryFn: () => bulkApi.forEvent(eventId),
    enabled: !!eventId,
  });
  const reviewMutation = useMutation({
    mutationFn: ({ id, approve }) => bulkApi.review(id, approve),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.org.bulkReqs(orgId, eventId) }),
    onError: (e) => toast.error(apiError(e)),
  });
  const requests = bulkQuery.data ?? [];

  const approve = (id) => reviewMutation.mutate({ id, approve: true },
    { onSuccess: () => toast.success('Bulk request approved') });
  const reject = (id) => reviewMutation.mutate({ id, approve: false },
    { onSuccess: () => toast.info('Bulk request rejected') });

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <header className="ws-head">
        <div>
          <h1>Bulk Ticket Requests</h1>
        </div>
      </header>
      <div className="ws-table-wrap">
        <table className="ws-table">
          <thead><tr><th>Request</th><th className="num">Quantity</th><th>Requested</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>
            {requests.length === 0 && (
              <tr><td colSpan={5} className="org-table-empty">
                {bulkQuery.isPending ? 'Loading requests…' : 'No pending bulk requests for this event.'}
              </td></tr>
            )}
            {requests.map(req => (
              <tr key={req.id}>
                <td><code className="mono">{req.id.slice(0, 8)}</code></td>
                <td className="num">{Number(req.requested_qty).toLocaleString('en-IN')}</td>
                <td>{bulkDay(req.created_at)}</td>
                <td><span className={`ws-pill ${BULK_TONE[req.status] ?? 'ws-pill--warn'}`}>{bulkStatus(req.status)}</span></td>
                <td>
                  {req.status === 'pending' && (
                    <div className="org-actions">
                      <Button variant="primary" size="sm" onClick={() => approve(req.id)}>Approve</Button>
                      <Button variant="danger"  size="sm" onClick={() => reject(req.id)}>Reject</Button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </DashboardShell>
  );
}

// ── Org Group Chat ─────────────────────────────────────────────────
export function OrgChatPage() {
  const { orgId } = useParams();
  const { user } = useAuth();
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');

  const send = () => {
    if (!text.trim()) return;
    setMessages(m => [...m, { id: `msg-${Date.now()}`, sender: { id: user?.id, name: user?.name || 'You' }, text, sent_at: new Date().toISOString() }]);
    setText('');
  };

  const fmt = (dt) => { try { return format(new Date(dt), 'h:mm a'); } catch { return ''; } };

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <header className="ws-head">
        <div>
          <h1>Group Chat</h1>
          <p>Private org-only channel</p>
        </div>
      </header>
      <div className="org-chat">
        <div className="chat-messages">
          {messages.length === 0 && <p className="chat-empty">No messages yet.</p>}
          {messages.map(msg => (
            <div key={msg.id} className={`chat-msg ${msg.sender.id === (user?.id || 'user-1') ? 'chat-msg--mine' : ''}`}>
              <Avatar name={msg.sender.name} src={msg.sender.avatar_url} size="sm" />
              <div className="chat-msg__bubble">
                <p className="chat-msg__name">{msg.sender.name}</p>
                <p className="chat-msg__text">{msg.text}</p>
                <p className="chat-msg__time">{fmt(msg.sent_at)}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="chat-input-row">
          <input
            className="ws-field"
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && !e.shiftKey && send()}
            placeholder="Type a message..."
            aria-label="Message input"
          />
          <button type="button" className="btn btn--primary btn--sm" onClick={send}>Send</button>
        </div>
      </div>
    </DashboardShell>
  );
}
