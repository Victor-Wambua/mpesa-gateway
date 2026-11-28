import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        main: './src/index.ts',
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          // Fake values for tests only. Real secrets are set with `wrangler secret put`.
          bindings: {
            TEST_MIGRATIONS: migrations,
            CALLBACK_TOKEN: 'test-callback-token-0123456789abcdef',
            PHONE_HASH_SECRET: 'test-phone-hash-secret',
            GATEWAY_SECRET_KEY: 'sk_test_gateway_secret_key',
            WEBHOOK_SIGNING_SECRET: 'whsec_test_signing_secret',
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
