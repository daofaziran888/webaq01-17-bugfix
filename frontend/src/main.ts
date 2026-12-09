import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import { installRecoveryDebugApi } from '@/recovery/recovery-service'
import './styles/global.css'

// 异常恢复的只读验收挂钩（纯逻辑，不加载恢复页面资源）。
installRecoveryDebugApi()

const app = createApp(App)
app.use(router)
app.mount('#app')
