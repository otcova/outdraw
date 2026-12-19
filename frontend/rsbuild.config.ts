import { defineConfig } from '@rsbuild/core';

export default defineConfig({
  source: {
    entry: {
      index: './src/main.ts',
    },
    define: {
      __API_URL__: JSON.stringify(process.env.PUBLIC_API_URL || 'http://localhost:8080'),
    },
  },
  output: {
    assetPrefix: './',
  },
  html: {
    template: './index.html',
  },
  server: {
    port: 3000,
  },
});
