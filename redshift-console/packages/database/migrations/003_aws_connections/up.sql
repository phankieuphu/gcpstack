-- 003_aws_connections: AWS accounts, region allowlist, account-specific access
CREATE TABLE aws_accounts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  account_number         text NOT NULL CHECK (account_number ~ '^[0-9]{12}$'),
  alias                  text CHECK (alias IS NULL OR length(alias) BETWEEN 1 AND 100),
  role_arn               text NOT NULL CHECK (role_arn ~ '^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$' AND length(role_arn) <= 2048),
  query_role_arn         text CHECK (query_role_arn IS NULL OR (query_role_arn ~ '^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$' AND length(query_role_arn) <= 2048)),
  external_id            text CHECK (external_id IS NULL OR length(external_id) BETWEEN 2 AND 1224),
  default_region         text,
  status                 text NOT NULL DEFAULT 'UNVERIFIED' CHECK (status IN ('UNVERIFIED', 'ACTIVE', 'ERROR', 'DISABLED')),
  last_validated_at      timestamptz,
  last_validation_error  text,
  created_by             uuid REFERENCES users (id) ON DELETE RESTRICT,
  version                integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT aws_accounts_organization_account_number_key UNIQUE (organization_id, account_number),
  CONSTRAINT aws_accounts_organization_id_id_key UNIQUE (organization_id, id)
);

CREATE TABLE account_regions (
  account_id  uuid NOT NULL REFERENCES aws_accounts (id) ON DELETE CASCADE,
  region      text NOT NULL CHECK (region ~ '^[a-z]{2}(-gov)?-[a-z]+-[0-9]$'),
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_regions_pkey PRIMARY KEY (account_id, region)
);

CREATE TABLE account_access (
  organization_id  uuid NOT NULL,
  membership_id    uuid NOT NULL,
  account_id       uuid NOT NULL,
  role_id          uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (membership_id, account_id),
  CONSTRAINT account_access_membership_fkey FOREIGN KEY (organization_id, membership_id)
    REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT account_access_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT account_access_role_fkey FOREIGN KEY (organization_id, role_id)
    REFERENCES roles (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX account_access_account_id_idx ON account_access (account_id);

CREATE TRIGGER aws_accounts_set_updated_at BEFORE UPDATE ON aws_accounts FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER account_regions_set_updated_at BEFORE UPDATE ON account_regions FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER account_access_set_updated_at BEFORE UPDATE ON account_access FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
