import { createApp } from './app.factory';
import { loadConfig } from './config';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.PORT);
  process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'api.listening', port: config.PORT, awsProvider: config.AWS_PROVIDER_MODE, authMode: config.AUTH_MODE })}\n`);
}

bootstrap().catch((err: Error) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'api.start_failed', error: err.message })}\n`);
  process.exit(1);
});
