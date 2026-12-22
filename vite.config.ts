import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // relative asset paths so the production build works under file:// in Electron
  base: "./",
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Test runs (.test-tmp) and the app's own builds (dist-electron, release) lock files the page never
    // imports; watching them crashed the dev server with EBUSY mid-run.
    watch: { ignored: ["**/.test-tmp/**", "**/dist-electron/**", "**/dist-sidecar/**", "**/release/**", "**/src-tauri/**"] },
  },
  build: {
    outDir: "dist",
    target: "es2022",
    chunkSizeWarningLimit: 4000,
  },
});
