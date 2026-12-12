import { defineConfig } from "vite";

// Built files go to ../web, which the Python server serves (so end users never need Node).
export default defineConfig({
  base: "./",
  build: { outDir: "../web", emptyOutDir: true, sourcemap: false },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8765" } },
});
