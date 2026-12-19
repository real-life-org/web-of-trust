import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import wasm from 'vite-plugin-wasm'
import topLevelAwait from 'vite-plugin-top-level-await'

export default defineConfig({
  plugins: [react(), tailwindcss(), wasm(), topLevelAwait()],
  base: process.env.VITE_BASE_PATH || '/',
  build: {
    // vite-plugin-top-level-await lowers each chunk to this list (its default ends at safari14); esbuild
    // from 0.28 cannot lower destructuring for safari14 (as apps/demo)
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari15'],
    rollupOptions: {
      external: [],
    },
  },
})
