import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3000', '/config.js': 'http://localhost:3000' },
  },
  // target: também roda em iPhones com iOS mais antigo (navegador do Gmail/Instagram nesses aparelhos)
  build: { sourcemap: false, chunkSizeWarningLimit: 900, target: ['es2020', 'safari14', 'chrome87', 'firefox78', 'edge88'] },
});
