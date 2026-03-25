import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "/player-auto/",
  build: {
    outDir: "../public/player-auto",
    emptyOutDir: true
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "https://localhost:3000", secure: false },
      "/socket.io": { target: "https://localhost:3000", ws: true, secure: false }
    }
  }
});
