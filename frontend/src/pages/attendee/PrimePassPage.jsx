// pages/attendee/PrimePassPage.jsx
// Prime Pass used to be UI copy with "TBD" prices and a button that
// raised a "Pricing coming soon" toast -- nothing could grant the pass.
// Plans, prices and benefits now come from the API, and the buttons run
// a real Razorpay purchase.
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PageShell, TealBand } from '@/components/layout';
import { PrimePassBadge } from '@/components/domain';
import Button from '@/components/primitives/Button';
import Badge from '@/components/primitives/Badge';
import { Spinner } from '@/components/primitives/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import { primePassApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { openCheckout } from '@/lib/payments/razorpay';
import { CheckIcon, SparklesIcon, ZapIcon } from '@/components/icons/Icons';
import { format } from 'date-fns';
import '@/pages/pages.css';

// "Sat 12 Dec", with the year only when it isn't this year.
function dayLabel(v) {
  const d = new Date(v);
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');
}

const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

const PENDING_KEY = 'festify_pending_prime_pass';

export default function PrimePassPage() {
  const { user, isAuthenticated, refreshUser } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  const plansQuery = useQuery({ queryKey: ['prime-pass', 'plans'], queryFn: primePassApi.plans });
  const mineQuery = useQuery({
    queryKey: ['prime-pass', 'mine'],
    queryFn: primePassApi.mine,
    enabled: isAuthenticated,
  });

  // A redirect-based payment method destroys the page that opened
  // Checkout, taking the success handler with it. The same reconciliation
  // the ticket wallet needed applies here.
  useEffect(() => {
    const pendingId = sessionStorage.getItem(PENDING_KEY);
    if (!pendingId || !isAuthenticated) return;
    sessionStorage.removeItem(PENDING_KEY);
    primePassApi.sync(pendingId)
      .then(() => {
        qc.invalidateQueries({ queryKey: ['prime-pass'] });
        refreshUser?.();
        toast.success('Prime Pass activated.');
      })
      .catch(() => { /* nothing to reconcile */ });
  }, [isAuthenticated, qc, toast, refreshUser]);

  const buy = useMutation({
    mutationFn: async (plan) => {
      const order = await primePassApi.createOrder(plan);
      sessionStorage.setItem(PENDING_KEY, order.prime_pass_id);
      const result = await openCheckout({
        order,
        user,
        eventTitle: `Festify Prime Pass — ${order.plan.label}`,
      });
      sessionStorage.removeItem(PENDING_KEY);
      return primePassApi.verify(order.prime_pass_id, result);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['prime-pass'] });
      refreshUser?.();
      toast.success('Welcome to Prime. Your pass is active.');
    },
    onError: (e) => {
      sessionStorage.removeItem(PENDING_KEY);
      toast.error(apiError(e));
    },
  });

  if (!isAuthenticated) {
    return (
      <PageShell>
        <TealBand className="att-band att-band--body">
          <div className="empty-state">
            <span className="empty-state__icon prime-icon" aria-hidden="true"><SparklesIcon size={56} /></span>
            <h1 className="empty-state__title">Sign in to get Prime</h1>
            <Button variant="primary" onClick={() => navigate('/login')}>Sign in</Button>
          </div>
        </TealBand>
      </PageShell>
    );
  }

  const benefits = plansQuery.data?.benefits ?? [];
  const plans = plansQuery.data?.plans ?? [];
  const active = mineQuery.data?.pass;
  const hasPass = mineQuery.data?.has_prime_pass;

  if (mineQuery.isPending || plansQuery.isPending) {
    return (
      <PageShell>
        <TealBand className="att-band att-band--body">
          <div className="att-loading"><Spinner size="lg" /></div>
        </TealBand>
      </PageShell>
    );
  }

  if (hasPass) {
    return (
      <PageShell>
        <TealBand variant="hero" className="att-band prime-hero">
          <div className="prime-hero__inner">
            <span className="prime-icon prime-hero__mark" aria-hidden="true">
              <SparklesIcon size={48} />
            </span>
            <h1 className="att-title prime-hero__title">
              You have <span className="prime-hero__accent">Prime Pass</span>
            </h1>
            <PrimePassBadge />
            {active?.expires_at && (
              <p className="prime-hero__sub">
                {active.plan === 'annual' ? 'Annual' : 'Monthly'} plan · renews {dayLabel(active.expires_at)}
              </p>
            )}
          </div>
        </TealBand>
        <TealBand className="att-band att-band--body">
          <h2 className="label-tracked att-section-label">Your benefits</h2>
          <ul className="prime-benefits">
            {benefits.map((b) => (
              <li key={b} className="prime-benefit">
                <span className="prime-benefit__check" aria-hidden="true"><CheckIcon size={16} /></span>
                <span>{b}</span>
              </li>
            ))}
          </ul>
        </TealBand>
      </PageShell>
    );
  }

  return (
    <PageShell>
      <TealBand variant="hero" className="att-band prime-hero">
        <div className="prime-hero__inner">
          <h1 className="att-title prime-hero__title">
            Festify <span className="prime-hero__accent">Prime Pass</span>
          </h1>
          <p className="prime-hero__sub">
            Buy before general sale, get a dedicated ticket pool, and wear the badge.
          </p>
        </div>
      </TealBand>

      <TealBand className="att-band att-band--body">
        <div className="prime-plans">
          {plans.map((plan) => {
            const isAnnual = plan.plan === 'annual';
            const monthlyPlan = plans.find(p => p.plan === 'monthly');
            const saving = isAnnual && monthlyPlan
              ? Math.round(100 - (plan.amount / (monthlyPlan.amount * 12)) * 100)
              : 0;
            return (
              <div
                key={plan.plan}
                className={`stub on-paper prime-plan ${isAnnual ? 'prime-plan--featured' : ''}`}
              >
                <div className="prime-plan__top">
                  <p className="label-tracked prime-plan__label">{plan.label}</p>
                  {isAnnual && saving > 0 && (
                    <Badge variant="accent" className="prime-plan__flag">Save {saving}%</Badge>
                  )}
                </div>
                <p className="prime-plan__price tnum">
                  {inr(plan.amount)}
                  <span className="prime-plan__unit">/{isAnnual ? 'year' : 'month'}</span>
                </p>
                {isAnnual && monthlyPlan && (
                  <p className="prime-plan__sub">
                    Works out to {inr(Math.round(plan.amount / 12))} a month
                  </p>
                )}
                <span className="wallet-tear prime-plan__tear" aria-hidden="true">
                  <span className="wallet-tear__notch wallet-tear__notch--left" />
                  <span className="wallet-tear__notch wallet-tear__notch--right" />
                </span>
                <Button
                  variant={isAnnual ? 'primary' : 'secondary'}
                  fullWidth
                  isLoading={buy.isPending && buy.variables === plan.plan}
                  isDisabled={buy.isPending}
                  onClick={() => buy.mutate(plan.plan)}
                >
                  <ZapIcon size={16} filled aria-hidden="true" /> Get {plan.label}
                </Button>
              </div>
            );
          })}
        </div>

        <h2 className="label-tracked att-section-label prime-benefits__title">
          What you get
        </h2>
        <ul className="prime-benefits prime-benefits--centered">
          {benefits.map((b) => (
            <li key={b} className="prime-benefit">
              <span className="prime-benefit__check" aria-hidden="true"><CheckIcon size={16} /></span>
              <span>{b}</span>
            </li>
          ))}
        </ul>
      </TealBand>
    </PageShell>
  );
}
