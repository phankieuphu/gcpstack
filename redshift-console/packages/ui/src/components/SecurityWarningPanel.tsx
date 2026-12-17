import React from 'react';
import Alert from '@cloudscape-design/components/alert';
import SpaceBetween from '@cloudscape-design/components/space-between';

export interface SecurityWarningItem {
  id: string;
  severity: 'warning' | 'error' | 'info';
  title: string;
  message: string;
}

export interface SecurityWarningPanelProps {
  warnings: SecurityWarningItem[];
}

export const SecurityWarningPanel: React.FC<SecurityWarningPanelProps> = ({
  warnings,
}) => {
  if (warnings.length === 0) return null;

  return (
    <SpaceBetween size="xs">
      {warnings.map((warning) => (
        <Alert
          key={warning.id}
          type={warning.severity}
          header={warning.title}
        >
          {warning.message}
        </Alert>
      ))}
    </SpaceBetween>
  );
};
