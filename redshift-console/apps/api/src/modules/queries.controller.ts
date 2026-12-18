import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  catalogQuery,
  createSavedQueryRequest,
  ErrorCodes,
  executeQueryRequest,
  historyQuery,
  listQuery,
  QueryStatusValue,
  resultsQuery,
  updateSavedQueryRequest,
  uuid,
} from '@redshift-console/api-contract';
import { AwsContext, AwsProvider, isNotFound, ResultField, scrub } from '@redshift-console/aws-provider';
import { Prisma, PrismaClient, QueryHistory, SavedQuery } from '@redshift-console/database';
import {
  buildAwsContext,
  decodeKeysetCursor,
  decodeTokenCursor,
  encodeKeysetCursor,
  encodeTokenCursor,
  FieldCipher,
  listInMemory,
  sha256,
} from '@redshift-console/domain';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { CurrentScope, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { ok } from '../common/envelope';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../common/errors';
import { parse } from '../common/http';
import type { RegionScope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { AWS_PROVIDER, CIPHER, PRISMA } from '../core/tokens';

const SCOPE = 'accounts/:accountId/regions/:region';
const TERMINAL = new Set(['FINISHED', 'FAILED', 'ABORTED']);
type IdentityMode = 'IAM_MANAGEMENT' | 'IAM_RESTRICTED' | 'SECRETS_MANAGER';

/** Converts Data API fields to JSON-safe values; large integers become strings (no precision loss). */
export function cellValue(f: ResultField): string | number | boolean | null {
  if (f.isNull) return null;
  if (f.booleanValue !== undefined) return f.booleanValue;
  if (f.longValue !== undefined) {
    if (typeof f.longValue === 'bigint') return Number.isSafeInteger(Number(f.longValue)) ? Number(f.longValue) : f.longValue.toString();
    return Number.isSafeInteger(f.longValue) ? f.longValue : String(f.longValue);
  }
  if (f.doubleValue !== undefined) return Number.isFinite(f.doubleValue) ? f.doubleValue : String(f.doubleValue);
  if (f.stringValue !== undefined) return f.stringValue;
  if (f.blobValue !== undefined) return Buffer.from(f.blobValue).toString('base64');
  return null;
}

/** RFC 4180 CSV escaping with spreadsheet formula-injection neutralization. */
export function csvCell(v: string | number | boolean | null): string {
  if (v === null) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

@Controller(SCOPE)
export class QueriesController {
  constructor(
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(CIPHER) private readonly cipher: FieldCipher,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /**
   * Resolves the database identity. Read-only enforcement relies on database grants of the
   * restricted identity, not on SQL inspection: users without query:privileged always run
   * through the account's restricted query role.
   */
  private identity(req: Request, scope: RegionScope, mode: 'IAM' | 'SECRETS_MANAGER', secretArn?: string): { ctx: AwsContext; identityMode: IdentityMode; secretArn?: string } {
    const privileged = scope.permissions.has('query:privileged');
    const actor = req.principal!.userId.slice(0, 8);
    if (mode !== 'SECRETS_MANAGER' && secretArn !== undefined) {
      // Defence in depth: a secret must never be forwarded for IAM authentication, otherwise the
      // database identity restriction could be bypassed with any secret the assumed role can read.
      throw unprocessable('secretArn is only allowed with SECRETS_MANAGER authentication.', [{ field: 'secretArn', code: 'NOT_ALLOWED', message: 'Remove the secret or select Secrets Manager authentication.' }]);
    }
    if (mode === 'SECRETS_MANAGER') {
      if (!privileged) throw forbidden('Secrets Manager authentication requires the query:privileged permission.');
      const [, , , region, account] = (secretArn ?? '').split(':');
      if (region !== scope.region || account !== scope.account.accountNumber) {
        throw unprocessable('The secret must belong to the selected account and region.', [{ field: 'secretArn', code: 'RESOURCE_OUT_OF_SCOPE', message: 'Select a secret in this account and region.' }]);
      }
      return { ctx: scope.aws, identityMode: 'SECRETS_MANAGER', secretArn };
    }
    if (privileged) return { ctx: scope.aws, identityMode: 'IAM_MANAGEMENT' };
    if (!scope.account.queryRoleArn) {
      throw new AppError(403, ErrorCodes.RESTRICTED_IDENTITY_NOT_CONFIGURED, 'No restricted query identity is configured for this account. Ask an administrator to configure a query role.');
    }
    return { ctx: buildAwsContext(scope.account, scope.region, { requestId: req.requestId, actor, identity: 'query' }), identityMode: 'IAM_RESTRICTED' };
  }

  private ctxFor(req: Request, scope: RegionScope, mode: string): AwsContext {
    if (mode === 'IAM_RESTRICTED') return buildAwsContext(scope.account, scope.region, { requestId: req.requestId, actor: req.principal!.userId.slice(0, 8), identity: 'query' });
    return scope.aws;
  }

  /** Ownership check on every query, result and history request. */
  private async owned(req: Request, scope: RegionScope, id: string): Promise<QueryHistory> {
    if (!uuid.safeParse(id).success) throw notFound();
    const row = await this.prisma.queryHistory.findUnique({ where: { id } });
    if (!row || row.ownerId !== req.principal!.userId || row.accountId !== scope.account.id || row.region !== scope.region) throw notFound();
    return row;
  }

  private async refresh(req: Request, scope: RegionScope, row: QueryHistory): Promise<QueryHistory> {
    if (TERMINAL.has(row.status) || !row.statementId) return row;
    const d = await this.provider.dataApi.describeStatement(this.ctxFor(req, scope, row.identityMode), row.statementId);
    if (d.status === row.status && !TERMINAL.has(d.status)) return row;
    return this.prisma.queryHistory.update({
      where: { id: row.id },
      data: {
        status: d.status === 'ALL' ? row.status : d.status,
        durationMs: d.durationNs !== undefined ? BigInt(Math.round(d.durationNs / 1e6)) : undefined,
        rowCount: d.resultRows !== undefined ? BigInt(d.resultRows) : undefined,
        hasResultSet: d.hasResultSet,
        errorMessage: d.error ? scrub(d.error) : undefined,
        completedAt: TERMINAL.has(d.status) ? new Date() : undefined,
      },
    });
  }

  private statusDto(row: QueryHistory) {
    return {
      queryId: row.id,
      statementId: row.statementId ?? undefined,
      workgroupName: row.workgroupName,
      database: row.databaseName,
      status: row.status as QueryStatusValue,
      identityMode: row.identityMode,
      durationMs: row.durationMs !== null ? Number(row.durationMs) : undefined,
      rowCount: row.rowCount !== null ? Number(row.rowCount) : undefined,
      hasResultSet: row.hasResultSet ?? undefined,
      errorMessage: row.errorMessage ?? undefined,
      submittedAt: row.submittedAt.toISOString(),
      finishedAt: row.completedAt?.toISOString(),
    };
  }

  @Post('queries')
  @RequirePermissions('query:execute')
  @HttpCode(202)
  async execute(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(executeQueryRequest, body);
    const { ctx, identityMode, secretArn: authorizedSecretArn } = this.identity(req, scope, input.authenticationMode, input.secretArn);
    const id = randomUUID();
    const retention = new Date(Date.now() + this.config.QUERY_HISTORY_RETENTION_DAYS * 86400_000);
    const base = {
      id,
      organizationId: req.principal!.organizationId,
      ownerId: req.principal!.userId,
      accountId: scope.account.id,
      region: scope.region,
      workgroupName: input.workgroupName,
      databaseName: input.database,
      identityMode,
      sqlSha256: sha256(input.sql),
      sqlCiphertext: this.config.STORE_QUERY_TEXT ? this.cipher.encrypt(input.sql, id) : null,
      retentionExpiresAt: retention,
    };
    let statementId: string;
    try {
      ({ statementId } = await this.provider.dataApi.executeStatement(ctx, {
        workgroupName: input.workgroupName,
        database: input.database,
        sql: input.sql,
        secretArn: authorizedSecretArn,
        statementName: `rc-query-${id}`,
        clientToken: id,
      }));
    } catch (err) {
      await this.prisma.queryHistory.create({ data: { ...base, status: 'FAILED', errorMessage: (err as Error).message.slice(0, 1000), completedAt: new Date() } });
      await this.audit.record(req, { action: 'QUERY_SUBMITTED', resourceRef: `query:${id}`, outcome: 'FAILURE', details: { workgroupName: input.workgroupName, database: input.database, identityMode } });
      throw err;
    }
    await this.prisma.queryHistory.create({ data: { ...base, statementId, status: 'SUBMITTED' } });
    await this.audit.record(req, { action: 'QUERY_SUBMITTED', resourceRef: `query:${id}`, outcome: 'SUCCESS', details: { workgroupName: input.workgroupName, database: input.database, identityMode, sqlSha256: base.sqlSha256 } });
    return { queryId: id, status: 'SUBMITTED' as const };
  }

  @Get('queries/:id')
  @RequirePermissions('query:execute')
  async status(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string) {
    return this.statusDto(await this.refresh(req, scope, await this.owned(req, scope, id)));
  }

  @Post('queries/:id/cancel')
  @RequirePermissions('query:execute')
  @HttpCode(200)
  async cancel(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string) {
    const row = await this.refresh(req, scope, await this.owned(req, scope, id));
    if (TERMINAL.has(row.status)) throw conflict(`The query already ${row.status === 'FINISHED' ? 'finished' : row.status === 'FAILED' ? 'failed' : 'was cancelled'}.`, ErrorCodes.INVALID_STATE);
    await this.provider.dataApi.cancelStatement(this.ctxFor(req, scope, row.identityMode), row.statementId!);
    const updated = await this.prisma.queryHistory.update({ where: { id: row.id }, data: { status: 'ABORTED', completedAt: new Date() } });
    await this.audit.record(req, { action: 'QUERY_CANCELLED', resourceRef: `query:${row.id}`, outcome: 'SUCCESS' });
    return this.statusDto(updated);
  }

  private async finished(req: Request, scope: RegionScope, id: string): Promise<QueryHistory> {
    const row = await this.refresh(req, scope, await this.owned(req, scope, id));
    if (row.status !== 'FINISHED') throw conflict(`Results are not available: the query status is ${row.status}.`, ErrorCodes.INVALID_STATE);
    return row;
  }

  private async resultPage(req: Request, scope: RegionScope, row: QueryHistory, token?: string) {
    try {
      return await this.provider.dataApi.getStatementResult(this.ctxFor(req, scope, row.identityMode), row.statementId!, token);
    } catch (err) {
      if (isNotFound(err)) throw new AppError(404, ErrorCodes.RESULTS_EXPIRED, 'The query results have expired. Run the query again.');
      throw err;
    }
  }

  @Get('queries/:id/results')
  @RequirePermissions('query:execute')
  async results(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string, @Query() query: unknown) {
    const q = parse(resultsQuery, query);
    const row = await this.finished(req, scope, id);
    const durationMs = row.durationMs !== null ? Number(row.durationMs) : 0;
    if (row.hasResultSet === false) return { columns: [], rows: [], rowCount: Number(row.rowCount ?? 0), durationMs };
    const binding = { queryId: row.id };
    const page = await this.resultPage(req, scope, row, decodeTokenCursor(q.cursor, binding));
    return ok(
      {
        columns: page.columns.map((c) => ({ name: c.name, type: c.typeName.toUpperCase(), nullable: c.nullable })),
        rows: page.records.map((r) => r.map(cellValue)),
        rowCount: page.totalNumRows,
        durationMs,
      },
      { nextCursor: page.nextToken ? encodeTokenCursor(page.nextToken, binding) : undefined },
    );
  }

  @Get('queries/:id/results.csv')
  @RequirePermissions('query:execute')
  async csv(@Req() req: Request, @Res() res: Response, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<void> {
    const row = await this.finished(req, scope, id);
    if (row.hasResultSet === false) throw conflict('The statement did not return a result set.', ErrorCodes.INVALID_STATE);
    let page = await this.resultPage(req, scope, row);
    await this.audit.record(req, { action: 'QUERY_RESULTS_DOWNLOADED', resourceRef: `query:${row.id}`, outcome: 'SUCCESS', details: { totalRows: page.totalNumRows } });
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="query-${row.id}.csv"`);
    res.write(`${page.columns.map((c) => csvCell(c.name)).join(',')}\r\n`);
    let written = 0;
    for (;;) {
      for (const r of page.records) {
        if (written >= this.config.CSV_MAX_ROWS) break;
        res.write(`${r.map((f) => csvCell(cellValue(f))).join(',')}\r\n`);
        written++;
      }
      if (!page.nextToken || written >= this.config.CSV_MAX_ROWS) break;
      page = await this.resultPage(req, scope, row, page.nextToken);
    }
    res.end();
  }

  @Get('query-history')
  @RequirePermissions('query:history:read')
  async history(@Req() req: Request, @CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(historyQuery, query);
    const allUsers = q.allUsers === true;
    if (allUsers && !scope.permissions.has('query:history:all')) throw forbidden('Viewing other users’ query history requires the query:history:all permission.');
    const limit = q.limit ?? 25;
    const binding = { allUsers, status: q.status, limit };
    const after = decodeKeysetCursor(q.cursor, binding);
    const where: Prisma.QueryHistoryWhereInput = {
      accountId: scope.account.id,
      region: scope.region,
      ...(allUsers ? {} : { ownerId: req.principal!.userId }),
      ...(q.status ? { status: q.status } : {}),
      ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}),
    };
    const rows = await this.prisma.queryHistory.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 });
    const pageRows = rows.slice(0, limit);
    const items = pageRows.map((r) => {
      const own = r.ownerId === req.principal!.userId;
      let sqlPreview = '';
      if (own && r.sqlCiphertext) {
        try {
          sqlPreview = this.cipher.decrypt(r.sqlCiphertext, r.id).slice(0, 500);
        } catch {
          sqlPreview = '';
        }
      } else if (!own) sqlPreview = '[restricted]';
      return {
        id: r.id,
        workgroupName: r.workgroupName,
        database: r.databaseName,
        sqlPreview,
        status: r.status as QueryStatusValue,
        durationMs: r.durationMs !== null ? Number(r.durationMs) : undefined,
        rowCount: r.rowCount !== null ? Number(r.rowCount) : undefined,
        ownerId: allUsers ? r.ownerId : undefined,
        createdAt: r.createdAt.toISOString(),
      };
    });
    const last = pageRows[pageRows.length - 1];
    return ok(items, { nextCursor: rows.length > limit && last ? encodeKeysetCursor(last.createdAt, last.id, binding) : undefined });
  }

  // -------------------------------------------------------------------------------------------
  // Saved queries (owner-only; SQL stored encrypted)
  // -------------------------------------------------------------------------------------------
  private savedDto(s: SavedQuery) {
    return {
      id: s.id,
      name: s.name,
      description: s.description ?? undefined,
      workgroupName: s.workgroupName ?? undefined,
      database: s.databaseName ?? undefined,
      sql: this.cipher.decrypt(s.sqlCiphertext, s.id),
      version: s.version,
      updatedAt: s.updatedAt.toISOString(),
      createdAt: s.createdAt.toISOString(),
    };
  }

  private async ownedSaved(req: Request, scope: RegionScope, id: string): Promise<SavedQuery> {
    if (!uuid.safeParse(id).success) throw notFound();
    const s = await this.prisma.savedQuery.findUnique({ where: { id } });
    if (!s || s.ownerId !== req.principal!.userId || s.accountId !== scope.account.id || s.region !== scope.region) throw notFound();
    return s;
  }

  @Get('saved-queries')
  @RequirePermissions('query:execute')
  async listSaved(@Req() req: Request, @CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const rows = await this.prisma.savedQuery.findMany({ where: { ownerId: req.principal!.userId, accountId: scope.account.id, region: scope.region }, take: 1000 });
    const dtos = rows.map((r) => this.savedDto(r));
    const page = listInMemory(dtos, { ...q, searchFields: ['name', 'description'], sortFields: ['name', 'updatedAt', 'createdAt'], defaultSort: 'name' });
    return ok(page.items, { nextCursor: page.nextCursor });
  }

  @Post('saved-queries')
  @RequirePermissions('query:execute')
  @HttpCode(201)
  async createSaved(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createSavedQueryRequest, body);
    const id = randomUUID();
    const existing = await this.prisma.savedQuery.findUnique({ where: { ownerId_accountId_region_name: { ownerId: req.principal!.userId, accountId: scope.account.id, region: scope.region, name: input.name } } });
    if (existing) throw conflict(`A saved query named "${input.name}" already exists.`, ErrorCodes.RESOURCE_EXISTS);
    const row = await this.prisma.savedQuery.create({
      data: {
        id,
        organizationId: req.principal!.organizationId,
        ownerId: req.principal!.userId,
        accountId: scope.account.id,
        region: scope.region,
        name: input.name,
        description: input.description,
        workgroupName: input.workgroupName,
        databaseName: input.database,
        sqlCiphertext: this.cipher.encrypt(input.sql, id),
      },
    });
    return this.savedDto(row);
  }

  @Patch('saved-queries/:id')
  @RequirePermissions('query:execute')
  async updateSaved(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(updateSavedQueryRequest, body);
    const current = await this.ownedSaved(req, scope, id);
    const res = await this.prisma.savedQuery.updateMany({
      where: { id, version: input.version },
      data: {
        name: input.name,
        description: input.description,
        workgroupName: input.workgroupName,
        databaseName: input.database,
        sqlCiphertext: input.sql !== undefined ? this.cipher.encrypt(input.sql, id) : undefined,
        version: { increment: 1 },
      },
    });
    if (res.count !== 1) throw conflict(`The saved query was modified (current version ${current.version}). Reload and retry.`, ErrorCodes.VERSION_CONFLICT);
    return this.savedDto(await this.prisma.savedQuery.findUniqueOrThrow({ where: { id } }));
  }

  @Delete('saved-queries/:id')
  @RequirePermissions('query:execute')
  @HttpCode(204)
  async deleteSaved(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<void> {
    await this.ownedSaved(req, scope, id);
    await this.prisma.savedQuery.delete({ where: { id } });
  }

  // -------------------------------------------------------------------------------------------
  // Catalog (lazy object explorer)
  // -------------------------------------------------------------------------------------------
  @Get('catalog')
  @RequirePermissions('query:execute')
  async catalog(@Req() req: Request, @CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(catalogQuery, query);
    const { ctx } = this.identity(req, scope, 'IAM');
    const binding = { w: q.workgroupName, d: q.database, s: q.schema, t: q.table };
    const nextToken = decodeTokenCursor(q.cursor, binding);
    const { dataApi, redshift } = this.provider;
    const wrap = (items: unknown[], token?: string) => ok(items, { observedAt: new Date().toISOString(), nextCursor: token ? encodeTokenCursor(token, binding) : undefined });
    if (!q.database) {
      const wg = await redshift.getWorkgroup(scope.aws, q.workgroupName);
      const ns = await redshift.getNamespace(scope.aws, wg.namespaceName);
      const page = await dataApi.listDatabases(ctx, { workgroupName: q.workgroupName, database: ns.databaseName, nextToken });
      return wrap(page.items.map((d) => ({ id: `db:${d}`, name: d, type: 'DATABASE', hasChildren: true })), page.nextToken);
    }
    if (!q.schema) {
      const page = await dataApi.listSchemas(ctx, { workgroupName: q.workgroupName, database: q.database, nextToken });
      return wrap(page.items.map((s) => ({ id: `schema:${q.database}.${s}`, name: s, type: 'SCHEMA', parentId: `db:${q.database}`, hasChildren: true })), page.nextToken);
    }
    if (!q.table) {
      const page = await dataApi.listTables(ctx, { workgroupName: q.workgroupName, database: q.database, schema: q.schema, nextToken });
      return wrap(
        page.items.map((t) => ({ id: `table:${q.database}.${t.schema}.${t.name}`, name: t.name, type: /VIEW/i.test(t.type) ? 'VIEW' : 'TABLE', parentId: `schema:${q.database}.${q.schema}`, hasChildren: true })),
        page.nextToken,
      );
    }
    const page = await dataApi.describeTable(ctx, { workgroupName: q.workgroupName, database: q.database, schema: q.schema, table: q.table, nextToken });
    return wrap(
      page.items.map((c) => ({ id: `column:${q.database}.${q.schema}.${q.table}.${c.name}`, name: c.name, type: 'COLUMN', dataType: c.typeName, parentId: `table:${q.database}.${q.schema}.${q.table}`, hasChildren: false })),
      page.nextToken,
    );
  }
}

