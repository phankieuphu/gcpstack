export * from './types';
export * from './errors';
export { MockAwsProvider, MockUploadRejected } from './mock/mock-provider';
export type { MockProviderOptions } from './mock/mock-provider';
export { executeSql, parseCsv } from './mock/sql-engine';
export { RealAwsProvider } from './real/real-provider';
export type { RealProviderOptions, ProviderLogger } from './real/clients';
export { sanitizeSessionName } from './real/clients';

import type { AwsProvider } from './types';
import { MockAwsProvider, MockProviderOptions } from './mock/mock-provider';
import { RealAwsProvider } from './real/real-provider';
import type { RealProviderOptions } from './real/clients';

export interface ProviderFactoryConfig {
  mode: 'real' | 'mock';
  /** Deployment environment. Mock mode is rejected in production. */
  environment: 'development' | 'test' | 'staging' | 'production';
  real?: RealProviderOptions;
  mock?: MockProviderOptions;
}

export function createAwsProvider(config: ProviderFactoryConfig): AwsProvider {
  if (config.mode === 'mock') {
    if (config.environment === 'production') {
      throw new Error('The mock AWS provider cannot be activated in production');
    }
    return new MockAwsProvider(config.mock);
  }
  return new RealAwsProvider(config.real);
}
