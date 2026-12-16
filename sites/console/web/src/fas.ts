import { initApp } from '@freeappstore/sdk'

/** The console's one SDK client, shared by the dashboard and the VibeCode builder. */
export const fas = initApp({ appId: 'console' })
