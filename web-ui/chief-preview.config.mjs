import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";

import webConfig from "./vite.config.ts";

export default { resolve: webConfig.resolve, plugins: [react(), tailwindcss()], publicDir: false };
