import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    server: "src/server.ts",
    "reset-managed-data": "src/maintenance/reset-managed-data.ts"
  },
  format: ["esm"],
  platform: "node",
  target: "node24",
  outDir: "dist",
  clean: true,
  removeNodeProtocol: false,
  noExternal: ["@snowmountain/contracts"]
});
