// pages/auth/LoginPage.jsx — Google sign-in.
//
// The API authenticates with Google only (POST /auth/google exchanges a
// Google ID token for the app JWT); there is no password endpoint. The
// email/password forms this page used to show could never have worked,
// so they're gone rather than left as dead UI. Google also creates the
// account on first sign-in, which makes "sign up" and "sign in" the same
// action — hence one panel instead of a sign-in/sign-up toggle.
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth/AuthContext';
import { authApi } from '@/lib/api/endpoints';
import { describeOtpError, useCooldown } from '@/lib/otpErrors';
import { useToast } from '@/store/uiStore';
import { ZapIcon } from '@/components/icons/Icons';
import { Spinner } from '@/components/primitives';
import '@/pages/pages.css';

export default function LoginPage() {
  const { renderGoogleButton, isLoading, isAuthenticated, isGoogleConfigured } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState(null);
  const buttonRef = useRef(null);

  // Already signed in (e.g. hit /login directly with a live session).
  useEffect(() => {
    if (isAuthenticated) {
      const returnUrl = sessionStorage.getItem('festify_return_url') || '/';
      sessionStorage.removeItem('festify_return_url');
      navigate(returnUrl, { replace: true });
    }
  }, [isAuthenticated, navigate]);

  useEffect(() => {
    if (isAuthenticated) return;
    renderGoogleButton(buttonRef.current, {
      onSuccess: (profile) => {
        const returnUrl = sessionStorage.getItem('festify_return_url')
          // First-time users go through onboarding; returning users don't.
          || (profile?.college_verified_at ? '/' : '/onboarding');
        sessionStorage.removeItem('festify_return_url');
        navigate(returnUrl, { replace: true });
      },
      onError: (err) => setError(err.message),
    });
  }, [renderGoogleButton, navigate, isAuthenticated]);

  return (
    <main className="auth-night on-ink">
      <div className="auth-night__layout">
        <section className="auth-sheet" aria-labelledby="login-title">
          <p className="label-tracked auth-sheet__step">Sign in or sign up</p>
          <h1 id="login-title" className="auth-sheet__title">One sign-in, then your tickets</h1>
          <p className="auth-sheet__text">
            New here? Signing in with Google creates your account.
          </p>

          {!isGoogleConfigured && (
            <div role="alert" className="auth-problem auth-problem--stop">
              Google sign-in isn&apos;t configured. Set <code>VITE_GOOGLE_CLIENT_ID</code> and rebuild.
            </div>
          )}

          {error && (
            <p role="alert" className="auth-problem auth-problem--stop">{error}</p>
          )}

          <div className="auth-sheet__actions">
            {/* Google renders its own button here. It must be a real
                click on Google's element -- One Tap gets suppressed by
                browsers and reports back as "dismissed". */}
            <div className="auth-google-slot">
              <div ref={buttonRef} />
              {isLoading && <Spinner size="sm" className="auth-google-slot__spinner" />}
            </div>

            <p className="auth-sheet__fine">
              By continuing you agree to Festify&apos;s Terms &amp; Privacy Policy.
            </p>

            {/* No separate admin sign-in: admin access is a role on your
                normal Google account, granted from the admin panel. */}
            <button type="button" onClick={() => navigate('/')} className="auth-linkbtn auth-linkbtn--center">
              Browse as guest
            </button>
          </div>
        </section>

        <div className="auth-night__brand">
          <h2 className="auth-night__brand-title">Every fest, one place.</h2>
          <p className="auth-night__brand-text">
            Book tickets, hype the events you want, and keep every QR code in one wallet — across colleges all over India.
          </p>
        </div>
      </div>
    </main>
  );
}

/** Why a code step failed, worded for what to do next (lib/otpErrors). */
function OtpProblem({ problem }) {
  if (!problem) return null;
  const waiting = problem.kind === 'email_unavailable' || problem.kind === 'rate_limited';
  return (
    <div role="alert" className={`auth-problem ${waiting ? 'auth-problem--wait' : 'auth-problem--stop'}`}>
      {problem.title && <strong className="auth-problem__title">{problem.title}</strong>}
      {problem.message}
    </div>
  );
}

// ── Onboarding ────────────────────────────────────────────────────
export function OnboardingPage() {
  const [step, setStep] = useState(1);
  const [hasScrolled, setHasScrolled] = useState(false);
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const [cooldown, startCooldown] = useCooldown();
  const navigate = useNavigate();
  const toast = useToast();
  const { user, refreshUser } = useAuth();

  const fail = (err) => {
    const p = describeOtpError(err);
    setProblem(p);
    if (p.cooldown) startCooldown(p.cooldown);
  };

  const handleScroll = (e) => {
    const el = e.target;
    if (el.scrollHeight - el.scrollTop <= el.clientHeight + 10) setHasScrolled(true);
  };

  const sendOtp = async () => {
    setBusy(true);
    try {
      const res = await authApi.requestCollegeOtp(email);
      toast.success(`Code sent to ${email}. It expires in 10 minutes.`);
      setProblem(null);
      setOtp('');
      startCooldown(res?.resend_after_seconds ?? 30);
      setStep(3);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const confirmOtp = async () => {
    setBusy(true);
    try {
      await authApi.confirmCollegeOtp(otp);
      await refreshUser();
      toast.success('College email verified.');
      setProblem(null);
      setStep(4);
    } catch (err) {
      setOtp('');
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  if (step === 1) return (
    <main className="auth-night on-ink">
      <section className="auth-sheet" aria-labelledby="onboarding-title">
        <p className="label-tracked auth-sheet__step">Step 1 of 3</p>
        <h1 id="onboarding-title" className="auth-sheet__title">Terms &amp; Conditions</h1>
        <p className="auth-sheet__text">Please read and accept before using Festify.</p>
        <div
          className="auth-tos"
          onScroll={handleScroll}
          tabIndex={0}
          role="region"
          aria-label="Terms and conditions"
        >
          <p><strong>1. Platform Use:</strong> Festify is a marketplace for college events. Organizers are fully liable for their events.</p>
          <p><strong>2. One Account:</strong> You may hold multiple roles — attendee, organizer, Prime member, and Pass holder.</p>
          <p><strong>3. Ticketing:</strong> All purchases are final per the refund policy. Razorpay transaction fees are non-refundable.</p>
          <p><strong>4. Resale:</strong> In-app resale only. Prices can only go down from original purchase price.</p>
          <p><strong>5. Reviews:</strong> Only ticket buyers can review. Reviews are moderated.</p>
          <p><strong>6. Trust &amp; Safety:</strong> Festify may ban organizers for violations. College admins handle college-domain issues.</p>
          <p><strong>7. Prime Status:</strong> Prime is earned through attendance and spend — it cannot be purchased. Prime Pass is a separate paid subscription.</p>
          <p><strong>8. Content:</strong> You are responsible for any content you upload. Festify moderates all media.</p>
          <p><strong>9. Governing Law:</strong> These terms are governed by Indian law.</p>
          <p><em>Scroll to the bottom to accept these terms.</em></p>
        </div>
        <div className="auth-sheet__actions">
          <button
            type="button"
            onClick={() => setStep(2)}
            disabled={!hasScrolled}
            className="btn btn--primary btn--lg btn--full"
          >
            {hasScrolled ? 'I Accept — Continue' : 'Scroll to read all terms'}
          </button>
        </div>
      </section>
    </main>
  );

  if (step === 2) return (
    <main className="auth-night on-ink">
      <section className="auth-sheet" aria-labelledby="onboarding-title">
        <p className="label-tracked auth-sheet__step">Step 2 of 3 · Optional</p>
        <h1 id="onboarding-title" className="auth-sheet__title">Are you a college student?</h1>
        <p className="auth-sheet__text">
          Verify your college email to unlock college-only events and get a student badge.
        </p>
        <div className="input-wrapper">
          <label htmlFor="college-email" className="input-label">College email</label>
          <input
            id="college-email"
            type="email"
            className="input-field"
            placeholder="your.name@college.edu"
            value={email}
            onChange={e => setEmail(e.target.value)}
          />
        </div>
        <OtpProblem problem={problem} />
        <div className="auth-sheet__actions">
          <button
            type="button"
            onClick={sendOtp}
            className="btn btn--primary btn--lg btn--full"
            disabled={busy || !email.includes('@') || cooldown > 0}
          >
            {busy ? 'Sending…' : cooldown > 0 ? `Try again in ${cooldown}s` : 'Send verification code'}
          </button>
          <button type="button" onClick={() => setStep(4)} className="btn btn--secondary btn--full">
            Do it later
          </button>
        </div>
      </section>
    </main>
  );

  if (step === 3) return (
    <main className="auth-night on-ink">
      <section className="auth-sheet" aria-labelledby="onboarding-title">
        <p className="label-tracked auth-sheet__step">Step 3 of 3 · Optional</p>
        <h1 id="onboarding-title" className="auth-sheet__title">Enter your code</h1>
        <p className="auth-sheet__text">
          We sent a 6-digit code to <strong>{email}</strong>.
        </p>
        <div className="input-wrapper">
          <label htmlFor="college-otp" className="input-label">Code</label>
          {/* One real input (paste and one-time-code autofill keep
              working); the six boxes only draw its digits. */}
          <div className="otp-boxes">
            <input
              id="college-otp"
              inputMode="numeric"
              autoComplete="one-time-code"
              className="otp-boxes__input mono"
              placeholder="000000"
              value={otp}
              onChange={e => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />
            <div className="otp-boxes__row" aria-hidden="true">
              {Array.from({ length: 6 }, (_, i) => (
                <span key={i} className={`otp-boxes__box mono${i === otp.length ? ' otp-boxes__box--next' : ''}`}>
                  {otp[i] || ''}
                </span>
              ))}
            </div>
          </div>
        </div>
        <OtpProblem problem={problem} />
        <button type="button" onClick={sendOtp} className="auth-linkbtn" disabled={busy || cooldown > 0}>
          {cooldown > 0 ? `Resend code in ${cooldown}s` : problem?.needsNewCode ? 'Send a new code' : 'Resend code'}
        </button>
        <div className="auth-sheet__actions">
          <button type="button" onClick={confirmOtp} className="btn btn--primary btn--lg btn--full" disabled={busy || otp.length !== 6 || !!problem?.needsNewCode}>
            {busy ? 'Verifying…' : 'Verify'}
          </button>
          <button type="button" onClick={() => { setProblem(null); setStep(2); }} className="btn btn--secondary btn--full">Use a different email</button>
        </div>
      </section>
    </main>
  );

  return (
    <main className="auth-night on-ink">
      <section className="auth-sheet auth-sheet--done" aria-labelledby="onboarding-title">
        <h1 id="onboarding-title" className="auth-sheet__title auth-sheet__title--xl">Welcome to Festify!</h1>
        <p className="auth-sheet__text auth-sheet__text--2">
          You&apos;re a{' '}
          <strong className="auth-sheet__level">
            {user?.customer_level || 'Bronze'}
          </strong>{' '}
          member. Attend events, earn points, and climb to Prime.
        </p>
        <div className="auth-sheet__actions">
          <button type="button" onClick={() => navigate('/')} className="btn btn--primary btn--lg btn--full">
            <ZapIcon size={18} filled aria-hidden="true" /> Explore events
          </button>
        </div>
      </section>
    </main>
  );
}
