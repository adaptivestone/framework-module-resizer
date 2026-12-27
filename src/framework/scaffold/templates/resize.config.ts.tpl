// src/config/resize.ts — environment overrides go in resize.<NODE_ENV>.ts.
import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';

export default {
  mediaModelName: 'File', // Change this to your media model's registered name.
  // Serve only rootDir at publicBaseUrl. Never serve a folder above rootDir.
  // An override that moves rootDir must move privateRootDir too.
  storage: {
    driver: 'local',
    rootDir: './var/media',
    privateRootDir: './var/media-private',
    // Set RESIZE_PUBLIC_BASE_URL in every deployed environment.
    publicBaseUrl: process.env['RESIZE_PUBLIC_BASE_URL'] || 'http://localhost:3300/media',
  },
{{queueConfig}}} satisfies FrameworkResizeConfig;
