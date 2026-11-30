import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // quicksearch-e2e 是显式开关的真机跨仓用例（import ../dsh-union-search/lib），CI 门禁无兄弟仓产物，
    // 收集阶段就会 ERR_MODULE_NOT_FOUND 崩掉整个 suite —— 默认排除，真机用 RUN_QUICK_E2E=1 单独跑。
    exclude: process.env.RUN_QUICK_E2E === '1' ? ['**/node_modules/**'] : ['tests/quicksearch-e2e.test.ts', '**/node_modules/**'],
    // react 是宿主提供的外部 peer，仓内不安装；测试拉入 client 模块时用桩顶替模块加载。
    alias: { react: fileURLToPath(new URL('./tests/stubs/react.mjs', import.meta.url)) },
  },
})
