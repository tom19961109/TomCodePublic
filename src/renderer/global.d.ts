import type { DesktopApi } from '../desktop/contracts'

declare global { interface Window { tomcode: DesktopApi } }
export {}
