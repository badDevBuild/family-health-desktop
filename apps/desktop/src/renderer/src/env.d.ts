import type { HealthDesktopV4Bridge } from '@contracts';
import type { HealthDesktopBridge } from '../../preload/index.js';

declare global {
  interface Window {
    healthDesktop?: HealthDesktopBridge;
    healthDesktopV4?: HealthDesktopV4Bridge;
  }
}

export {};

