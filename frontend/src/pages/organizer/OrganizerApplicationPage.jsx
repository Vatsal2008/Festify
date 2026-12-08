// pages/organizer/OrganizerApplicationPage.jsx
// Two buttons pointed at /organizer-application and this page did not
// exist, so applying as an organizer navigated to nothing. The backend
// endpoints were already there and working.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PageShell, TealBand, CanvasBand } from '@/components/layout';
import Button from '@/components/primitives/Button';
import { Spinner } from '@/components/primitives/Primitives';
import { adminApi, platformApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import {
  UsersIcon, CheckIcon, GraduationCapIcon, AlertTriangleIcon,
  ArrowLeftIcon, SparklesIcon, TrophyIcon, BarChartIcon,
} from '@/components/icons/Icons';
import { format } from 'date-fns';
import '@/pages/pages.css';

const WHAT_YOU_GET = [
  { icon: <SparklesIcon size={18} />, title: 'Publish events', text: 'Create listings, set tiers and pricing, and open sales to the whole platform.' },
  { icon: <BarChartIcon size={18} />, title: 'Live dashboard', text: 'Track sales, revenue and check-ins as they happen.' },
  { icon: <UsersIcon size={18} />, title: 'Run a team', text: 'Add members, assign scanners, and control the gate on event day.' },
  { icon: <TrophyIcon size={18} />, title: 'Build a score', text: 'Well-run events raise your organizer score and surface you higher in discovery.' },
];

const STATUS_TONE = { pending: 'wait', approved: 'ok', rejected: 'stop' };
const sentence = (s) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1).replace(/_/g, ' ')}` : s);
// "Sat 12 Dec", with the year only when it isn't this year.
const dayPattern = (d) => (d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');

export default function OrganizerApplicationPage() {
  const { user, isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [collegeId, setCollegeId] = useState('');

  const collegesQuery = useQuery({ queryKey: ['colleges'], queryFn: platformApi.colleges });
  const mineQuery = useQuery({
    queryKey: ['organizer-applications', 'mine'],
    queryFn: adminApi.myApplications,
    enabled: isAuthenticated,
  });

  const apply = useMutation({
    mutationFn: () => adminApi.applyAsOrganizer(collegeId || null),
    onSuccess: () => {
      toast.success('Application submitted. You will hear back once it is reviewed.');
      qc.invalidateQueries({ queryKey: ['organizer-applications', 'mine'] });
    },
    onError: (e) => toast.error(apiError(e)),
  });

  if (!isAuthenticated) {
    return (
      <PageShell>
        <CanvasBand>
          <div className="empty-state">
            <span className="empty-state__icon" aria-hidden="true"><UsersIcon size={56} /></span>
            <h1 className="empty-state__title">Sign in to apply</h1>
            <p className="empty-state__sub">Organizer applications are tied to your account.</p>
            <Button variant="primary" onClick={() => navigate('/login')}>Sign in</Button>
          </div>
        </CanvasBand>
      </PageShell>
    );
  }

  const applications = mineQuery.data ?? [];
  const pending = applications.find(a => a.status === 'pending');
  const approved = applications.find(a => a.status === 'approved');
  const alreadyOrganizer = (user?.org_memberships ?? []).length > 0;

  return (
    <PageShell>
      <TealBand variant="compact">
        <button type="button" onClick={() => navigate(-1)} className="back-link">
          <ArrowLeftIcon size={16} /> Back
        </button>
        <h1 className="type-display-md apply-title">Become an organizer</h1>
        <p className="apply-lede">
          Run your own events on Festify — sell tickets, manage a team and get paid.
        </p>
      </TealBand>

      <CanvasBand>
        {alreadyOrganizer ? (
          <div className="apply-status apply-status--ok">
            <span className="apply-status__mark" aria-hidden="true"><CheckIcon size={24} /></span>
            <div>
              <h2 className="apply-status__title">You are already an organizer</h2>
              <p className="apply-status__text">
                Head to your dashboard to create and manage events.
              </p>
            </div>
            <Button variant="primary" onClick={() => navigate(`/org/${user.org_memberships[0].org_id}`)}>
              Open dashboard
            </Button>
          </div>
        ) : approved ? (
          <div className="apply-status apply-status--ok">
            <span className="apply-status__mark" aria-hidden="true"><CheckIcon size={24} /></span>
            <div>
              <h2 className="apply-status__title">Application approved</h2>
              <p className="apply-status__text">
                Sign out and back in to pick up your new organizer access.
              </p>
            </div>
          </div>
        ) : pending ? (
          <div className="apply-status apply-status--pending">
            <span className="apply-status__mark"><Spinner size="sm" /></span>
            <div>
              <h2 className="apply-status__title">Application under review</h2>
              <p className="apply-status__text">
                Submitted {pending.created_at ? format(new Date(pending.created_at), dayPattern(new Date(pending.created_at))) : 'recently'} ·
                {' '}reviewed by {pending.routed_to === 'college_admin' ? 'your college admin' : 'the Festify team'}.
              </p>
            </div>
          </div>
        ) : (
          <div className="apply-grid">
            <div>
              <h2 className="label-tracked apply-label-tracked">What you get</h2>
              <div className="apply-benefits">
                {WHAT_YOU_GET.map((b) => (
                  <div key={b.title} className="apply-benefit">
                    <span className="apply-benefit__icon" aria-hidden="true">{b.icon}</span>
                    <div>
                      <p className="apply-benefit__title">{b.title}</p>
                      <p className="apply-benefit__text">{b.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="apply-form">
              <h2 className="label-tracked apply-label-tracked">Apply</h2>

              <label className="apply-label" htmlFor="college">
                <GraduationCapIcon size={16} aria-hidden="true" /> Your college
              </label>
              <select
                id="college"
                className="select-field"
                value={collegeId}
                onChange={(e) => setCollegeId(e.target.value)}
              >
                <option value="">Not affiliated with a college</option>
                {(collegesQuery.data ?? []).map(c => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>

              {/* Routing is worth stating plainly: who reviews the
                  application changes with this choice, and that
                  changes how long it takes. */}
              <p className="apply-hint">
                {collegeId
                  ? 'Your college admin reviews this application.'
                  : 'Without a college, the Festify team reviews this application, which usually takes longer.'}
              </p>

              <Button
                variant="primary"
                fullWidth
                isLoading={apply.isPending}
                onClick={() => apply.mutate()}
                className="apply-submit"
              >
                Submit application
              </Button>

              {applications.some(a => a.status === 'rejected') && (
                <div className="apply-note">
                  <AlertTriangleIcon size={15} aria-hidden="true" />
                  <span>A previous application was declined. You can apply again.</span>
                </div>
              )}
            </div>
          </div>
        )}

        {applications.length > 0 && (
          <div className="apply-history-wrap">
            <h2 className="label-tracked apply-label-tracked">Your applications</h2>
            <div className="apply-history">
              {applications.map(a => (
                <div key={a.id} className="apply-history__row">
                  <span className="apply-history__date">
                    {a.created_at ? format(new Date(a.created_at), `${dayPattern(new Date(a.created_at))}, h:mm a`) : '—'}
                  </span>
                  <span className="apply-history__route">
                    {a.routed_to === 'college_admin' ? 'College admin' : 'Festify team'}
                  </span>
                  <span className={`status-chip ${STATUS_TONE[a.status] ? `status-chip--${STATUS_TONE[a.status]}` : ''}`}>{sentence(a.status)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </CanvasBand>
    </PageShell>
  );
}
