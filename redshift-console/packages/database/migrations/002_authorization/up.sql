-- 002_authorization: roles, permissions, role and user assignments
CREATE TABLE permissions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL CHECK (code ~ '^[a-z0-9]+(:[a-z0-9]+)+$'),
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT permissions_code_key UNIQUE (code)
);

CREATE TABLE roles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description      text,
  is_system        boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT roles_organization_name_key UNIQUE (organization_id, name),
  CONSTRAINT roles_organization_id_id_key UNIQUE (organization_id, id)
);

CREATE TABLE role_permissions (
  role_id        uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  permission_id  uuid NOT NULL REFERENCES permissions (id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE user_roles (
  organization_id  uuid NOT NULL,
  membership_id    uuid NOT NULL,
  role_id          uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (membership_id, role_id),
  CONSTRAINT user_roles_membership_fkey FOREIGN KEY (organization_id, membership_id)
    REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT user_roles_role_fkey FOREIGN KEY (organization_id, role_id)
    REFERENCES roles (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX user_roles_role_id_idx ON user_roles (role_id);

CREATE TRIGGER permissions_set_updated_at BEFORE UPDATE ON permissions FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER roles_set_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();

-- Permission catalogue. Must match PERMISSIONS in @redshift-console/api-contract (verified by unit test).
INSERT INTO permissions (code, description) VALUES
  ('accounts:read', 'View authorized AWS account connections'),
  ('accounts:manage', 'Register and validate AWS account connections'),
  ('redshift:read', 'View Redshift Serverless namespaces, workgroups and usage limits'),
  ('redshift:write', 'Modify Redshift Serverless namespaces, workgroups and usage limits'),
  ('redshift:provision', 'Start coordinated Redshift provisioning'),
  ('redshift:delete', 'Delete Redshift Serverless resources'),
  ('snapshots:read', 'View snapshots and recovery points'),
  ('snapshots:manage', 'Create and delete snapshots'),
  ('snapshots:restore', 'Restore snapshots and recovery points'),
  ('iam:read', 'Discover IAM roles and policies'),
  ('iam:write', 'Create IAM roles and approved policies, update role associations'),
  ('security:read', 'Inspect encryption, secrets metadata and security settings'),
  ('security:write', 'Modify encryption, managed credentials and security settings'),
  ('database:admin', 'Manage database users, roles and grants'),
  ('s3:read', 'Browse authorized buckets and objects'),
  ('s3:write', 'Create buckets, upload objects and manage bucket security'),
  ('s3:delete', 'Delete S3 objects'),
  ('data:import', 'Run COPY imports'),
  ('data:export', 'Run UNLOAD exports'),
  ('network:read', 'View VPCs, subnets and security groups'),
  ('network:write', 'Create VPCs, subnets, security groups and rules'),
  ('rds:read', 'Discover RDS databases and integrations'),
  ('rds:manage', 'Test connections and manage RDS integrations'),
  ('query:execute', 'Execute SQL through the restricted database identity'),
  ('query:privileged', 'Execute SQL through the management database identity'),
  ('query:history:read', 'View own query history'),
  ('query:history:all', 'View query history metadata of all users'),
  ('monitoring:read', 'View metrics and cost estimates'),
  ('operations:read', 'View background operations'),
  ('operations:retry', 'Retry eligible failed operations'),
  ('audit:read', 'View audit events');
