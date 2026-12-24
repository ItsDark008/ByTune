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
    proxy: {
      "/__bytune_preview": {
        target: `http://127.0.0.1:${process.env.BYTUNE_PREVIEW_PORT || "5174"}`,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/__bytune_preview/, ""),
      },
    },
    // Test runs (.test-tmp) and the app's own builds (dist-electron, release) lock files the page never
    // imports; watching them crashed the dev server with EBUSY mid-run.
    watch: { ignored: ["**/.test-tmp/**", "**/dist-electron/**", "**/dist-sidecar/**", "**/release/**", "**/src-tauri/**"] },
  },
  worker: {
    format: "es",
  },
  define: {
    "process.env.BYTUNE_SUPABASE_URL": JSON.stringify(process.env.BYTUNE_SUPABASE_URL ?? ""),
    "process.env.BYTUNE_SUPABASE_KEY": JSON.stringify(process.env.BYTUNE_SUPABASE_KEY ?? ""),
    "process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID": JSON.stringify(process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID ?? ""),
    "process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID": JSON.stringify(process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID ?? ""),
    __BYTUNE_SUPABASE_URL__: JSON.stringify(process.env.BYTUNE_SUPABASE_URL ?? ""),
    __BYTUNE_SUPABASE_KEY__: JSON.stringify(process.env.BYTUNE_SUPABASE_KEY ?? ""),
    __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify(process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID ?? ""),
    __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify(process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID ?? ""),
  },
  build: {
    outDir: "dist",
    target: "es2022",
    chunkSizeWarningLimit: 4000,
  },
});
