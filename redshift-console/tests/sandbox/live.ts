/** Wiring for the live suites: clients, gate, request log and the independent AWS inspector. */
import { MutationGate, RequestLogEntry, SandboxClient } from './client';
import { loadSandboxConfig, SandboxConfig } from './configuration';
import { RealAwsInspector } from './inspector';

export const configResult = loadSandboxConfig();

export function liveEnv(config: SandboxConfig) {
  const gate = new MutationGate();
  const log: RequestLogEntry[] = [];
  const client = (name: keyof SandboxConfig['sessions']) => new SandboxClient({ name, baseUrl: config.apiBaseUrl, sessionCookie: config.sessions[name], runId: config.runId, gate, log });
  return { gate, log, admin: client('admin'), engineer: client('engineer'), restricted: client('restricted'), inspector: new RealAwsInspector(config.region) };
}

/** Values that must never appear in evidence or logs. */
export const sentinels = (config: SandboxConfig) => Object.values(config.sessions);

/** Explains a non-ready configuration; BLOCKED must fail the job, SKIPPED must never count as passed. */
export function notReadyMessage(): string {
  return configResult.status === 'READY' ? '' : `${configResult.status}: ${configResult.reasons.join('; ')}`;
}
