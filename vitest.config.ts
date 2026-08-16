import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

/**
 * Type-only @deepseek-ai imports resolve through tsconfig `paths` (each
 * linked package's exports map). Runtime imports (cordis, dsh-session,
 * dsh-llm) resolve the same way through vite-tsconfig-paths, which reads
 * the same `paths` block. The session service face is stubbed inside the
 * specs, so no snapshot package loads at runtime.
 */
export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    include: ['tests/**/*.spec.ts'],
  },
})
