import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      crypto: path.join(root, "src/lib/crypto-shim.ts"),
    },
  },
  define: {
    global: "globalThis",
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: [".e2b.app"],
    port: 5174,
    strictPort: false,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.VITE_API_PORT ?? 3001}`,
        changeOrigin: true,
      },
    },
  },
});
