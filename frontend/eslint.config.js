import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import { globalIgnores } from 'eslint/config'

export default tseslint.config(
  globalIgnores(['dist', 'node_modules']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.base],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      // TS handles both of these with full type info; base no-undef/no-unused-vars
      // false-positive on JSX globals and type-only usages.
      'no-undef': 'off',
      'no-unused-vars': 'off',
      'no-useless-assignment': 'off',
      'react-hooks/rules-of-hooks': 'error',
    },
  },
)
