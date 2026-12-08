import { loadConfig, loadDotEnv } from '../config/config.js';
import { createApp, type App } from '../runtime/app.js';

/** Runs a command against a freshly composed application and always closes it. */
export async function withApp<T>(fn: (app: App) => Promise<T> | T): Promise<T> {
  loadDotEnv();
  const app = createApp(loadConfig());
  try {
    return await fn(app);
  } finally {
    app.close();
  }
}
