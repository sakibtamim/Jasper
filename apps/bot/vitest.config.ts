import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['src/**/*.test.ts'],
        exclude: ['dist/**', 'node_modules/**', 'data/**'],
        environment: 'node',
        setupFiles: ['./vitest.setup.ts'],
    },
});
