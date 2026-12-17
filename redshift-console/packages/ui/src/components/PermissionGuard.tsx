import React from 'react';
import Alert from '@cloudscape-design/components/alert';

export interface PermissionGuardProps {
  requiredPermission: string | string[];
  grantedPermissions: string[];
  requireAll?: boolean;
  mode?: 'hide' | 'explain';
  actionDescription?: string;
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

export function hasRequiredPermission(
  requiredPermission: string | string[],
  grantedPermissions: string[],
  requireAll = false,
): boolean {
  if (grantedPermissions.includes('*')) return true;
  const required = Array.isArray(requiredPermission)
    ? requiredPermission
    : [requiredPermission];
  if (required.length === 0) return true;
  return requireAll
    ? required.every((perm) => grantedPermissions.includes(perm))
    : required.some((perm) => grantedPermissions.includes(perm));
}

export const PermissionGuard: React.FC<PermissionGuardProps> = ({
  requiredPermission,
  grantedPermissions,
  requireAll = false,
  mode = 'explain',
  actionDescription,
  fallback,
  children,
}) => {
  const allowed = hasRequiredPermission(
    requiredPermission,
    grantedPermissions,
    requireAll,
  );

  if (allowed) {
    return <>{children}</>;
  }

  if (fallback !== undefined) {
    return <>{fallback}</>;
  }

  if (mode === 'hide') {
    return null;
  }

  const requiredList = Array.isArray(requiredPermission)
    ? requiredPermission.join(', ')
    : requiredPermission;

  return (
    <Alert type="info" header="Insufficient permissions">
      {actionDescription
        ? `You do not have permission to ${actionDescription}.`
        : 'You do not have permission to perform this action in the selected AWS account.'}{' '}
      Required permission: <code>{requiredList}</code>.
    </Alert>
  );
};
