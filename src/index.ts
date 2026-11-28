import { createApp } from './app';
import type { Env } from './env';

const { app, scheduled } = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    await scheduled(env, ctx);
  },
} satisfies ExportedHandler<Env>;
