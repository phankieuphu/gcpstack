/**
 * Durable, append-only run inventory. Each resource is recorded as INTENDED before its creation
 * request is sent and OBSERVED once AWS or the API reports it, so an interrupted runner leaves
 * enough evidence for the independent orphan check to finish cleanup. Lines are fsynced; the file
 * is created with owner-only permissions and never contains credentials, SQL or result rows.
 *
 * In CI the directory is a restricted, persistent location outside the ephemeral runner.
 */
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { sanitize } from './client';

export type ResourceKind = 'S3_OBJECT' | 'SNAPSHOT' | 'WORKGROUP' | 'NAMESPACE';
export type ResourceState = 'INTENDED' | 'OBSERVED' | 'CLEANED' | 'CLEANUP_FAILED' | 'ESCALATED';

export interface ResourceRef {
  kind: ResourceKind;
  name: string;
  /** S3 objects only. */
  bucket?: string;
  /** Operation that creates the resource, for in-flight reconciliation. */
  operationId?: string;
}

export type InventoryEvent =
  | { type: 'RUN_STARTED'; runId: string; at: string; revision: string; region: string; account: string; cleanupOwner: string }
  | ({ type: ResourceState; runId: string; at: string; detail?: string } & ResourceRef)
  | { type: 'RUN_FINISHED'; runId: string; at: string; outcome: string };

export interface ResourceRecord extends ResourceRef {
  state: ResourceState;
  detail?: string;
  updatedAt: string;
}

export const resourceKey = (r: Pick<ResourceRef, 'kind' | 'name' | 'bucket'>) => `${r.kind}:${r.bucket ? `${r.bucket}/` : ''}${r.name}`;

/** Removal order: objects first, then snapshots, then the workgroup, then the namespace. */
const KIND_ORDER: Record<ResourceKind, number> = { S3_OBJECT: 0, SNAPSHOT: 1, WORKGROUP: 2, NAMESPACE: 3 };

export class Inventory {
  private constructor(readonly file: string, readonly runId: string, private readonly now: () => Date) {}

  static fileFor(dir: string, runId: string): string {
    if (!/^[a-z0-9]{6,12}$/.test(runId)) throw new Error('invalid run id');
    return path.join(dir, `run-${runId}.jsonl`);
  }

  /** Opens (or creates) the inventory of one run. */
  static open(dir: string, runId: string, now: () => Date = () => new Date()): Inventory {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = Inventory.fileFor(dir, runId);
    if (!existsSync(file)) closeSync(openSync(file, 'a', 0o600));
    return new Inventory(file, runId, now);
  }

  /** Run ids with an inventory file in the directory. */
  static runIds(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((f) => /^run-([a-z0-9]{6,12})\.jsonl$/.exec(f)?.[1])
      .filter((id): id is string => Boolean(id))
      .sort();
  }

  private append(event: InventoryEvent): void {
    let line = JSON.stringify(sanitize(event)) + '\n';
    // Terminate a torn line left by an interrupted writer so this event stays parseable.
    const size = statSync(this.file).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      const rfd = openSync(this.file, 'r');
      try {
        readSync(rfd, last, 0, 1, size - 1);
      } finally {
        closeSync(rfd);
      }
      if (last.toString() !== '\n') line = `\n${line}`;
    }
    const fd = openSync(this.file, 'a', 0o600);
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  started(meta: { revision: string; region: string; account: string; cleanupOwner: string }): void {
    this.append({ type: 'RUN_STARTED', runId: this.runId, at: this.now().toISOString(), ...meta });
  }

  finished(outcome: string): void {
    this.append({ type: 'RUN_FINISHED', runId: this.runId, at: this.now().toISOString(), outcome });
  }

  mark(state: ResourceState, ref: ResourceRef, detail?: string): void {
    this.append({ type: state, runId: this.runId, at: this.now().toISOString(), ...ref, ...(detail ? { detail } : {}) });
  }

  events(): InventoryEvent[] {
    if (!existsSync(this.file)) return [];
    const out: InventoryEvent[] = [];
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as InventoryEvent);
      } catch {
        // A torn final line from an interrupted write is ignored; earlier lines were fsynced.
      }
    }
    return out;
  }

  /** Latest state per resource; later events override earlier ones, operation ids are kept. */
  resources(): ResourceRecord[] {
    const map = new Map<string, ResourceRecord>();
    for (const e of this.events()) {
      if (e.type === 'RUN_STARTED' || e.type === 'RUN_FINISHED') continue;
      const key = resourceKey(e);
      const prev = map.get(key);
      map.set(key, { kind: e.kind, name: e.name, bucket: e.bucket, operationId: e.operationId ?? prev?.operationId, state: e.type, detail: e.detail, updatedAt: e.at });
    }
    return [...map.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));
  }

  /** Resources that may still exist in AWS. */
  outstanding(): ResourceRecord[] {
    return this.resources().filter((r) => r.state !== 'CLEANED');
  }

  isFinished(): boolean {
    return this.events().some((e) => e.type === 'RUN_FINISHED');
  }
}

/** Test helper: simulates a torn write left by a killed runner. */
export function appendTornLine(file: string): void {
  appendFileSync(file, '{"type":"OBSERVED","runId":');
}
