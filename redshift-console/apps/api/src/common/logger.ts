import { redact } from '@redshift-console/domain';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Structured JSON logger. Every event passes through the redaction allowlist. */
export class AppLogger {
  constructor(private readonly level: Level | 'silent' = 'info') {}

  private write(level: Level, event: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const line = JSON.stringify({ level, time: new Date().toISOString(), ...redact(event) });
    if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`);
    else process.stdout.write(`${line}\n`);
  }

  debug(event: Record<string, unknown>): void {
    this.write('debug', event);
  }
  info(event: Record<string, unknown>): void {
    this.write('info', event);
  }
  warn(event: Record<string, unknown>): void {
    this.write('warn', event);
  }
  error(event: Record<string, unknown>): void {
    this.write('error', event);
  }
}

export const APP_LOGGER = Symbol('APP_LOGGER');
