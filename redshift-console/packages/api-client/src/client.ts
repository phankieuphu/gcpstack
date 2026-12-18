import {
  HttpClient,
  createIdempotencyKey,
  listParamsToQuery,
  scopePath,
  type HttpClientConfig,
  type RequestOptions,
} from './http';
import type {
  AddSecurityGroupRuleRequest,
  ApiResponse,
  AuditLogEntry,
  AuditLogQueryParams,
  AuthMeResponse,
  AwsAccount,
  AwsRegion,
  AwsScope,
  CatalogNode,
  ConfirmationRequest,
  ConfirmationToken,
  CostEstimate,
  CreateDatabasePrincipalRequest,
  CreateIamPolicyRequest,
  CreateIamRoleRequest,
  CreateNamespaceRequest,
  CreateRdsIntegrationRequest,
  CreateS3BucketRequest,
  CreateSavedQueryRequest,
  CreateSecretRequest,
  CreateSecurityGroupRequest,
  CreateSnapshotRequest,
  CreateSubnetRequest,
  CreateUsageLimitRequest,
  CreateVpcRequest,
  CreateWorkgroupRequest,
  DashboardSummary,
  DeleteObjectsResult,
  DatabaseGrantRequest,
  DatabasePrincipal,
  ExecuteQueryRequest,
  ExportRequest,
  IamPolicy,
  IamRole,
  IamValidationRequest,
  IamValidationResult,
  ImportRequest,
  InitiateUploadRequest,
  InitiateUploadResponse,
  KmsKey,
  ListParams,
  MetricsResponse,
  Namespace,
  NamespaceSecuritySettings,
  NetworkValidationRequest,
  NetworkValidationResult,
  Operation,
  OperationAccepted,
  OperationListParams,
  ProvisioningRequest,
  ProvisioningValidationResult,
  QueryHistoryItem,
  QueryResultPage,
  QueryStatus,
  QuerySubmission,
  RdsConnectionTestRequest,
  RdsConnectionTestResult,
  RdsDatabase,
  RdsIntegration,
  RecoveryPoint,
  RegisterAwsAccountRequest,
  RestorationRequest,
  S3Bucket,
  S3BucketSecurity,
  S3ObjectItem,
  SavedQuery,
  SecretMetadata,
  SecurityGroup,
  SecurityGroupRule,
  Snapshot,
  Subnet,
  UpdateNamespaceRequest,
  UpdateSavedQueryRequest,
  UpdateUsageLimitRequest,
  UpdateWorkgroupRequest,
  UploadCompletion,
  UsageLimit,
  UserPreferences,
  ValidateAccountResult,
  Vpc,
  Workgroup,
  WorkgroupEndpoint,
} from './types';

export class RedshiftConsoleApiClient {
  readonly http: HttpClient;

  constructor(config: HttpClientConfig = {}) {
    this.http = new HttpClient(config);
  }

  setCsrfToken(token?: string): void {
    this.http.setCsrfToken(token);
  }

  readonly auth = {
    getLoginUrl: (returnTo?: string): string =>
      this.http.buildUrl('/auth/login', returnTo ? { returnTo } : undefined),

    callback: (
      params: { code: string; state: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<AuthMeResponse>> =>
      this.http.get<AuthMeResponse>('/auth/callback', {
        ...options,
        query: params,
      }),

    logout: (options?: RequestOptions): Promise<ApiResponse<void>> =>
      this.http.post<void>('/auth/logout', undefined, options),

    me: (options?: RequestOptions): Promise<ApiResponse<AuthMeResponse>> =>
      this.http.get<AuthMeResponse>('/auth/me', options),
  };

  readonly accounts = {
    list: (options?: RequestOptions): Promise<ApiResponse<AwsAccount[]>> =>
      this.http.get<AwsAccount[]>('/accounts', options),

    register: (
      input: RegisterAwsAccountRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<AwsAccount>> =>
      this.http.post<AwsAccount>('/accounts', input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    validate: (
      accountId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<ValidateAccountResult>> =>
      this.http.post<ValidateAccountResult>(
        `/accounts/${encodeURIComponent(accountId)}/validate`,
        undefined,
        options,
      ),

    listRegions: (
      accountId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<AwsRegion[]>> =>
      this.http.get<AwsRegion[]>(
        `/accounts/${encodeURIComponent(accountId)}/regions`,
        options,
      ),
  };

  readonly preferences = {
    get: (options?: RequestOptions): Promise<ApiResponse<UserPreferences>> =>
      this.http.get<UserPreferences>('/preferences', options),

    update: (
      input: Partial<UserPreferences>,
      options?: RequestOptions,
    ): Promise<ApiResponse<UserPreferences>> =>
      this.http.patch<UserPreferences>('/preferences', input, options),
  };

  readonly redshift = {
    getDashboard: (
      scope: AwsScope,
      options?: RequestOptions,
    ): Promise<ApiResponse<DashboardSummary>> =>
      this.http.get<DashboardSummary>(scopePath(scope, '/dashboard'), options),

    listNamespaces: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<Namespace[]>> =>
      this.http.get<Namespace[]>(scopePath(scope, '/namespaces'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createNamespace: (
      scope: AwsScope,
      input: CreateNamespaceRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Namespace | OperationAccepted>> =>
      this.http.post<Namespace | OperationAccepted>(
        scopePath(scope, '/namespaces'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    getNamespace: (
      scope: AwsScope,
      name: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<Namespace>> =>
      this.http.get<Namespace>(
        scopePath(scope, `/namespaces/${encodeURIComponent(name)}`),
        options,
      ),

    updateNamespace: (
      scope: AwsScope,
      name: string,
      input: UpdateNamespaceRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Namespace>> =>
      this.http.patch<Namespace>(
        scopePath(scope, `/namespaces/${encodeURIComponent(name)}`),
        input,
        options,
      ),

    deleteNamespace: (
      scope: AwsScope,
      name: string,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.delete<OperationAccepted>(
        scopePath(scope, `/namespaces/${encodeURIComponent(name)}`),
        undefined,
        withConfirmation(confirmationId, options),
      ),

    updateNamespaceRoles: (
      scope: AwsScope,
      name: string,
      input: { iamRoleArns: string[]; defaultIamRoleArn?: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<Namespace>> =>
      this.http.put<Namespace>(
        scopePath(scope, `/namespaces/${encodeURIComponent(name)}/roles`),
        input,
        options,
      ),

    listWorkgroups: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<Workgroup[]>> =>
      this.http.get<Workgroup[]>(scopePath(scope, '/workgroups'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createWorkgroup: (
      scope: AwsScope,
      input: CreateWorkgroupRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Workgroup | OperationAccepted>> =>
      this.http.post<Workgroup | OperationAccepted>(
        scopePath(scope, '/workgroups'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    getWorkgroup: (
      scope: AwsScope,
      name: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<Workgroup>> =>
      this.http.get<Workgroup>(
        scopePath(scope, `/workgroups/${encodeURIComponent(name)}`),
        options,
      ),

    updateWorkgroup: (
      scope: AwsScope,
      name: string,
      input: UpdateWorkgroupRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Workgroup>> =>
      this.http.patch<Workgroup>(
        scopePath(scope, `/workgroups/${encodeURIComponent(name)}`),
        input,
        options,
      ),

    deleteWorkgroup: (
      scope: AwsScope,
      name: string,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.delete<OperationAccepted>(
        scopePath(scope, `/workgroups/${encodeURIComponent(name)}`),
        undefined,
        withConfirmation(confirmationId, options),
      ),

    getWorkgroupEndpoint: (
      scope: AwsScope,
      name: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<WorkgroupEndpoint>> =>
      this.http.get<WorkgroupEndpoint>(
        scopePath(scope, `/workgroups/${encodeURIComponent(name)}/endpoint`),
        options,
      ),

    listUsageLimits: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<UsageLimit[]>> =>
      this.http.get<UsageLimit[]>(scopePath(scope, '/usage-limits'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createUsageLimit: (
      scope: AwsScope,
      input: CreateUsageLimitRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<UsageLimit>> =>
      this.http.post<UsageLimit>(scopePath(scope, '/usage-limits'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    updateUsageLimit: (
      scope: AwsScope,
      id: string,
      input: UpdateUsageLimitRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<UsageLimit>> =>
      this.http.patch<UsageLimit>(
        scopePath(scope, `/usage-limits/${encodeURIComponent(id)}`),
        input,
        options,
      ),

    deleteUsageLimit: (
      scope: AwsScope,
      id: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<void>> =>
      this.http.delete<void>(
        scopePath(scope, `/usage-limits/${encodeURIComponent(id)}`),
        undefined,
        options,
      ),

    validateProvisioning: (
      scope: AwsScope,
      input: ProvisioningRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<ProvisioningValidationResult>> =>
      this.http.post<ProvisioningValidationResult>(
        scopePath(scope, '/provisioning/validate'),
        input,
        options,
      ),

    startProvisioning: (
      scope: AwsScope,
      input: ProvisioningRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(
        scopePath(scope, '/provisioning'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    listSnapshots: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<Snapshot[]>> =>
      this.http.get<Snapshot[]>(scopePath(scope, '/snapshots'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createSnapshot: (
      scope: AwsScope,
      input: CreateSnapshotRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Snapshot>> =>
      this.http.post<Snapshot>(scopePath(scope, '/snapshots'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    deleteSnapshot: (
      scope: AwsScope,
      id: string,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<void>> =>
      this.http.delete<void>(
        scopePath(scope, `/snapshots/${encodeURIComponent(id)}`),
        undefined,
        withConfirmation(confirmationId, options),
      ),

    listRecoveryPoints: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<RecoveryPoint[]>> =>
      this.http.get<RecoveryPoint[]>(scopePath(scope, '/recovery-points'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    /** Requires a RESTORE_NAMESPACE confirmation for the target namespace. */
    startRestoration: (
      scope: AwsScope,
      input: RestorationRequest,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(
        scopePath(scope, '/restorations'),
        input,
        withConfirmation(confirmationId, { idempotencyKey: createIdempotencyKey(), ...options }),
      ),
  };

  readonly iam = {
    listRoles: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamRole[]>> =>
      this.http.get<IamRole[]>(scopePath(scope, '/iam/roles'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createRole: (
      scope: AwsScope,
      input: CreateIamRoleRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamRole>> =>
      this.http.post<IamRole>(scopePath(scope, '/iam/roles'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    getRole: (
      scope: AwsScope,
      id: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamRole>> =>
      this.http.get<IamRole>(
        scopePath(scope, `/iam/roles/${encodeURIComponent(id)}`),
        options,
      ),

    listPolicies: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamPolicy[]>> =>
      this.http.get<IamPolicy[]>(scopePath(scope, '/iam/policies'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createPolicy: (
      scope: AwsScope,
      input: CreateIamPolicyRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamPolicy>> =>
      this.http.post<IamPolicy>(scopePath(scope, '/iam/policies'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    validateRole: (
      scope: AwsScope,
      input: IamValidationRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<IamValidationResult>> =>
      this.http.post<IamValidationResult>(
        scopePath(scope, '/iam/validate'),
        input,
        options,
      ),
  };

  readonly security = {
    listKmsKeys: (
      scope: AwsScope,
      options?: RequestOptions,
    ): Promise<ApiResponse<KmsKey[]>> =>
      this.http.get<KmsKey[]>(scopePath(scope, '/kms/keys'), options),

    listSecrets: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<SecretMetadata[]>> =>
      this.http.get<SecretMetadata[]>(scopePath(scope, '/secrets'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createSecret: (
      scope: AwsScope,
      input: CreateSecretRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<SecretMetadata>> =>
      this.http.post<SecretMetadata>(scopePath(scope, '/secrets'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    getNamespaceSecurity: (
      scope: AwsScope,
      namespace: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<NamespaceSecuritySettings>> =>
      this.http.get<NamespaceSecuritySettings>(
        scopePath(scope, `/security/${encodeURIComponent(namespace)}`),
        options,
      ),

    updateNamespaceSecurity: (
      scope: AwsScope,
      namespace: string,
      input: Partial<NamespaceSecuritySettings>,
      options?: RequestOptions,
    ): Promise<ApiResponse<NamespaceSecuritySettings>> =>
      this.http.patch<NamespaceSecuritySettings>(
        scopePath(scope, `/security/${encodeURIComponent(namespace)}`),
        input,
        options,
      ),

    listDatabasePrincipals: (
      scope: AwsScope,
      namespaceName: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<DatabasePrincipal[]>> =>
      this.http.get<DatabasePrincipal[]>(
        scopePath(scope, '/database-principals'),
        { ...options, query: { namespaceName } },
      ),

    createDatabasePrincipal: (
      scope: AwsScope,
      input: CreateDatabasePrincipalRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(
        scopePath(scope, '/database-principals'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    applyDatabaseGrants: (
      scope: AwsScope,
      input: DatabaseGrantRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.put<OperationAccepted>(scopePath(scope, '/database-grants'), input, options),
  };

  readonly s3 = {
    listBuckets: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<S3Bucket[]>> =>
      this.http.get<S3Bucket[]>(scopePath(scope, '/s3/buckets'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createBucket: (
      scope: AwsScope,
      input: CreateS3BucketRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<S3Bucket>> =>
      this.http.post<S3Bucket>(scopePath(scope, '/s3/buckets'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    listObjects: (
      scope: AwsScope,
      bucket: string,
      params?: ListParams & { prefix?: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<S3ObjectItem[]>> =>
      this.http.get<S3ObjectItem[]>(
        scopePath(scope, `/s3/buckets/${encodeURIComponent(bucket)}/objects`),
        {
          ...options,
          query: {
            ...listParamsToQuery(params),
            prefix: params?.prefix,
          },
        },
      ),

    initiateUpload: (
      scope: AwsScope,
      input: InitiateUploadRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<InitiateUploadResponse>> =>
      this.http.post<InitiateUploadResponse>(
        scopePath(scope, '/s3/uploads'),
        input,
        options,
      ),

    completeUpload: (
      scope: AwsScope,
      uploadId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<UploadCompletion>> =>
      this.http.post<UploadCompletion>(
        scopePath(scope, `/s3/uploads/${encodeURIComponent(uploadId)}/complete`),
        undefined,
        options,
      ),

    deleteObjects: (
      scope: AwsScope,
      input: { bucket: string; keys: string[]; confirmationId: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<DeleteObjectsResult>> =>
      this.http.delete<DeleteObjectsResult>(
        scopePath(scope, '/s3/objects'),
        input,
        withConfirmation(input.confirmationId, options),
      ),

    getBucketSecurity: (
      scope: AwsScope,
      bucket: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<S3BucketSecurity>> =>
      this.http.get<S3BucketSecurity>(
        scopePath(scope, `/s3/buckets/${encodeURIComponent(bucket)}/security`),
        options,
      ),

    updateBucketSecurity: (
      scope: AwsScope,
      bucket: string,
      input: Partial<S3BucketSecurity>,
      options?: RequestOptions,
    ): Promise<ApiResponse<S3BucketSecurity>> =>
      this.http.patch<S3BucketSecurity>(
        scopePath(scope, `/s3/buckets/${encodeURIComponent(bucket)}/security`),
        input,
        options,
      ),
  };

  readonly dataTransfer = {
    startImport: (
      scope: AwsScope,
      input: ImportRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(scopePath(scope, '/imports'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    startExport: (
      scope: AwsScope,
      input: ExportRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(scopePath(scope, '/exports'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),
  };

  readonly network = {
    listVpcs: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<Vpc[]>> =>
      this.http.get<Vpc[]>(scopePath(scope, '/vpcs'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createVpc: (
      scope: AwsScope,
      input: CreateVpcRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Vpc>> =>
      this.http.post<Vpc>(scopePath(scope, '/vpcs'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    listSubnets: (
      scope: AwsScope,
      params?: ListParams & { vpcId?: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<Subnet[]>> =>
      this.http.get<Subnet[]>(scopePath(scope, '/subnets'), {
        ...options,
        query: { ...listParamsToQuery(params), vpcId: params?.vpcId },
      }),

    createSubnet: (
      scope: AwsScope,
      input: CreateSubnetRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<Subnet>> =>
      this.http.post<Subnet>(scopePath(scope, '/subnets'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    listSecurityGroups: (
      scope: AwsScope,
      params?: ListParams & { vpcId?: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<SecurityGroup[]>> =>
      this.http.get<SecurityGroup[]>(scopePath(scope, '/security-groups'), {
        ...options,
        query: { ...listParamsToQuery(params), vpcId: params?.vpcId },
      }),

    createSecurityGroup: (
      scope: AwsScope,
      input: CreateSecurityGroupRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<SecurityGroup>> =>
      this.http.post<SecurityGroup>(
        scopePath(scope, '/security-groups'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    addSecurityGroupRule: (
      scope: AwsScope,
      groupId: string,
      input: AddSecurityGroupRuleRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<SecurityGroupRule>> =>
      this.http.post<SecurityGroupRule>(
        scopePath(scope, `/security-groups/${encodeURIComponent(groupId)}/rules`),
        input,
        options,
      ),

    removeSecurityGroupRule: (
      scope: AwsScope,
      groupId: string,
      ruleId: string,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<void>> =>
      this.http.delete<void>(
        scopePath(
          scope,
          `/security-groups/${encodeURIComponent(groupId)}/rules/${encodeURIComponent(ruleId)}`,
        ),
        undefined,
        withConfirmation(confirmationId, options),
      ),

    validateNetwork: (
      scope: AwsScope,
      input: NetworkValidationRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<NetworkValidationResult>> =>
      this.http.post<NetworkValidationResult>(
        scopePath(scope, '/network/validate'),
        input,
        options,
      ),
  };

  readonly rds = {
    listDatabases: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<RdsDatabase[]>> =>
      this.http.get<RdsDatabase[]>(scopePath(scope, '/rds/databases'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    testConnection: (
      scope: AwsScope,
      input: RdsConnectionTestRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<RdsConnectionTestResult>> =>
      this.http.post<RdsConnectionTestResult>(
        scopePath(scope, '/rds/connections/test'),
        input,
        options,
      ),

    listIntegrations: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<RdsIntegration[]>> =>
      this.http.get<RdsIntegration[]>(scopePath(scope, '/rds/integrations'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createIntegration: (
      scope: AwsScope,
      input: CreateRdsIntegrationRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(
        scopePath(scope, '/rds/integrations'),
        input,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),

    deleteIntegration: (
      scope: AwsScope,
      id: string,
      confirmationId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.delete<OperationAccepted>(
        scopePath(scope, `/rds/integrations/${encodeURIComponent(id)}`),
        undefined,
        withConfirmation(confirmationId, options),
      ),
  };

  readonly queries = {
    execute: (
      scope: AwsScope,
      input: ExecuteQueryRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<QuerySubmission>> =>
      this.http.post<QuerySubmission>(scopePath(scope, '/queries'), input, options),

    getStatus: (
      scope: AwsScope,
      queryId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<QueryStatus>> =>
      this.http.get<QueryStatus>(
        scopePath(scope, `/queries/${encodeURIComponent(queryId)}`),
        options,
      ),

    cancel: (
      scope: AwsScope,
      queryId: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<QueryStatus>> =>
      this.http.post<QueryStatus>(
        scopePath(scope, `/queries/${encodeURIComponent(queryId)}/cancel`),
        undefined,
        options,
      ),

    getResults: (
      scope: AwsScope,
      queryId: string,
      params?: { cursor?: string },
      options?: RequestOptions,
    ): Promise<ApiResponse<QueryResultPage>> =>
      this.http.get<QueryResultPage>(
        scopePath(scope, `/queries/${encodeURIComponent(queryId)}/results`),
        { ...options, query: params },
      ),

    getCsvDownloadUrl: (scope: AwsScope, queryId: string): string =>
      this.http.buildUrl(
        scopePath(scope, `/queries/${encodeURIComponent(queryId)}/results.csv`),
      ),

    listHistory: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<QueryHistoryItem[]>> =>
      this.http.get<QueryHistoryItem[]>(scopePath(scope, '/query-history'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    listSaved: (
      scope: AwsScope,
      params?: ListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<SavedQuery[]>> =>
      this.http.get<SavedQuery[]>(scopePath(scope, '/saved-queries'), {
        ...options,
        query: listParamsToQuery(params),
      }),

    createSaved: (
      scope: AwsScope,
      input: CreateSavedQueryRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<SavedQuery>> =>
      this.http.post<SavedQuery>(scopePath(scope, '/saved-queries'), input, {
        idempotencyKey: createIdempotencyKey(),
        ...options,
      }),

    updateSaved: (
      scope: AwsScope,
      id: string,
      input: UpdateSavedQueryRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<SavedQuery>> =>
      this.http.patch<SavedQuery>(
        scopePath(scope, `/saved-queries/${encodeURIComponent(id)}`),
        input,
        options,
      ),

    deleteSaved: (
      scope: AwsScope,
      id: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<void>> =>
      this.http.delete<void>(
        scopePath(scope, `/saved-queries/${encodeURIComponent(id)}`),
        undefined,
        options,
      ),

    getCatalog: (
      scope: AwsScope,
      params: {
        workgroupName: string;
        database?: string;
        schema?: string;
        table?: string;
        cursor?: string;
      },
      options?: RequestOptions,
    ): Promise<ApiResponse<CatalogNode[]>> =>
      this.http.get<CatalogNode[]>(scopePath(scope, '/catalog'), {
        ...options,
        query: params,
      }),
  };

  readonly monitoring = {
    getMetrics: (
      scope: AwsScope,
      params?: {
        workgroupName?: string;
        /** Comma-separated metric names, e.g. "ComputeCapacity,QueriesCompleted". */
        metrics?: string;
        periodSeconds?: number;
        startTime?: string;
        endTime?: string;
      },
      options?: RequestOptions,
    ): Promise<ApiResponse<MetricsResponse>> =>
      this.http.get<MetricsResponse>(scopePath(scope, '/metrics'), {
        ...options,
        query: params,
      }),

    getCostEstimates: (
      scope: AwsScope,
      options?: RequestOptions & { workgroupName?: string },
    ): Promise<ApiResponse<CostEstimate>> =>
      this.http.get<CostEstimate>(scopePath(scope, '/cost-estimates'), {
        ...options,
        query: { workgroupName: options?.workgroupName },
      }),
  };

  readonly operations = {
    list: (
      scope: AwsScope,
      params?: OperationListParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<Operation[]>> =>
      this.http.get<Operation[]>(scopePath(scope, '/operations'), {
        ...options,
        query: params
          ? {
              limit: params.limit,
              cursor: params.cursor,
              status: params.status || undefined,
              type: params.type || undefined,
            }
          : undefined,
      }),

    get: (
      scope: AwsScope,
      id: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<Operation>> =>
      this.http.get<Operation>(
        scopePath(scope, `/operations/${encodeURIComponent(id)}`),
        options,
      ),

    retry: (
      scope: AwsScope,
      id: string,
      options?: RequestOptions,
    ): Promise<ApiResponse<OperationAccepted>> =>
      this.http.post<OperationAccepted>(
        scopePath(scope, `/operations/${encodeURIComponent(id)}/retry`),
        undefined,
        { idempotencyKey: createIdempotencyKey(), ...options },
      ),
  };

  readonly audit = {
    listLogs: (
      scope: AwsScope,
      params?: AuditLogQueryParams,
      options?: RequestOptions,
    ): Promise<ApiResponse<AuditLogEntry[]>> =>
      this.http.get<AuditLogEntry[]>(scopePath(scope, '/audit-logs'), {
        ...options,
        query: params
          ? {
              limit: params.limit,
              cursor: params.cursor,
              action: params.action || undefined,
              outcome: params.outcome || undefined,
              resourceRef: params.resourceRef || undefined,
              actorId: params.actorId || undefined,
              from: params.from || undefined,
              to: params.to || undefined,
            }
          : undefined,
      }),
  };

  readonly confirmations = {
    create: (
      scope: AwsScope,
      input: ConfirmationRequest,
      options?: RequestOptions,
    ): Promise<ApiResponse<ConfirmationToken>> =>
      this.http.post<ConfirmationToken>(
        scopePath(scope, '/confirmations'),
        input,
        options,
      ),
  };
}

/** Destructive endpoints read the reviewed confirmation from the X-Confirmation-Id header. */
function withConfirmation(confirmationId: string, options: RequestOptions = {}): RequestOptions {
  return {
    ...options,
    headers: { ...options.headers, 'X-Confirmation-Id': confirmationId },
  };
}

export function createApiClient(config?: HttpClientConfig): RedshiftConsoleApiClient {
  return new RedshiftConsoleApiClient(config);
}

export const apiClient = createApiClient();
