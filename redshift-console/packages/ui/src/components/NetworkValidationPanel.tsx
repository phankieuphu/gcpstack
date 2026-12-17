import React from 'react';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import type { NetworkValidationResult } from '@redshift-console/api-client';
import { ResourceStatusBadge } from './ResourceStatusBadge';

export interface NetworkValidationPanelProps {
  result?: NetworkValidationResult;
  loading?: boolean;
  onValidate?: () => void;
  title?: string;
}

export const NetworkValidationPanel: React.FC<NetworkValidationPanelProps> = ({
  result,
  loading = false,
  onValidate,
  title = 'Network validation',
}) => {
  return (
    <Container
      header={
        <Header
          variant="h3"
          actions={
            onValidate ? (
              <Button loading={loading} onClick={onValidate}>
                Validate network
              </Button>
            ) : undefined
          }
        >
          {title}
        </Header>
      }
    >
      {!result ? (
        <Box color="text-body-secondary">
          Select a VPC, subnets across availability zones, and security groups, then run network validation to verify Redshift Serverless prerequisites.
        </Box>
      ) : (
        <SpaceBetween size="s">
          <div role="status" aria-live="polite">
            <ResourceStatusBadge
              status={result.valid ? 'PASS' : 'FAIL'}
              label={
                result.valid
                  ? 'All network prerequisites satisfied'
                  : 'Network configuration requires attention'
              }
            />
          </div>
          {result.checks.map((check) => (
            <SpaceBetween key={check.id} size="xxs">
              <SpaceBetween direction="horizontal" size="s">
                <ResourceStatusBadge status={check.status} />
                <Box variant="strong">{check.label}</Box>
              </SpaceBetween>
              <Box color="text-body-secondary" padding={{ left: 'l' }}>
                {check.message}
              </Box>
            </SpaceBetween>
          ))}
        </SpaceBetween>
      )}
    </Container>
  );
};
