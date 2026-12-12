import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several suites start their own in-memory MongoDB; under parallel load that can exceed the 10 s default.
    hookTimeout: 60_000,
  },
});
