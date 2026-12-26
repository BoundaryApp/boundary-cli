import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/**', 'node_modules/**', '**/__tests__/**', 'scripts/**'],
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      // Keep CI green for an existing codebase; tighten gradually.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      'no-console': 'off',
      'no-empty': 'warn',
      'no-case-declarations': 'off',
      'no-useless-escape': 'warn',
    },
  }
);
