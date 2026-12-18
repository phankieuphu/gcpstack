import React from 'react';
import Alert from '@cloudscape-design/components/alert';
import Checkbox from '@cloudscape-design/components/checkbox';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Box from '@cloudscape-design/components/box';

export interface CostWarningProps {
  title?: string;
  summary: string;
  estimatedRange?: {
    minAmount: string;
    maxAmount: string;
    currency: string;
    unit?: string;
  };
  assumptions?: string[];
  acknowledged?: boolean;
  onAcknowledgeChange?: (acknowledged: boolean) => void;
  acknowledgmentLabel?: string;
}

export const CostWarning: React.FC<CostWarningProps> = ({
  title = 'Billable AWS operation',
  summary,
  estimatedRange,
  assumptions = [],
  acknowledged,
  onAcknowledgeChange,
  acknowledgmentLabel = 'I acknowledge that this operation provisions billable AWS Redshift Serverless resources.',
}) => {
  return (
    <Alert type="warning" header={title}>
      <SpaceBetween size="s">
        <Box variant="p">{summary}</Box>
        {estimatedRange && (
          <Box variant="strong">
            Estimated compute cost: {estimatedRange.currency}{' '}
            {estimatedRange.minAmount} – {estimatedRange.maxAmount}{' '}
            {estimatedRange.unit ?? 'per active hour'}
          </Box>
        )}
        {assumptions.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 20 }}>
            {assumptions.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        )}
        {onAcknowledgeChange !== undefined && (
          <Checkbox
            checked={Boolean(acknowledged)}
            onChange={({ detail }) => onAcknowledgeChange(detail.checked)}
          >
            {acknowledgmentLabel}
          </Checkbox>
        )}
      </SpaceBetween>
    </Alert>
  );
};
