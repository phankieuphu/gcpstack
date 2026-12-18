import React from 'react';
import Box from '@cloudscape-design/components/box';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';

export interface EmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  title,
  description,
  actionLabel,
  onAction,
  actionDisabled,
  secondaryActionLabel,
  onSecondaryAction,
}) => {
  return (
    <Box margin={{ vertical: 'xs' }} textAlign="center" color="inherit">
      <SpaceBetween size="m">
        <div>
          <Box variant="strong" color="inherit">
            {title}
          </Box>
          <Box variant="p" color="text-body-secondary">
            {description}
          </Box>
        </div>
        {(actionLabel || secondaryActionLabel) && (
          <SpaceBetween direction="horizontal" size="xs">
            {secondaryActionLabel && onSecondaryAction && (
              <Button onClick={onSecondaryAction}>{secondaryActionLabel}</Button>
            )}
            {actionLabel && onAction && (
              <Button
                variant="primary"
                onClick={onAction}
                disabled={actionDisabled}
              >
                {actionLabel}
              </Button>
            )}
          </SpaceBetween>
        )}
      </SpaceBetween>
    </Box>
  );
};
