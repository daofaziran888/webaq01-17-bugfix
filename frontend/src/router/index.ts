import { createRouter, createWebHistory } from 'vue-router'

import Overview from '@/views/Overview.vue'
import WorkbenchView from '@/views/WorkbenchView.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'overview', component: Overview },
    // 异常恢复中心是独立的懒加载页面：完整台账正常打开时不会请求其页面资源。
    {
      path: '/recovery',
      name: 'recovery',
      component: () => import('@/views/RecoveryView.vue'),
    },
    { path: '/:moduleKey', name: 'module', component: WorkbenchView, props: true },
  ],
})

export default router
