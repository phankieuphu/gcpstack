import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from '@redshift-console/api-contract';
import type { Request } from 'express';
import type { Principal, RegionScope, Scope } from '../common/types';

export const PUBLIC_KEY = 'rc:public';
export const PERMISSIONS_KEY = 'rc:permissions';
export const ORG_PERMISSIONS_KEY = 'rc:org-permissions';

/** Route does not require a session. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** All listed permissions are required in the resolved account scope. */
export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);
/** Organization-level permission (not tied to an AWS account). */
export const RequireOrgPermissions = (...permissions: Permission[]) => SetMetadata(ORG_PERMISSIONS_KEY, permissions);

export const CurrentPrincipal = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => ctx.switchToHttp().getRequest<Request>().principal!);
export const CurrentScope = createParamDecorator((_: unknown, ctx: ExecutionContext): RegionScope => ctx.switchToHttp().getRequest<Request>().scope as RegionScope);
export const CurrentAccountScope = createParamDecorator((_: unknown, ctx: ExecutionContext): Scope => ctx.switchToHttp().getRequest<Request>().scope!);
