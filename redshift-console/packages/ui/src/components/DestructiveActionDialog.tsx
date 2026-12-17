import React, { useEffect, useState } from 'react';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Alert from '@cloudscape-design/components/alert';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Checkbox from '@cloudscape-design/components/checkbox';

export interface DestructiveActionDialogProps {
  visible: boolean;
  title: string;
  resourceType: string;
  resourceName: string;
  impactSummary: string[];
  allowFinalSnapshot?: boolean;
  loading?: boolean;
  errorMessage?: string;
  confirmButtonLabel?: string;
  onDismiss: () => void;
  onConfirm: (options: {
    createFinalSnapshot: boolean;
    finalSnapshotName?: string;
  }) => void;
}

export const DestructiveActionDialog: React.FC<DestructiveActionDialogProps> = ({
  visible,
  title,
  resourceType,
  resourceName,
  impactSummary,
  allowFinalSnapshot = false,
  loading = false,
  errorMessage,
  confirmButtonLabel = 'Delete permanently',
  onDismiss,
  onConfirm,
}) => {
  const [typedName, setTypedName] = useState('');
  const [createFinalSnapshot, setCreateFinalSnapshot] = useState(true);
  const [finalSnapshotName, setFinalSnapshotName] = useState(
    `${resourceName}-final-snapshot`,
  );

  useEffect(() => {
    if (visible) {
      setTypedName('');
      setCreateFinalSnapshot(allowFinalSnapshot);
      setFinalSnapshotName(`${resourceName}-final-snapshot`);
    }
  }, [visible, resourceName, allowFinalSnapshot]);

  const nameMatches = typedName === resourceName;
  const snapshotValid =
    !allowFinalSnapshot || !createFinalSnapshot || finalSnapshotName.trim().length > 0;

  return (
    <Modal
      visible={visible}
      onDismiss={onDismiss}
      header={title}
      closeAriaLabel="Close confirmation dialog"
      footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={onDismiss} disabled={loading}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={loading}
              disabled={!nameMatches || !snapshotValid || loading}
              onClick={() =>
                onConfirm({
                  createFinalSnapshot: allowFinalSnapshot && createFinalSnapshot,
                  finalSnapshotName:
                    allowFinalSnapshot && createFinalSnapshot
                      ? finalSnapshotName.trim()
                      : undefined,
                })
              }
            >
              {confirmButtonLabel}
            </Button>
          </SpaceBetween>
        </Box>
      }
    >
      <SpaceBetween size="m">
        <Alert type="warning" header={`Deleting ${resourceType}: ${resourceName}`}>
          <SpaceBetween size="xs">
            <div>
              This action is destructive and will be recorded in the immutable audit log.
            </div>
            {impactSummary.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 20 }}>
                {impactSummary.map((line, idx) => (
                  <li key={idx}>{line}</li>
                ))}
              </ul>
            )}
          </SpaceBetween>
        </Alert>

        {errorMessage && (
          <Alert type="error" header="Deletion failed">
            {errorMessage}
          </Alert>
        )}

        {allowFinalSnapshot && (
          <SpaceBetween size="s">
            <Checkbox
              checked={createFinalSnapshot}
              onChange={({ detail }) => setCreateFinalSnapshot(detail.checked)}
            >
              Create a final snapshot before deleting
            </Checkbox>
            {createFinalSnapshot && (
              <FormField
                label="Final snapshot name"
                errorText={
                  finalSnapshotName.trim().length === 0
                    ? 'Enter a snapshot name'
                    : undefined
                }
              >
                <Input
                  value={finalSnapshotName}
                  onChange={({ detail }) => setFinalSnapshotName(detail.value)}
                />
              </FormField>
            )}
          </SpaceBetween>
        )}

        <FormField
          label={`Confirm by typing "${resourceName}"`}
          description="Type the exact resource name to confirm deletion."
          errorText={
            typedName.length > 0 && !nameMatches
              ? `Input must match "${resourceName}" exactly.`
              : undefined
          }
        >
          <Input
            ariaLabel={`Confirm deletion of ${resourceName}`}
            placeholder={resourceName}
            value={typedName}
            onChange={({ detail }) => setTypedName(detail.value)}
          />
        </FormField>
      </SpaceBetween>
    </Modal>
  );
};
