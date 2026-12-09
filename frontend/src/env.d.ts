/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string
  readonly VITE_APP_NAME?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

import type { RecoveryDebugApi } from '@/recovery/recovery-service'

declare global {
  interface Window {
    __ENVIRO_RECOVERY__?: RecoveryDebugApi
  }
}

export {}
