import { defineConfig } from "vite";

// Tauri expects a fixed port and leaves stderr visible for its own logs.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1430,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2022",
    minify: "esbuild",
    sourcemap: false,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: {
          markdown: ["marked", "dompurify"],
          highlight: ["highlight.js/lib/core"],
        },
      },
    },
  },
});
