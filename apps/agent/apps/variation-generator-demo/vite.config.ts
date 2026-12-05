import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/workflows': 'http://localhost:3000',
      '/variations': 'http://localhost:3000',
      '/health': 'http://localhost:3000',
    },
  },
});
