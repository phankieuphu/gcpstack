import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import Spinner from '@cloudscape-design/components/spinner';
import { ErrorPanel } from '@redshift-console/ui';
import { useConsole } from '../contexts/ConsoleContext';

export const LoginPage: React.FC = () => {
  const { client, isAuthenticated, authLoading } = useConsole();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [processingCallback, setProcessingCallback] = useState(false);

  const returnTo =
    (location.state as { from?: string } | null)?.from ?? '/dashboard';

  const code = searchParams.get('code');
  const loginError = searchParams.get('error');
  const callbackError: unknown =
    loginError && !code
      ? new Error(`Sign-in failed (${loginError}). Try again or contact an administrator.`)
      : null;
  const state = searchParams.get('state');

  useEffect(() => {
    if (isAuthenticated) {
      navigate(returnTo, { replace: true });
    }
  }, [isAuthenticated, navigate, returnTo]);

  useEffect(() => {
    if (!code || !state) return;
    // The identity provider redirected here instead of to the API callback. The backend
    // completes the PKCE exchange (it needs the HTTP-only login-state cookie) and then
    // redirects back to the application, so hand the parameters over with a full navigation.
    setProcessingCallback(true);
    const callbackUrl = client.http.buildUrl('/auth/callback', {
      code,
      state,
      error: searchParams.get('error') ?? undefined,
    });
    window.location.assign(callbackUrl);
  }, [code, state, client, searchParams]);

  const handleOidcSignIn = () => {
    const loginUrl = client.auth.getLoginUrl(returnTo);
    window.location.assign(loginUrl);
  };

  return (
    <main
      aria-label="Sign in"
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#f2f3f3',
        padding: 24,
      }}
    >
      <div style={{ width: '100%', maxWidth: 480 }}>
        <Container
          header={
            <Header
              variant="h1"
              description="Enterprise OIDC authentication with AWS STS temporary role credentials"
            >
              Amazon Redshift Management Console
            </Header>
          }
        >
          <SpaceBetween size="m">
            {processingCallback || authLoading ? (
              <SpaceBetween direction="horizontal" size="xs" alignItems="center">
                <Spinner />
                <span>Completing OIDC sign-in...</span>
              </SpaceBetween>
            ) : (
              <>
                {Boolean(callbackError) && (
                  <ErrorPanel
                    error={callbackError}
                    title="Authentication callback failed"
                  />
                )}
                <Alert type="info" header="Zero persistent credentials">
                  Sign in with your enterprise identity provider. Sessions use HTTP-only cookies and backend-managed AWS STS role assumption.
                </Alert>
                <Box>
                  <Button
                    variant="primary"
                    fullWidth
                    onClick={handleOidcSignIn}
                  >
                    Sign in with Enterprise SSO (OIDC)
                  </Button>
                </Box>
              </>
            )}
          </SpaceBetween>
        </Container>
      </div>
    </main>
  );
};
