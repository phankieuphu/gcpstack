export const E2E = {
  apiPort: Number(process.env.E2E_API_PORT ?? 3318),
  webPort: Number(process.env.E2E_WEB_PORT ?? 5174),
  database: process.env.E2E_DATABASE ?? 'rc_e2e',
  get webUrl() {
    return `http://localhost:${this.webPort}`;
  },
};
