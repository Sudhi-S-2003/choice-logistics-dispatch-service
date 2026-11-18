/** Identity on every log line; the status and health routes never show the version. */
export const SERVICE_METADATA = {
  name: 'logistics-dispatch-service',
  port: 4005,
  version: process.env.APP_VERSION?.trim() || 'dev',
} as const;
