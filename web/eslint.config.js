import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'public/**', 'src/fonts/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['vite.config.js', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.browser,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  // Architectural boundary: shared/ must never import from features/ or app/
  {
    files: ['src/shared/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/features/*', '@/features/**', '@/app/*', '@/app/**'],
              message: 'shared 层禁止反向依赖 features 或 app 层。',
            },
          ],
        },
      ],
    },
  },
  // Architectural boundary: features/ must not import from app/ or another feature
  {
    files: ['src/features/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/app/*', '@/app/**', '@/features/*', '@/features/**'],
              message: 'feature 之间禁止横向依赖，且禁止反向依赖 app 层；模块内请使用相对路径，跨模块共享请下沉到 shared 层。',
            },
          ],
        },
      ],
    },
  },
  // Architectural boundary: app/ must only import feature Public APIs (index.ts)
  {
    files: ['src/app/**/*.{ts,tsx}', 'src/main.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/features/*/*'],
              message: 'app 层只能通过 feature 根入口（@/features/<name>）导入公共 API，禁止穿透内部实现。',
            },
          ],
        },
      ],
    },
  },
);
