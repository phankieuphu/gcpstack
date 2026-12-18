import React, { useMemo, useState } from 'react';
import Wizard from '@cloudscape-design/components/wizard';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import RadioGroup from '@cloudscape-design/components/radio-group';
import Toggle from '@cloudscape-design/components/toggle';
import Select from '@cloudscape-design/components/select';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import type {
  IamRole,
  KmsKey,
  Namespace,
  NetworkValidationResult,
  Operation,
  ProvisioningRequest,
  ProvisioningValidationResult,
  SecurityGroup,
  Subnet,
  Vpc,
  WorkgroupEndpoint,
} from '@redshift-console/api-client';
import { ResourceSelector } from './ResourceSelector';
import { TagEditor, tagsListToRecord, type TagItem } from './TagEditor';
import { ConfigurationSummary } from './ConfigurationSummary';
import { CostWarning } from './CostWarning';
import { NetworkValidationPanel } from './NetworkValidationPanel';
import { SecurityWarningPanel, type SecurityWarningItem } from './SecurityWarningPanel';
import { OperationProgress } from './OperationProgress';
import { ErrorPanel } from './ErrorPanel';

export interface ProvisioningWizardProps {
  existingNamespaces: Namespace[];
  vpcs: Vpc[];
  subnets: Subnet[];
  securityGroups: SecurityGroup[];
  iamRoles: IamRole[];
  kmsKeys: KmsKey[];
  loadingResources?: boolean;
  onValidateNetwork?: (input: ProvisioningRequest['network']) => Promise<NetworkValidationResult>;
  onValidateProvisioning: (input: ProvisioningRequest) => Promise<ProvisioningValidationResult>;
  onSubmitProvisioning: (input: ProvisioningRequest) => Promise<string>;
  activeOperation?: Operation;
  workgroupEndpoint?: WorkgroupEndpoint;
  onRetryOperation?: (operationId: string) => void;
  onRefreshOperation?: () => void;
  onCancel: () => void;
  onCompleteNavigation?: (workgroupName: string) => void;
}

const RESOURCE_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const DB_IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,62}$/;
const RPU_OPTIONS = [8, 16, 32, 64, 128, 256, 512];

export const ProvisioningWizard: React.FC<ProvisioningWizardProps> = ({
  existingNamespaces,
  vpcs,
  subnets,
  securityGroups,
  iamRoles,
  kmsKeys,
  loadingResources = false,
  onValidateNetwork,
  onValidateProvisioning,
  onSubmitProvisioning,
  activeOperation,
  workgroupEndpoint,
  onRetryOperation,
  onRefreshOperation,
  onCancel,
  onCompleteNavigation,
}) => {
  const [activeStepIndex, setActiveStepIndex] = useState(0);

  // Step 1: Namespace
  const [namespaceMode, setNamespaceMode] = useState<'CREATE' | 'REUSE'>('CREATE');
  const [namespaceName, setNamespaceName] = useState('');
  const [databaseName, setDatabaseName] = useState('warehouse');
  const [adminUsername, setAdminUsername] = useState('warehouse_admin');
  const [credentialMode, setCredentialMode] = useState<'AWS_MANAGED' | 'SECRETS_MANAGER'>(
    'AWS_MANAGED',
  );

  // Step 2: Authentication & security
  const [encryptionMode, setEncryptionMode] = useState<'AWS_MANAGED' | 'CUSTOMER_MANAGED'>(
    'AWS_MANAGED',
  );
  const [kmsKeyId, setKmsKeyId] = useState('');
  const [requireSsl, setRequireSsl] = useState(true);
  const [auditLogging, setAuditLogging] = useState(true);

  // Step 3: Workgroup
  const [workgroupName, setWorkgroupName] = useState('');
  const [baseCapacity, setBaseCapacity] = useState(32);
  const [maxCapacity, setMaxCapacity] = useState<number>(128);
  const [usageLimitRpuHours, setUsageLimitRpuHours] = useState('');

  // Step 4: Networking
  const [vpcId, setVpcId] = useState('');
  const [subnetIds, setSubnetIds] = useState<string[]>([]);
  const [securityGroupIds, setSecurityGroupIds] = useState<string[]>([]);
  const [publiclyAccessible, setPubliclyAccessible] = useState(false);
  const [enhancedVpcRouting, setEnhancedVpcRouting] = useState(true);
  const [networkValidation, setNetworkValidation] = useState<NetworkValidationResult>();
  const [validatingNetwork, setValidatingNetwork] = useState(false);

  // Step 5: Permissions
  const [iamRoleArns, setIamRoleArns] = useState<string[]>([]);
  const [defaultIamRoleArn, setDefaultIamRoleArn] = useState('');

  // Step 6: Tags
  const [tags, setTags] = useState<TagItem[]>([
    { key: 'Environment', value: 'development' },
    { key: 'ManagedBy', value: 'redshift-console' },
  ]);

  // Step 7: Review & validation
  const [costAcknowledged, setCostAcknowledged] = useState(false);
  const [validationResult, setValidationResult] = useState<ProvisioningValidationResult>();
  const [validatingReview, setValidatingReview] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);

  // Step 8: Provisioning state
  const [submitting, setSubmitting] = useState(false);
  const [submittedOperationId, setSubmittedOperationId] = useState<string | undefined>(
    activeOperation?.id,
  );

  const filteredSubnets = useMemo(
    () => (vpcId ? subnets.filter((s) => s.vpcId === vpcId) : []),
    [subnets, vpcId],
  );

  const filteredSecurityGroups = useMemo(
    () => (vpcId ? securityGroups.filter((sg) => sg.vpcId === vpcId) : []),
    [securityGroups, vpcId],
  );

  const buildPayload = (): ProvisioningRequest => ({
    namespace: {
      mode: namespaceMode,
      name: namespaceName.trim(),
      ...(namespaceMode === 'CREATE'
        ? {
            databaseName: databaseName.trim(),
            adminUsername: adminUsername.trim(),
            credentialMode,
          }
        : {}),
      iamRoleArns,
      defaultIamRoleArn: defaultIamRoleArn || iamRoleArns[0] || undefined,
    },
    workgroup: {
      name: workgroupName.trim(),
      baseCapacity,
      maxCapacity,
      usageLimitRpuHours: usageLimitRpuHours ? Number(usageLimitRpuHours) : undefined,
      usageLimitPeriod: usageLimitRpuHours ? 'monthly' : undefined,
      usageLimitBreachAction: usageLimitRpuHours ? 'emit-metric' : undefined,
    },
    network: {
      vpcId,
      subnetIds,
      securityGroupIds,
      publiclyAccessible,
      enhancedVpcRouting,
    },
    security: {
      encryptionMode,
      kmsKeyId: encryptionMode === 'CUSTOMER_MANAGED' ? kmsKeyId : undefined,
      requireSsl,
      auditLogging,
    },
    tags: tagsListToRecord(tags),
    costAcknowledged,
  });

  // Inline step validation errors
  const stepErrors = useMemo(() => {
    const errors: Record<string, string> = {};

    if (!namespaceName.trim()) {
      errors.namespaceName =
        namespaceMode === 'CREATE'
          ? 'Namespace name is required.'
          : 'Select an existing namespace.';
    } else if (namespaceMode === 'CREATE' && !RESOURCE_NAME_RE.test(namespaceName.trim())) {
      errors.namespaceName =
        'Use 3–64 lowercase letters, digits, or hyphens (cannot start or end with a hyphen).';
    }

    if (namespaceMode === 'CREATE') {
      if (!DB_IDENTIFIER_RE.test(databaseName.trim())) {
        errors.databaseName =
          'Database name must start with a lowercase letter and use letters, digits, or underscores.';
      }
      if (!DB_IDENTIFIER_RE.test(adminUsername.trim())) {
        errors.adminUsername =
          'Admin username must start with a lowercase letter and use letters, digits, or underscores.';
      }
    }

    if (encryptionMode === 'CUSTOMER_MANAGED' && !kmsKeyId) {
      errors.kmsKeyId = 'Select a customer-managed KMS key.';
    }

    if (!workgroupName.trim()) {
      errors.workgroupName = 'Workgroup name is required.';
    } else if (!RESOURCE_NAME_RE.test(workgroupName.trim())) {
      errors.workgroupName =
        'Use 3–64 lowercase letters, digits, or hyphens (cannot start or end with a hyphen).';
    }

    if (maxCapacity < baseCapacity) {
      errors.maxCapacity = 'Maximum capacity must be greater than or equal to base capacity.';
    }

    if (usageLimitRpuHours && (Number.isNaN(Number(usageLimitRpuHours)) || Number(usageLimitRpuHours) <= 0)) {
      errors.usageLimitRpuHours = 'Usage limit must be a positive number of RPU-hours.';
    }

    if (!vpcId) {
      errors.vpcId = 'Select a VPC.';
    }
    if (subnetIds.length < 3) {
      errors.subnetIds =
        'Select at least 3 subnets across distinct availability zones for Redshift Serverless.';
    }
    if (securityGroupIds.length === 0) {
      errors.securityGroupIds = 'Select at least 1 security group.';
    }

    return errors;
  }, [
    namespaceMode,
    namespaceName,
    databaseName,
    adminUsername,
    encryptionMode,
    kmsKeyId,
    workgroupName,
    baseCapacity,
    maxCapacity,
    usageLimitRpuHours,
    vpcId,
    subnetIds,
    securityGroupIds,
  ]);

  const stepIsValid = (idx: number): boolean => {
    switch (idx) {
      case 0:
        return !stepErrors.namespaceName && !stepErrors.databaseName && !stepErrors.adminUsername;
      case 1:
        return !stepErrors.kmsKeyId;
      case 2:
        return !stepErrors.workgroupName && !stepErrors.maxCapacity && !stepErrors.usageLimitRpuHours;
      case 3:
        return !stepErrors.vpcId && !stepErrors.subnetIds && !stepErrors.securityGroupIds;
      case 4:
        return true;
      case 5: {
        const seen = new Set<string>();
        for (const t of tags) {
          const k = t.key.trim();
          if (!k || k.toLowerCase().startsWith('aws:') || seen.has(k)) return false;
          seen.add(k);
        }
        return true;
      }
      case 6: {
        const hasBlockingErrors = Boolean(
          validationResult && validationResult.errors.length > 0,
        );
        return costAcknowledged && !hasBlockingErrors && !validatingReview;
      }
      default:
        return true;
    }
  };

  const securityWarnings: SecurityWarningItem[] = useMemo(() => {
    const list: SecurityWarningItem[] = [];
    if (publiclyAccessible) {
      list.push({
        id: 'public-access',
        severity: 'warning',
        title: 'Public accessibility enabled',
        message:
          'Private connectivity is recommended by default. Public endpoints expose the workgroup to internet-routable traffic subject to security group rules.',
      });
    }
    if (!requireSsl) {
      list.push({
        id: 'ssl-disabled',
        severity: 'warning',
        title: 'TLS/SSL not enforced',
        message:
          'Disabling require_ssl permits unencrypted database connections. Keep SSL enabled for production workloads.',
      });
    }
    if (!auditLogging) {
      list.push({
        id: 'audit-disabled',
        severity: 'info',
        title: 'Database audit logging disabled',
        message:
          'Enabling user and connection audit logs improves security traceability.',
      });
    }
    return list;
  }, [publiclyAccessible, requireSsl, auditLogging]);

  const handleVpcChange = (nextVpcId: string) => {
    if (nextVpcId !== vpcId) {
      setVpcId(nextVpcId);
      // Reset dependent selections when VPC changes
      setSubnetIds([]);
      setSecurityGroupIds([]);
      setNetworkValidation(undefined);
    }
  };

  const runBackendValidation = async () => {
    setValidatingReview(true);
    setSubmitError(null);
    try {
      const result = await onValidateProvisioning(buildPayload());
      setValidationResult(result);
    } catch (err) {
      setSubmitError(err);
    } finally {
      setValidatingReview(false);
    }
  };

  const handleNavigate = async (requestedIndex: number) => {
    setSubmitError(null);
    if (requestedIndex > activeStepIndex && !stepIsValid(activeStepIndex)) {
      return;
    }
    setActiveStepIndex(requestedIndex);
    if (requestedIndex === 6) {
      await runBackendValidation();
    }
  };

  const handleProvisionSubmit = async () => {
    if (submitting || submittedOperationId) return;
    if (!stepIsValid(6)) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      const opId = await onSubmitProvisioning(buildPayload());
      setSubmittedOperationId(opId);
      setActiveStepIndex(7);
    } catch (err) {
      setSubmitError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const hasBlockingReviewErrors = Boolean(
    validationResult && validationResult.errors.length > 0,
  );

  return (
    <Wizard
      activeStepIndex={activeStepIndex}
      onNavigate={({ detail }) => {
        void handleNavigate(detail.requestedStepIndex);
      }}
      onCancel={onCancel}
      onSubmit={() => {
        if (activeStepIndex === 6) {
          void handleProvisionSubmit();
        } else if (activeStepIndex === 7 && onCompleteNavigation) {
          onCompleteNavigation(workgroupName);
        }
      }}
      isLoadingNextStep={validatingReview || submitting}
      i18nStrings={{
        stepNumberLabel: (stepNumber) => `Step ${stepNumber}`,
        collapsedStepsLabel: (stepNumber, stepsCount) =>
          `Step ${stepNumber} of ${stepsCount}`,
        navigationAriaLabel: 'Provisioning steps',
        cancelButton: 'Cancel',
        previousButton: 'Previous',
        nextButton: 'Next',
        submitButton:
          activeStepIndex === 7
            ? 'View workgroup'
            : 'Provision Redshift Serverless',
        optional: 'optional',
      }}
      steps={[
        {
          title: 'Namespace',
          description: 'Create a new Redshift Serverless namespace or reuse an existing one.',
          errorText:
            !stepIsValid(0) && activeStepIndex === 0
              ? 'Resolve namespace field errors before continuing.'
              : undefined,
          content: (
            <Container header={<Header variant="h2">Namespace configuration</Header>}>
              <SpaceBetween size="m">
                <FormField label="Namespace mode">
                  <RadioGroup
                    value={namespaceMode}
                    onChange={({ detail }) => {
                      const nextMode = detail.value as 'CREATE' | 'REUSE';
                      setNamespaceMode(nextMode);
                      setNamespaceName('');
                    }}
                    items={[
                      {
                        value: 'CREATE',
                        label: 'Create new namespace',
                        description: 'Provision a dedicated storage and database catalog namespace.',
                      },
                      {
                        value: 'REUSE',
                        label: 'Reuse existing namespace',
                        description: 'Attach a new workgroup to an existing namespace in this region.',
                      },
                    ]}
                  />
                </FormField>

                {namespaceMode === 'CREATE' ? (
                  <>
                    <FormField
                      label="Namespace name"
                      description="Unique identifier within the selected AWS account and region."
                      errorText={namespaceName ? stepErrors.namespaceName : undefined}
                    >
                      <Input
                        value={namespaceName}
                        placeholder="analytics"
                        onChange={({ detail }) => setNamespaceName(detail.value)}
                      />
                    </FormField>
                    <ColumnLayout columns={2}>
                      <FormField
                        label="Initial database name"
                        errorText={stepErrors.databaseName}
                      >
                        <Input
                          value={databaseName}
                          onChange={({ detail }) => setDatabaseName(detail.value)}
                        />
                      </FormField>
                      <FormField
                        label="Administrator username"
                        errorText={stepErrors.adminUsername}
                      >
                        <Input
                          value={adminUsername}
                          onChange={({ detail }) => setAdminUsername(detail.value)}
                        />
                      </FormField>
                    </ColumnLayout>
                    <FormField label="Administrator credentials">
                      <RadioGroup
                        value={credentialMode}
                        onChange={({ detail }) =>
                          setCredentialMode(detail.value as 'AWS_MANAGED' | 'SECRETS_MANAGER')
                        }
                        items={[
                          {
                            value: 'AWS_MANAGED',
                            label: 'AWS-managed admin secret (Recommended)',
                            description: 'Managed automatically in AWS Secrets Manager with zero plaintext passwords.',
                          },
                          {
                            value: 'SECRETS_MANAGER',
                            label: 'Existing Secrets Manager reference',
                            description: 'Use a pre-approved secret reference configured by an administrator.',
                          },
                        ]}
                      />
                    </FormField>
                  </>
                ) : (
                  <ResourceSelector
                    label="Existing namespace"
                    options={existingNamespaces.map((ns) => ({
                      value: ns.name,
                      label: ns.name,
                      description: `Database: ${ns.databaseName} · Status: ${ns.status}`,
                    }))}
                    value={namespaceName}
                    onChange={setNamespaceName}
                    loading={loadingResources}
                    errorText={stepErrors.namespaceName}
                  />
                )}
              </SpaceBetween>
            </Container>
          ),
        },
        {
          title: 'Authentication and security',
          description: 'Configure encryption at rest, transport security, and audit logging.',
          content: (
            <SpaceBetween size="m">
              <SecurityWarningPanel warnings={securityWarnings} />
              <Container header={<Header variant="h2">Encryption and auditing</Header>}>
                <SpaceBetween size="m">
                  <FormField label="Encryption key">
                    <RadioGroup
                      value={encryptionMode}
                      onChange={({ detail }) =>
                        setEncryptionMode(detail.value as 'AWS_MANAGED' | 'CUSTOMER_MANAGED')
                      }
                      items={[
                        {
                          value: 'AWS_MANAGED',
                          label: 'AWS-owned KMS key',
                          description: 'Encrypt warehouse data using the default AWS-managed key.',
                        },
                        {
                          value: 'CUSTOMER_MANAGED',
                          label: 'Customer-managed KMS key',
                          description: 'Select an authorized AWS KMS key in this region.',
                        },
                      ]}
                    />
                  </FormField>
                  {encryptionMode === 'CUSTOMER_MANAGED' && (
                    <ResourceSelector
                      label="KMS key"
                      options={kmsKeys.map((k) => ({
                        value: k.keyId,
                        label: k.alias ? `${k.alias} (${k.keyId})` : k.keyId,
                        description: k.description ?? k.arn,
                      }))}
                      value={kmsKeyId}
                      onChange={setKmsKeyId}
                      loading={loadingResources}
                      errorText={stepErrors.kmsKeyId}
                    />
                  )}
                  <Toggle
                    checked={requireSsl}
                    onChange={({ detail }) => setRequireSsl(detail.checked)}
                  >
                    Require SSL/TLS for all client connections
                  </Toggle>
                  <Toggle
                    checked={auditLogging}
                    onChange={({ detail }) => setAuditLogging(detail.checked)}
                  >
                    Enable database user and connection audit logs
                  </Toggle>
                </SpaceBetween>
              </Container>
            </SpaceBetween>
          ),
        },
        {
          title: 'Workgroup',
          description: 'Configure compute capacity (RPUs) and optional usage limits.',
          content: (
            <Container header={<Header variant="h2">Workgroup compute settings</Header>}>
              <SpaceBetween size="m">
                <FormField
                  label="Workgroup name"
                  errorText={workgroupName ? stepErrors.workgroupName : undefined}
                >
                  <Input
                    value={workgroupName}
                    placeholder="analytics-workgroup"
                    onChange={({ detail }) => setWorkgroupName(detail.value)}
                  />
                </FormField>
                <ColumnLayout columns={2}>
                  <FormField label="Base capacity (RPUs)">
                    <Select
                      selectedOption={{
                        value: String(baseCapacity),
                        label: `${baseCapacity} RPUs`,
                      }}
                      options={RPU_OPTIONS.map((v) => ({
                        value: String(v),
                        label: `${v} RPUs`,
                      }))}
                      onChange={({ detail }) => {
                        const next = Number(detail.selectedOption.value);
                        setBaseCapacity(next);
                        if (maxCapacity < next) setMaxCapacity(next);
                      }}
                    />
                  </FormField>
                  <FormField
                    label="Maximum capacity (RPUs)"
                    errorText={stepErrors.maxCapacity}
                  >
                    <Select
                      selectedOption={{
                        value: String(maxCapacity),
                        label: `${maxCapacity} RPUs`,
                      }}
                      options={RPU_OPTIONS.map((v) => ({
                        value: String(v),
                        label: `${v} RPUs`,
                      }))}
                      onChange={({ detail }) =>
                        setMaxCapacity(Number(detail.selectedOption.value))
                      }
                    />
                  </FormField>
                </ColumnLayout>
                <FormField
                  label="Monthly usage limit (RPU-hours)"
                  description="Optional guardrail to emit alerts when serverless compute exceeds this threshold."
                  errorText={stepErrors.usageLimitRpuHours}
                >
                  <Input
                    type="number"
                    placeholder="e.g. 500"
                    value={usageLimitRpuHours}
                    onChange={({ detail }) => setUsageLimitRpuHours(detail.value)}
                  />
                </FormField>
              </SpaceBetween>
            </Container>
          ),
        },
        {
          title: 'Networking',
          description: 'Select VPC, subnets, security groups, and connectivity mode.',
          content: (
            <SpaceBetween size="m">
              <SecurityWarningPanel warnings={securityWarnings} />
              <Container header={<Header variant="h2">VPC and connectivity</Header>}>
                <SpaceBetween size="m">
                  <ResourceSelector
                    label="VPC"
                    description="Changing the VPC resets dependent subnet and security group selections."
                    options={vpcs.map((v) => ({
                      value: v.vpcId,
                      label: v.name ? `${v.name} (${v.vpcId})` : v.vpcId,
                      description: `CIDR: ${v.cidrBlock}`,
                    }))}
                    value={vpcId}
                    onChange={handleVpcChange}
                    loading={loadingResources}
                    errorText={stepErrors.vpcId}
                  />
                  <ResourceSelector
                    multiple
                    label="Subnets"
                    description="Select at least 3 subnets in the selected VPC across distinct availability zones."
                    options={filteredSubnets.map((s) => ({
                      value: s.subnetId,
                      label: s.name ? `${s.name} (${s.subnetId})` : s.subnetId,
                      description: `${s.availabilityZone} · ${s.cidrBlock} · ${s.isPublic ? 'Public' : 'Private'}`,
                    }))}
                    values={subnetIds}
                    onChange={(vals) => {
                      setSubnetIds(vals);
                      setNetworkValidation(undefined);
                    }}
                    disabled={!vpcId}
                    loading={loadingResources}
                    errorText={vpcId ? stepErrors.subnetIds : undefined}
                  />
                  <ResourceSelector
                    multiple
                    label="Security groups"
                    options={filteredSecurityGroups.map((sg) => ({
                      value: sg.groupId,
                      label: `${sg.groupName} (${sg.groupId})`,
                      description: sg.description,
                    }))}
                    values={securityGroupIds}
                    onChange={(vals) => {
                      setSecurityGroupIds(vals);
                      setNetworkValidation(undefined);
                    }}
                    disabled={!vpcId}
                    loading={loadingResources}
                    errorText={vpcId ? stepErrors.securityGroupIds : undefined}
                  />
                  <Toggle
                    checked={publiclyAccessible}
                    onChange={({ detail }) => setPubliclyAccessible(detail.checked)}
                  >
                    Turn on publicly accessible endpoint (private networking recommended)
                  </Toggle>
                  <Toggle
                    checked={enhancedVpcRouting}
                    onChange={({ detail }) => setEnhancedVpcRouting(detail.checked)}
                  >
                    Enable enhanced VPC routing
                  </Toggle>
                </SpaceBetween>
              </Container>

              <NetworkValidationPanel
                result={networkValidation}
                loading={validatingNetwork}
                onValidate={
                  onValidateNetwork && vpcId && subnetIds.length > 0 && securityGroupIds.length > 0
                    ? async () => {
                        setValidatingNetwork(true);
                        try {
                          const res = await onValidateNetwork({
                            vpcId,
                            subnetIds,
                            securityGroupIds,
                            publiclyAccessible,
                            enhancedVpcRouting,
                          });
                          setNetworkValidation(res);
                        } finally {
                          setValidatingNetwork(false);
                        }
                      }
                    : undefined
                }
              />
            </SpaceBetween>
          ),
        },
        {
          title: 'Permissions',
          description: 'Associate IAM roles for S3 COPY/UNLOAD and AWS service integrations.',
          isOptional: true,
          content: (
            <Container header={<Header variant="h2">IAM roles</Header>}>
              <SpaceBetween size="m">
                <ResourceSelector
                  multiple
                  label="Associated IAM roles"
                  description="Select IAM roles trusted by Redshift Serverless."
                  options={iamRoles.map((r) => ({
                    value: r.arn,
                    label: r.name,
                    description: `${r.arn}${r.hasS3Read ? ' · S3 Read' : ''}${r.hasS3Write ? ' · S3 Write' : ''}`,
                    disabled: !r.trustedByRedshift,
                  }))}
                  values={iamRoleArns}
                  onChange={(vals) => {
                    setIamRoleArns(vals);
                    if (!vals.includes(defaultIamRoleArn)) {
                      setDefaultIamRoleArn(vals[0] ?? '');
                    }
                  }}
                  loading={loadingResources}
                />
                {iamRoleArns.length > 0 && (
                  <ResourceSelector
                    label="Default IAM role"
                    options={iamRoleArns.map((arn) => {
                      const role = iamRoles.find((r) => r.arn === arn);
                      return {
                        value: arn,
                        label: role ? role.name : arn,
                        description: arn,
                      };
                    })}
                    value={defaultIamRoleArn}
                    onChange={setDefaultIamRoleArn}
                  />
                )}
              </SpaceBetween>
            </Container>
          ),
        },
        {
          title: 'Tags',
          description: 'Attach ownership, environment, and cost-allocation metadata.',
          isOptional: true,
          content: (
            <Container header={<Header variant="h2">Resource tags</Header>}>
              <TagEditor tags={tags} onChange={setTags} />
            </Container>
          ),
        },
        {
          title: 'Review',
          description: 'Review configuration, backend validation checks, and estimated costs.',
          content: (
            <SpaceBetween size="m">
              {Boolean(submitError) && (
                <ErrorPanel error={submitError} onRetry={() => void runBackendValidation()} />
              )}

              <Container
                header={
                  <Header
                    variant="h2"
                    actions={
                      <Button
                        loading={validatingReview}
                        onClick={() => void runBackendValidation()}
                      >
                        Re-run validation
                      </Button>
                    }
                  >
                    Pre-provisioning validation
                  </Header>
                }
              >
                <SpaceBetween size="s">
                  {validationResult && validationResult.errors.length > 0 && (
                    <Alert type="error" header="Blocking validation errors">
                      <ul style={{ margin: 0, paddingLeft: 20 }}>
                        {validationResult.errors.map((err, i) => (
                          <li key={i}>
                            {err.field ? <strong>{err.field}: </strong> : null}
                            {err.message}
                          </li>
                        ))}
                      </ul>
                    </Alert>
                  )}

                  {validationResult && validationResult.warnings.length > 0 && (
                    <Alert type="warning" header="Configuration warnings (non-blocking)">
                      <ul style={{ margin: 0, paddingLeft: 20 }}>
                        {validationResult.warnings.map((w, i) => (
                          <li key={i}>
                            {w.field ? <strong>{w.field}: </strong> : null}
                            {w.message}
                          </li>
                        ))}
                      </ul>
                    </Alert>
                  )}

                  {validationResult &&
                    validationResult.valid &&
                    validationResult.errors.length === 0 && (
                      <Alert type="success" header="Configuration validated">
                        Backend AWS compatibility checks passed.
                      </Alert>
                    )}

                  {!validationResult && !validatingReview && (
                    <Box color="text-body-secondary">
                      Run validation to verify capacity, networking, and IAM permissions before provisioning.
                    </Box>
                  )}
                </SpaceBetween>
              </Container>

              <ConfigurationSummary
                onEditStep={(stepIdx) => setActiveStepIndex(stepIdx)}
                sections={[
                  {
                    title: 'Namespace',
                    stepIndex: 0,
                    fields: [
                      { label: 'Mode', value: namespaceMode },
                      { label: 'Namespace name', value: namespaceName },
                      ...(namespaceMode === 'CREATE'
                        ? [
                            { label: 'Database', value: databaseName },
                            { label: 'Admin username', value: adminUsername },
                            { label: 'Credentials', value: credentialMode },
                          ]
                        : []),
                    ],
                  },
                  {
                    title: 'Authentication & Security',
                    stepIndex: 1,
                    fields: [
                      { label: 'Encryption', value: encryptionMode },
                      { label: 'Require SSL', value: requireSsl ? 'Enabled' : 'Disabled' },
                      { label: 'Audit logging', value: auditLogging ? 'Enabled' : 'Disabled' },
                    ],
                  },
                  {
                    title: 'Workgroup',
                    stepIndex: 2,
                    fields: [
                      { label: 'Workgroup name', value: workgroupName },
                      { label: 'Base capacity', value: `${baseCapacity} RPUs` },
                      { label: 'Max capacity', value: `${maxCapacity} RPUs` },
                      {
                        label: 'Monthly usage limit',
                        value: usageLimitRpuHours ? `${usageLimitRpuHours} RPU-hours` : 'None',
                      },
                    ],
                  },
                  {
                    title: 'Networking & Permissions',
                    stepIndex: 3,
                    fields: [
                      { label: 'VPC', value: vpcId },
                      { label: 'Subnets', value: subnetIds.join(', ') },
                      { label: 'Security groups', value: securityGroupIds.join(', ') },
                      {
                        label: 'Connectivity',
                        value: publiclyAccessible ? 'Publicly accessible' : 'Private only',
                      },
                      {
                        label: 'IAM roles',
                        value: iamRoleArns.length > 0 ? iamRoleArns.join(', ') : 'None',
                      },
                    ],
                  },
                ]}
              />

              <CostWarning
                summary={`Provisioning "${workgroupName}" with ${baseCapacity}–${maxCapacity} RPUs incurs AWS Redshift Serverless compute and storage charges while active.`}
                estimatedRange={
                  validationResult?.estimatedHourlyCost
                    ? {
                        minAmount: validationResult.estimatedHourlyCost.minAmount,
                        maxAmount: validationResult.estimatedHourlyCost.maxAmount,
                        currency: validationResult.estimatedHourlyCost.currency,
                      }
                    : undefined
                }
                assumptions={validationResult?.estimatedHourlyCost?.assumptions}
                acknowledged={costAcknowledged}
                onAcknowledgeChange={setCostAcknowledged}
              />

              {hasBlockingReviewErrors && (
                <Alert type="error" header="Submission disabled">
                  Fix all blocking validation errors above before provisioning.
                </Alert>
              )}

              <Box float="right">
                <Button
                  variant="primary"
                  loading={submitting}
                  disabled={
                    !costAcknowledged ||
                    hasBlockingReviewErrors ||
                    validatingReview ||
                    submitting ||
                    Boolean(submittedOperationId)
                  }
                  onClick={() => void handleProvisionSubmit()}
                >
                  Confirm and provision
                </Button>
              </Box>
            </SpaceBetween>
          ),
        },
        {
          title: 'Provision',
          description: 'Track asynchronous AWS provisioning progress and endpoint availability.',
          content: (
            <SpaceBetween size="m">
              {activeOperation ? (
                <OperationProgress
                  operation={activeOperation}
                  onRetry={onRetryOperation}
                  onRefresh={onRefreshOperation}
                />
              ) : (
                <Alert type="info" header="Provisioning submitted">
                  {submittedOperationId
                    ? `Tracking operation ${submittedOperationId}. You may leave this page and reopen progress from Activity History at any time.`
                    : 'Submit the review step to start provisioning.'}
                </Alert>
              )}

              {workgroupEndpoint && (
                <Container header={<Header variant="h3">Workgroup connection endpoint</Header>}>
                  <ColumnLayout columns={2} variant="text-grid">
                    <div>
                      <Box variant="awsui-key-label">Endpoint</Box>
                      <code>
                        {workgroupEndpoint.address}:{workgroupEndpoint.port}
                      </code>
                    </div>
                    <div>
                      <Box variant="awsui-key-label">JDBC URL</Box>
                      <code>{workgroupEndpoint.jdbcUrl}</code>
                    </div>
                  </ColumnLayout>
                </Container>
              )}
            </SpaceBetween>
          ),
        },
      ]}
    />
  );
};
