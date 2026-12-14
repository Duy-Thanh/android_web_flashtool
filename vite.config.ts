import { defineConfig } from "vite";

// Relative base so the build works on GitHub Pages under /<repo>/ and on any static host.
export default defineConfig({
  base: "./",
  build: { target: "es2022" },
});
