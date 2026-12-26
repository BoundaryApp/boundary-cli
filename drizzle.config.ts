import { defineConfig } from 'drizzle-kit';
import { resolve } from 'path';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dialect: 'sqlite',
  dbCredentials: {
    url: resolve(__dirname, 'data/boundary.db'),
  },
  verbose: true,
  strict: true,
}); 