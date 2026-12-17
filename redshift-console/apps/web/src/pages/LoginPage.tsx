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
  const [callbackError, setCallbackError] = useState<unknown>(null);
  const [processingCallback, setProcessingCallback] = useState(false);

  const returnTo =
    (location.state as { from?: string } | null)?.from ?? '/dashboard';

  const code = searchParams.get('code');
  const state = searchParams.get('state');

  useEffect(() => {
    if (isAuthenticated) {
      navigate(returnTo, { replace: true });
    }
  }, [isAuthenticated, navigate, returnTo]);

  useEffect(() => {
    if (!code || !state) return;
    let active = true;
    setProcessingCallback(true);
    client.auth
      .callback({ code, state })
      .then((res) => {
        if (!active) return;
        if (res.data.csrfToken) {
          client.setCsrfToken(res.data.csrfToken);
        }
        window.location.assign(returnTo);
      })
      .catch((err) => {
        if (active) setCallbackError(err);
      })
      .finally(() => {
        if (active) setProcessingCallback(false);
      });
    return () => {
      active = false;
    };
  }, [code, state, client, returnTo]);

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
