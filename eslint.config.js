import js from '@eslint/js'
import { plugin as shadcn } from '@shadcn/lint'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', '.pnp.*', '.yarn']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { shadcn },
    rules: {
      'shadcn/no-arbitrary-values': ['warn', { allow: ['layout'] }],
      'shadcn/no-inline-styles': 'warn',
      'shadcn/no-raw-colors': 'warn',
      'shadcn/no-restyle': ['warn', { allow: ['layout'] }],
      'shadcn/no-unknown-classes': 'warn',
      'shadcn/require-static-classes': 'warn',
    },
  },
  {
    files: ['src/components/ui/**/*.{ts,tsx}'],
    rules: {
      'shadcn/no-arbitrary-values': 'off',
      'shadcn/no-restyle': 'off',
      'shadcn/require-static-classes': 'off',
    },
  },
])
