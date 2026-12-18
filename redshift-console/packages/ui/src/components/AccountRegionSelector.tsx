import React from 'react';
import Select, { type SelectProps } from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import type { AwsAccount, AwsRegion } from '@redshift-console/api-client';

export interface AccountRegionSelectorProps {
  accounts: AwsAccount[];
  selectedAccountId?: string;
  onAccountChange: (accountId: string) => void;
  regions: AwsRegion[];
  selectedRegion?: string;
  onRegionChange: (region: string) => void;
  loadingAccounts?: boolean;
  loadingRegions?: boolean;
  disabled?: boolean;
}

export const AccountRegionSelector: React.FC<AccountRegionSelectorProps> = ({
  accounts,
  selectedAccountId,
  onAccountChange,
  regions,
  selectedRegion,
  onRegionChange,
  loadingAccounts,
  loadingRegions,
  disabled,
}) => {
  const accountOptions: SelectProps.Option[] = accounts.map((acc) => ({
    value: acc.id,
    label: acc.alias ? `${acc.alias} (${acc.accountNumber})` : acc.accountNumber,
    description: acc.roleArn,
    disabled: acc.status === 'DISABLED',
  }));

  const selectedAccountOption =
    accountOptions.find((o) => o.value === selectedAccountId) ?? null;

  const regionOptions: SelectProps.Option[] = regions
    .filter((r) => r.enabled)
    .map((reg) => ({
      value: reg.code,
      label: `${reg.name} (${reg.code})`,
      description: reg.serverlessSupported
        ? 'Redshift Serverless supported'
        : 'Serverless unavailable',
      disabled: !reg.serverlessSupported,
    }));

  const selectedRegionOption =
    regionOptions.find((o) => o.value === selectedRegion) ?? null;

  return (
    <SpaceBetween direction="horizontal" size="xs">
      <div style={{ minWidth: 220 }}>
        <Select
          ariaLabel="AWS account selector"
          placeholder="Select AWS account"
          selectedOption={selectedAccountOption}
          options={accountOptions}
          statusType={loadingAccounts ? 'loading' : 'finished'}
          loadingText="Loading accounts..."
          empty="No authorized AWS accounts"
          disabled={disabled}
          onChange={({ detail }) => {
            if (detail.selectedOption.value) {
              onAccountChange(detail.selectedOption.value);
            }
          }}
        />
      </div>
      <div style={{ minWidth: 200 }}>
        <Select
          ariaLabel="AWS region selector"
          placeholder="Select AWS region"
          selectedOption={selectedRegionOption}
          options={regionOptions}
          statusType={loadingRegions ? 'loading' : 'finished'}
          loadingText="Loading regions..."
          empty="No enabled regions"
          disabled={disabled || !selectedAccountId}
          onChange={({ detail }) => {
            if (detail.selectedOption.value) {
              onRegionChange(detail.selectedOption.value);
            }
          }}
        />
      </div>
    </SpaceBetween>
  );
};
