import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProvisioningWizard } from './ProvisioningWizard';

const FIXTURES = {
  existingNamespaces: [
    {
      name: 'existing-ns',
      databaseName: 'dev',
      adminUsername: 'admin',
      status: 'AVAILABLE' as const,
      awsStatus: 'AVAILABLE',
      iamRoles: [],
      createdAt: '2026-12-01T00:00:00Z',
    },
  ],
  vpcs: [
    { vpcId: 'vpc-1', name: 'prod-vpc', cidrBlock: '10.0.0.0/16', state: 'available', isDefault: false },
    { vpcId: 'vpc-2', name: 'stage-vpc', cidrBlock: '10.1.0.0/16', state: 'available', isDefault: false },
  ],
  subnets: [
    { subnetId: 'sub-1a', vpcId: 'vpc-1', name: 'priv-a', availabilityZone: 'us-east-1a', cidrBlock: '10.0.1.0/24', availableIpAddressCount: 250, isPublic: false },
    { subnetId: 'sub-1b', vpcId: 'vpc-1', name: 'priv-b', availabilityZone: 'us-east-1b', cidrBlock: '10.0.2.0/24', availableIpAddressCount: 250, isPublic: false },
    { subnetId: 'sub-1c', vpcId: 'vpc-1', name: 'priv-c', availabilityZone: 'us-east-1c', cidrBlock: '10.0.3.0/24', availableIpAddressCount: 250, isPublic: false },
    { subnetId: 'sub-2a', vpcId: 'vpc-2', name: 'stage-a', availabilityZone: 'us-east-1a', cidrBlock: '10.1.1.0/24', availableIpAddressCount: 250, isPublic: false },
  ],
  securityGroups: [
    { groupId: 'sg-1', vpcId: 'vpc-1', groupName: 'redshift-sg', description: 'Private access', rules: [] },
    { groupId: 'sg-2', vpcId: 'vpc-2', groupName: 'stage-sg', description: 'Stage access', rules: [] },
  ],
  iamRoles: [
    {
      id: 'role-1',
      name: 'RedshiftDataRole',
      arn: 'arn:aws:iam::123456789012:role/RedshiftDataRole',
      trustedByRedshift: true,
      hasS3Read: true,
      hasS3Write: true,
      createdAt: '2026-12-01T00:00:00Z',
    },
  ],
  kmsKeys: [],
};

describe('ProvisioningWizard', () => {
  it('validates namespace name inline and preserves values across step navigation', async () => {
    const user = userEvent.setup();
    const onValidateProvisioning = vi.fn().mockResolvedValue({
      valid: true,
      errors: [],
      warnings: [],
    });
    const onSubmitProvisioning = vi.fn().mockResolvedValue('op-999');

    render(
      <ProvisioningWizard
        {...FIXTURES}
        onValidateProvisioning={onValidateProvisioning}
        onSubmitProvisioning={onSubmitProvisioning}
        onCancel={() => {}}
      />,
    );

    const nsInput = screen.getByPlaceholderText('analytics');
    await user.type(nsInput, 'INVALID_NAME!');
    expect(
      screen.getByText(/Use 3–64 lowercase letters, digits, or hyphens/i),
    ).toBeInTheDocument();

    // Attempting to advance with invalid name keeps user on Step 1
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Namespace configuration')).toBeInTheDocument();

    await user.clear(nsInput);
    await user.type(nsInput, 'analytics');
    await user.click(screen.getByRole('button', { name: 'Next' }));

    // Now on Step 2: Authentication and security
    expect(screen.getByText('Encryption and auditing')).toBeInTheDocument();

    // Navigate back to Step 1 and confirm value was preserved
    await user.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getByPlaceholderText('analytics')).toHaveValue('analytics');
  });

  it('switches conditionally between CREATE and REUSE namespace modes', async () => {
    const user = userEvent.setup();

    render(
      <ProvisioningWizard
        {...FIXTURES}
        onValidateProvisioning={vi.fn()}
        onSubmitProvisioning={vi.fn()}
        onCancel={() => {}}
      />,
    );

    expect(screen.getByLabelText('Initial database name')).toBeInTheDocument();

    await user.click(screen.getByLabelText('Reuse existing namespace'));
    expect(
      screen.queryByLabelText('Initial database name'),
    ).not.toBeInTheDocument();
  });
});
