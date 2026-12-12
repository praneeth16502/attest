import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist-web", emptyOutDir: true },
  // `npm run web` talks to `npm run demo -- --api-only`.
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:3000" } },
});
