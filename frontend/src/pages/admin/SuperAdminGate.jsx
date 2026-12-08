// pages/admin/SuperAdminGate.jsx
// Guards every /super/* panel route.
//
// The gate used to carry the whole step-up flow -- request a code, type
// it, verify -- on top of a Google session. Sign-in now lives at /super
// as a login of its own, so this is only a check: is there a session,
// is it a super admin, and has it passed the emailed code. Anything
// else sends the visitor to the door rather than trying to open it here.
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { platformApi } from '@/lib/api/endpoints';
import { apiError, tokenStore } from '@/lib/api/client';
import { Spinner } from '@/components/primitives/Primitives';
import Button from '@/components/primitives/Button';
import { ShieldIcon } from '@/components/icons/Icons';
import '@/pages/pages.css';

export default function SuperAdminGate({ children }) {
  const navigate = useNavigate();
  const hasToken = !!tokenStore.get();

  const statusQuery = useQuery({
    queryKey: ['super-admin', 'status'],
    queryFn: platformApi.superAdminStatus,
    enabled: hasToken,
    retry: false,
  });

  const denied =
    !hasToken ||
    (statusQuery.isSuccess && (!statusQuery.data?.is_super_admin || !statusQuery.data?.verified));

  // Redirect in an effect, not during render -- navigating while
  // rendering is what produces the "cannot update during render"
  // warnings and, in a guard like this, a redirect loop.
  useEffect(() => {
    if (denied) navigate('/super', { replace: true });
  }, [denied, navigate]);

  if (!hasToken || statusQuery.isLoading) {
    return <Centered><Spinner size="lg" /></Centered>;
  }

  if (statusQuery.isError) {
    return (
      <Centered>
        <span className="sa-gate__mark" aria-hidden="true"><ShieldIcon size={32} /></span>
        <h1 className="sa-gate__title">Could not check your access</h1>
        <p className="sa-gate__sub">
          {apiError(statusQuery.error)}
        </p>
        <div className="sa-gate__actions">
          <Button variant="primary" onClick={() => statusQuery.refetch()}>Retry</Button>
          <Button variant="ghost-canvas" onClick={() => navigate('/super', { replace: true })}>
            Sign in again
          </Button>
        </div>
      </Centered>
    );
  }

  if (denied) return <Centered><Spinner size="lg" /></Centered>;

  return children;
}

function Centered({ children }) {
  return (
    <div className="night-screen on-ink">
      {children}
    </div>
  );
}
