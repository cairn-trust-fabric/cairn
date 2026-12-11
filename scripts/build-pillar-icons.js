#!/usr/bin/env node
/**
 * scripts/build-pillar-icons.js
 * -----------------------------
 * Generates the complete, production-grade icon suite for all 7 CAIRN Pillars:
 *   1. CAIRN    (Enterprise Trust & Security Gate)
 *   2. PATH     (Workflow Intelligence & Router)
 *   3. BEACON   (Operational Awareness & Live Chat)
 *   4. COMPASS  (Governance Intelligence & Audit Provenance)
 *   5. ATLAS    (Knowledge Infrastructure & RAG Memory)
 *   6. FORGE    (Integration Platform & Autonomous Coder)
 *   7. CRUCIBLE (Isolated Execution & Sandbox Verification Engine)
 *
 * For each pillar, produces:
 *   - [pillar]-icon.svg      (512x512 with brand navy plate)
 *   - [pillar]-mark.svg      (512x512 transparent for dark surfaces)
 *   - [pillar].ico           (multi-size Windows ICO: 16, 24, 32, 48, 64, 128, 256)
 *   - [pillar]-512.png       (512x512 master / website / hero)
 *   - [pillar]-256.png       (256x256 desktop / app store)
 *   - [pillar]-180.png       (180x180 apple touch / web manifest)
 *   - [pillar]-128.png       (128x128 cards & dialogs)
 *   - [pillar]-64.png        (64x64 navigation & settings)
 *   - [pillar]-32.png        (32x32 standard favicon / inline badge)
 *   - [pillar]-16.png        (16x16 micro favicon / system tray)
 *   - [pillar]-mark-256.png  (256x256 transparent mark)
 *   - [pillar]-mark-512.png  (512x512 transparent mark)
 *
 * Run: node scripts/build-pillar-icons.js
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PILLARS_DIR = path.join(ROOT, 'public', 'assets', 'pillars');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIZES = [512, 256, 180, 128, 64, 32, 16];

// Plate definition shared across all pillar icons
const PLATE_DEFS = `
    <linearGradient id="p-plate" x1="0" y1="0" x2="0.6" y2="1">
      <stop offset="0" stop-color="#111a2f"/>
      <stop offset="0.55" stop-color="#0b1222"/>
      <stop offset="1" stop-color="#070c18"/>
    </linearGradient>
    <linearGradient id="p-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.55"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="p-shade" x1="0" y1="0" x2="1" y2="0.2">
      <stop offset="0" stop-color="#04070f" stop-opacity="0.66"/>
      <stop offset="1" stop-color="#04070f" stop-opacity="0.22"/>
    </linearGradient>
`;

/**
 * The 7 Pillar Vector SVGs (Master 512x512 definitions)
 */
const PILLAR_SVGS = {
    cairn: {
        title: 'CAIRN',
        role: 'Enterprise Trust & Security Gate',
        color: '#3F8BF7',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="CAIRN">
  <defs>
    <linearGradient id="c-s1" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#e4ecff"/><stop offset="0.55" stop-color="#a9c8fb"/><stop offset="1" stop-color="#3f8bf7"/>
    </linearGradient>
    <linearGradient id="c-s2" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#bcd7fc"/><stop offset="0.45" stop-color="#5a9af5"/><stop offset="1" stop-color="#1d5fe0"/>
    </linearGradient>
    <linearGradient id="c-s3" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#e8eefc"/><stop offset="0.38" stop-color="#9dbdf8"/><stop offset="1" stop-color="#1b4fd6"/>
    </linearGradient>
    <linearGradient id="c-s4" x1="0.05" y1="0.1" x2="0.95" y2="0.85">
      <stop offset="0" stop-color="#eef2fd"/><stop offset="0.36" stop-color="#c3d4fa"/><stop offset="0.72" stop-color="#3f6ce6"/><stop offset="1" stop-color="#1b3ea8"/>
    </linearGradient>
    <linearGradient id="c-shade" x1="0" y1="0" x2="1" y2="0.2">
      <stop offset="0" stop-color="#0a1226" stop-opacity="0.62"/><stop offset="1" stop-color="#0a1226" stop-opacity="0.20"/>
    </linearGradient>
    <linearGradient id="c-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.55"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="rotate(-3 256 400)">
    <ellipse cx="256" cy="416" rx="186" ry="70" fill="url(#c-shade)"/>
    <ellipse cx="256" cy="404" rx="186" ry="70" fill="url(#c-s4)"/>
    <ellipse cx="188" cy="376" rx="92" ry="26" fill="url(#c-sheen)"/>
  </g>
  <g transform="rotate(-6 248 292)">
    <ellipse cx="248" cy="304" rx="146" ry="58" fill="url(#c-shade)"/>
    <ellipse cx="248" cy="294" rx="146" ry="58" fill="url(#c-s3)"/>
    <ellipse cx="196" cy="272" rx="74" ry="21" fill="url(#c-sheen)"/>
  </g>
  <g transform="rotate(-10 270 200)">
    <ellipse cx="270" cy="211" rx="102" ry="45" fill="url(#c-shade)"/>
    <ellipse cx="270" cy="202" rx="102" ry="45" fill="url(#c-s2)"/>
    <ellipse cx="242" cy="184" rx="60" ry="18" fill="url(#c-sheen)"/>
  </g>
  <g transform="rotate(-17 244 128)">
    <ellipse cx="244" cy="138" rx="78" ry="36" fill="url(#c-shade)"/>
    <ellipse cx="244" cy="130" rx="78" ry="36" fill="url(#c-s1)"/>
    <ellipse cx="224" cy="115" rx="46" ry="15" fill="url(#c-sheen)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="CAIRN">
  <defs>
    ${defs}
    <linearGradient id="c-s1" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#e4ecff"/><stop offset="0.55" stop-color="#a9c8fb"/><stop offset="1" stop-color="#3f8bf7"/>
    </linearGradient>
    <linearGradient id="c-s2" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#bcd7fc"/><stop offset="0.45" stop-color="#5a9af5"/><stop offset="1" stop-color="#1d5fe0"/>
    </linearGradient>
    <linearGradient id="c-s3" x1="0.05" y1="0.1" x2="0.95" y2="0.8">
      <stop offset="0" stop-color="#e8eefc"/><stop offset="0.38" stop-color="#9dbdf8"/><stop offset="1" stop-color="#1b4fd6"/>
    </linearGradient>
    <linearGradient id="c-s4" x1="0.05" y1="0.1" x2="0.95" y2="0.85">
      <stop offset="0" stop-color="#eef2fd"/><stop offset="0.36" stop-color="#c3d4fa"/><stop offset="0.72" stop-color="#3f6ce6"/><stop offset="1" stop-color="#1b3ea8"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 262) scale(0.74) translate(-256 -256)">
    <g transform="rotate(-3 256 400)">
      <ellipse cx="256" cy="416" rx="186" ry="70" fill="url(#p-shade)"/>
      <ellipse cx="256" cy="404" rx="186" ry="70" fill="url(#c-s4)"/>
      <ellipse cx="188" cy="376" rx="92" ry="26" fill="url(#p-sheen)"/>
    </g>
    <g transform="rotate(-6 248 292)">
      <ellipse cx="248" cy="304" rx="146" ry="58" fill="url(#p-shade)"/>
      <ellipse cx="248" cy="294" rx="146" ry="58" fill="url(#c-s3)"/>
      <ellipse cx="196" cy="272" rx="74" ry="21" fill="url(#p-sheen)"/>
    </g>
    <g transform="rotate(-10 270 200)">
      <ellipse cx="270" cy="211" rx="102" ry="45" fill="url(#p-shade)"/>
      <ellipse cx="270" cy="202" rx="102" ry="45" fill="url(#c-s2)"/>
      <ellipse cx="242" cy="184" rx="60" ry="18" fill="url(#p-sheen)"/>
    </g>
    <g transform="rotate(-17 244 128)">
      <ellipse cx="244" cy="138" rx="78" ry="36" fill="url(#p-shade)"/>
      <ellipse cx="244" cy="130" rx="78" ry="36" fill="url(#c-s1)"/>
      <ellipse cx="224" cy="115" rx="46" ry="15" fill="url(#p-sheen)"/>
    </g>
  </g>
</svg>`,
    },

    path: {
        title: 'PATH',
        role: 'Workflow Intelligence & Router',
        color: '#36CFC9',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="PATH">
  <defs>
    <linearGradient id="pt-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6fffb"/><stop offset="0.45" stop-color="#36cfc9"/><stop offset="1" stop-color="#006d75"/>
    </linearGradient>
    <linearGradient id="pt-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="1" stop-color="#13c2c2"/>
    </linearGradient>
    <linearGradient id="pt-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Branching Routes -->
    <path d="M80 150 C 190 150, 180 256, 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M80 256 L 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M80 362 C 190 362, 180 256, 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    
    <path d="M256 256 C 332 256, 322 150, 432 150" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M256 256 C 332 256, 322 362, 432 362" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>

    <!-- Frosted Center Nexus Diamond -->
    <g transform="translate(256 256) rotate(45) translate(-256 -256)">
      <rect x="206" y="206" width="100" height="100" rx="24" fill="#0b1728" stroke="url(#pt-grad)" stroke-width="12"/>
      <rect x="220" y="220" width="72" height="72" rx="16" fill="url(#pt-glow)"/>
      <rect x="224" y="224" width="36" height="36" rx="8" fill="url(#pt-sheen)"/>
    </g>

    <!-- Node Endpoints -->
    <circle cx="80" cy="150" r="18" fill="url(#pt-grad)"/>
    <circle cx="80" cy="256" r="18" fill="url(#pt-grad)"/>
    <circle cx="80" cy="362" r="18" fill="url(#pt-grad)"/>
    <circle cx="432" cy="150" r="18" fill="url(#pt-grad)"/>
    <circle cx="432" cy="362" r="18" fill="url(#pt-grad)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="PATH">
  <defs>
    ${defs}
    <linearGradient id="pt-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6fffb"/><stop offset="0.45" stop-color="#36cfc9"/><stop offset="1" stop-color="#006d75"/>
    </linearGradient>
    <linearGradient id="pt-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="1" stop-color="#13c2c2"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <path d="M80 150 C 190 150, 180 256, 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M80 256 L 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M80 362 C 190 362, 180 256, 256 256" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    
    <path d="M256 256 C 332 256, 322 150, 432 150" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>
    <path d="M256 256 C 332 256, 322 362, 432 362" fill="none" stroke="url(#pt-grad)" stroke-width="18" stroke-linecap="round"/>

    <g transform="translate(256 256) rotate(45) translate(-256 -256)">
      <rect x="206" y="206" width="100" height="100" rx="24" fill="#0b1728" stroke="url(#pt-grad)" stroke-width="12"/>
      <rect x="220" y="220" width="72" height="72" rx="16" fill="url(#pt-glow)"/>
      <rect x="224" y="224" width="36" height="36" rx="8" fill="url(#p-sheen)"/>
    </g>

    <circle cx="80" cy="150" r="18" fill="url(#pt-grad)"/>
    <circle cx="80" cy="256" r="18" fill="url(#pt-grad)"/>
    <circle cx="80" cy="362" r="18" fill="url(#pt-grad)"/>
    <circle cx="432" cy="150" r="18" fill="url(#pt-grad)"/>
    <circle cx="432" cy="362" r="18" fill="url(#pt-grad)"/>
  </g>
</svg>`,
    },

    beacon: {
        title: 'BEACON',
        role: 'Operational Awareness & Live Chat',
        color: '#FFC53D',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="BEACON">
  <defs>
    <linearGradient id="bc-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fffbe6"/><stop offset="0.45" stop-color="#ffc53d"/><stop offset="1" stop-color="#d48806"/>
    </linearGradient>
    <linearGradient id="bc-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffe58f"/><stop offset="1" stop-color="#fa8c16"/>
    </linearGradient>
    <linearGradient id="bc-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Concentric Awareness Radar Waves -->
    <path d="M100 190 A 180 180 0 0 1 412 190" fill="none" stroke="url(#bc-grad)" stroke-width="14" stroke-linecap="round" opacity="0.35"/>
    <path d="M145 215 A 130 130 0 0 1 367 215" fill="none" stroke="url(#bc-grad)" stroke-width="16" stroke-linecap="round" opacity="0.65"/>
    <path d="M190 240 A 80 80 0 0 1 322 240" fill="none" stroke="url(#bc-grad)" stroke-width="18" stroke-linecap="round"/>

    <!-- Transmitter Tower -->
    <polygon points="256,180 300,410 212,410" fill="url(#bc-grad)"/>
    <line x1="222" y1="345" x2="290" y2="345" stroke="#0b1222" stroke-width="10"/>
    <line x1="234" y1="280" x2="278" y2="280" stroke="#0b1222" stroke-width="10"/>

    <!-- Frosted Top Emitter Beacon -->
    <circle cx="256" cy="170" r="38" fill="url(#bc-glow)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="244" cy="158" rx="18" ry="10" fill="url(#bc-sheen)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="BEACON">
  <defs>
    ${defs}
    <linearGradient id="bc-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fffbe6"/><stop offset="0.45" stop-color="#ffc53d"/><stop offset="1" stop-color="#d48806"/>
    </linearGradient>
    <linearGradient id="bc-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffe58f"/><stop offset="1" stop-color="#fa8c16"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <path d="M100 190 A 180 180 0 0 1 412 190" fill="none" stroke="url(#bc-grad)" stroke-width="14" stroke-linecap="round" opacity="0.35"/>
    <path d="M145 215 A 130 130 0 0 1 367 215" fill="none" stroke="url(#bc-grad)" stroke-width="16" stroke-linecap="round" opacity="0.65"/>
    <path d="M190 240 A 80 80 0 0 1 322 240" fill="none" stroke="url(#bc-grad)" stroke-width="18" stroke-linecap="round"/>

    <polygon points="256,180 300,410 212,410" fill="url(#bc-grad)"/>
    <line x1="222" y1="345" x2="290" y2="345" stroke="#0b1222" stroke-width="10"/>
    <line x1="234" y1="280" x2="278" y2="280" stroke="#0b1222" stroke-width="10"/>

    <circle cx="256" cy="170" r="38" fill="url(#bc-glow)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="244" cy="158" rx="18" ry="10" fill="url(#p-sheen)"/>
  </g>
</svg>`,
    },

    compass: {
        title: 'COMPASS',
        role: 'Governance Intelligence & Audit Provenance',
        color: '#B37FEB',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="COMPASS">
  <defs>
    <linearGradient id="cp-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#f9f0ff"/><stop offset="0.45" stop-color="#b37feb"/><stop offset="1" stop-color="#531dab"/>
    </linearGradient>
    <linearGradient id="cp-needle-light" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#d3adf7"/>
    </linearGradient>
    <linearGradient id="cp-needle-dark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#722ed1"/><stop offset="1" stop-color="#391085"/>
    </linearGradient>
    <linearGradient id="cp-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Outer Governance Calibration Ring -->
    <circle cx="256" cy="256" r="165" fill="none" stroke="#1d263b" stroke-width="14"/>
    <circle cx="256" cy="256" r="135" fill="none" stroke="url(#cp-grad)" stroke-width="5" stroke-dasharray="10 14"/>

    <!-- 4 Cardinal Quadrant Markers -->
    <line x1="256" y1="80" x2="256" y2="105" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="256" y1="407" x2="256" y2="432" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="80" y1="256" x2="105" y2="256" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="407" y1="256" x2="432" y2="256" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>

    <!-- Faceted Precision Needle -->
    <g transform="rotate(45 256 256)">
      <!-- North Pointer -->
      <polygon points="256,90 256,256 234,256" fill="url(#cp-needle-light)"/>
      <polygon points="256,90 278,256 256,256" fill="url(#cp-needle-dark)"/>
      <!-- South Pointer -->
      <polygon points="256,422 256,256 234,256" fill="url(#cp-needle-dark)"/>
      <polygon points="256,422 278,256 256,256" fill="url(#cp-needle-light)"/>
      <!-- East / West Pointers -->
      <polygon points="90,256 256,234 256,256" fill="url(#cp-needle-dark)"/>
      <polygon points="90,256 256,278 256,256" fill="url(#cp-needle-light)"/>
      <polygon points="422,256 256,234 256,256" fill="url(#cp-needle-light)"/>
      <polygon points="422,256 256,278 256,256" fill="url(#cp-needle-dark)"/>
    </g>

    <!-- Center Gyro Pivot -->
    <circle cx="256" cy="256" r="24" fill="url(#cp-grad)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="250" cy="248" rx="10" ry="6" fill="url(#cp-sheen)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="COMPASS">
  <defs>
    ${defs}
    <linearGradient id="cp-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#f9f0ff"/><stop offset="0.45" stop-color="#b37feb"/><stop offset="1" stop-color="#531dab"/>
    </linearGradient>
    <linearGradient id="cp-needle-light" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#d3adf7"/>
    </linearGradient>
    <linearGradient id="cp-needle-dark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#722ed1"/><stop offset="1" stop-color="#391085"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <circle cx="256" cy="256" r="165" fill="none" stroke="#1d263b" stroke-width="14"/>
    <circle cx="256" cy="256" r="135" fill="none" stroke="url(#cp-grad)" stroke-width="5" stroke-dasharray="10 14"/>

    <line x1="256" y1="80" x2="256" y2="105" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="256" y1="407" x2="256" y2="432" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="80" y1="256" x2="105" y2="256" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>
    <line x1="407" y1="256" x2="432" y2="256" stroke="url(#cp-grad)" stroke-width="8" stroke-linecap="round"/>

    <g transform="rotate(45 256 256)">
      <polygon points="256,90 256,256 234,256" fill="url(#cp-needle-light)"/>
      <polygon points="256,90 278,256 256,256" fill="url(#cp-needle-dark)"/>
      <polygon points="256,422 256,256 234,256" fill="url(#cp-needle-dark)"/>
      <polygon points="256,422 278,256 256,256" fill="url(#cp-needle-light)"/>
      <polygon points="90,256 256,234 256,256" fill="url(#cp-needle-dark)"/>
      <polygon points="90,256 256,278 256,256" fill="url(#cp-needle-light)"/>
      <polygon points="422,256 256,234 256,256" fill="url(#cp-needle-light)"/>
      <polygon points="422,256 256,278 256,256" fill="url(#cp-needle-dark)"/>
    </g>

    <circle cx="256" cy="256" r="24" fill="url(#cp-grad)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="250" cy="248" rx="10" ry="6" fill="url(#p-sheen)"/>
  </g>
</svg>`,
    },

    atlas: {
        title: 'ATLAS',
        role: 'Knowledge Infrastructure & RAG Memory',
        color: '#40A9FF',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="ATLAS">
  <defs>
    <linearGradient id="at-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="0.45" stop-color="#40a9ff"/><stop offset="1" stop-color="#096dd9"/>
    </linearGradient>
    <linearGradient id="at-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#91d5ff"/><stop offset="1" stop-color="#1890ff"/>
    </linearGradient>
    <linearGradient id="at-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Geodesic Outer Hexagon Frame -->
    <polygon points="256,80 395,160 395,320 256,400 117,320 117,160" fill="none" stroke="url(#at-grad)" stroke-width="12" stroke-linejoin="round"/>
    
    <!-- Internal Knowledge Vectors & Strata Lines -->
    <line x1="256" y1="80" x2="256" y2="400" stroke="url(#at-grad)" stroke-width="8"/>
    <line x1="117" y1="160" x2="395" y2="320" stroke="url(#at-grad)" stroke-width="8"/>
    <line x1="117" y1="320" x2="395" y2="160" stroke="url(#at-grad)" stroke-width="8"/>

    <!-- Secondary Isometric Memory Lattice -->
    <polygon points="256,150 335,195 335,285 256,330 177,285 177,195" fill="#0d1b33" stroke="url(#at-glow)" stroke-width="6"/>

    <!-- Central Knowledge Hub -->
    <circle cx="256" cy="240" r="32" fill="url(#at-glow)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="246" cy="230" rx="14" ry="8" fill="url(#at-sheen)"/>

    <!-- Vertex Memory Nodes -->
    <circle cx="256" cy="80" r="14" fill="url(#at-grad)"/>
    <circle cx="395" cy="160" r="14" fill="url(#at-grad)"/>
    <circle cx="395" cy="320" r="14" fill="url(#at-grad)"/>
    <circle cx="256" cy="400" r="14" fill="url(#at-grad)"/>
    <circle cx="117" cy="320" r="14" fill="url(#at-grad)"/>
    <circle cx="117" cy="160" r="14" fill="url(#at-grad)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="ATLAS">
  <defs>
    ${defs}
    <linearGradient id="at-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="0.45" stop-color="#40a9ff"/><stop offset="1" stop-color="#096dd9"/>
    </linearGradient>
    <linearGradient id="at-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#91d5ff"/><stop offset="1" stop-color="#1890ff"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <polygon points="256,80 395,160 395,320 256,400 117,320 117,160" fill="none" stroke="url(#at-grad)" stroke-width="12" stroke-linejoin="round"/>
    
    <line x1="256" y1="80" x2="256" y2="400" stroke="url(#at-grad)" stroke-width="8"/>
    <line x1="117" y1="160" x2="395" y2="320" stroke="url(#at-grad)" stroke-width="8"/>
    <line x1="117" y1="320" x2="395" y2="160" stroke="url(#at-grad)" stroke-width="8"/>

    <polygon points="256,150 335,195 335,285 256,330 177,285 177,195" fill="#0d1b33" stroke="url(#at-glow)" stroke-width="6"/>

    <circle cx="256" cy="240" r="32" fill="url(#at-glow)" stroke="#0b1222" stroke-width="6"/>
    <ellipse cx="246" cy="230" rx="14" ry="8" fill="url(#p-sheen)"/>

    <circle cx="256" cy="80" r="14" fill="url(#at-grad)"/>
    <circle cx="395" cy="160" r="14" fill="url(#at-grad)"/>
    <circle cx="395" cy="320" r="14" fill="url(#at-grad)"/>
    <circle cx="256" cy="400" r="14" fill="url(#at-grad)"/>
    <circle cx="117" cy="320" r="14" fill="url(#at-grad)"/>
    <circle cx="117" cy="160" r="14" fill="url(#at-grad)"/>
  </g>
</svg>`,
    },

    forge: {
        title: 'FORGE',
        role: 'Integration Platform & Autonomous Coder',
        color: '#FF7A45',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="FORGE">
  <defs>
    <linearGradient id="fg-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fff2e8"/><stop offset="0.45" stop-color="#ff7a45"/><stop offset="1" stop-color="#cf1322"/>
    </linearGradient>
    <linearGradient id="fg-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffbb96"/><stop offset="1" stop-color="#d4380d"/>
    </linearGradient>
    <linearGradient id="fg-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Cyber Anvil Body -->
    <path d="M100 210 L 412 210 Q 375 270 340 290 L 340 340 Q 380 370 395 400 L 117 400 Q 132 370 172 340 L 172 290 Q 115 250 100 210 Z" fill="url(#fg-grad)"/>
    
    <!-- Anvil Sheen Top Plate -->
    <rect x="110" y="215" width="292" height="24" rx="8" fill="url(#fg-sheen)"/>

    <!-- Etched Code Syntax Brackets & Slash -->
    <g stroke="#0b1222" stroke-width="12" stroke-linecap="round" stroke-linejoin="round" fill="none">
      <path d="M225 275 L 200 300 L 225 325"/>
      <path d="M287 275 L 312 300 L 287 325"/>
      <line x1="264" y1="270" x2="248" y2="330"/>
    </g>

    <!-- Radiating Synthesis Sparks -->
    <line x1="256" y1="170" x2="256" y2="110" stroke="#fff2e8" stroke-width="12" stroke-linecap="round"/>
    <line x1="310" y1="180" x2="360" y2="130" stroke="url(#fg-glow)" stroke-width="10" stroke-linecap="round"/>
    <line x1="202" y1="180" x2="152" y2="130" stroke="url(#fg-glow)" stroke-width="10" stroke-linecap="round"/>
    <line x1="350" y1="200" x2="410" y2="175" stroke="url(#fg-glow)" stroke-width="8" stroke-linecap="round"/>
    <line x1="162" y1="200" x2="102" y2="175" stroke="url(#fg-glow)" stroke-width="8" stroke-linecap="round"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="FORGE">
  <defs>
    ${defs}
    <linearGradient id="fg-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fff2e8"/><stop offset="0.45" stop-color="#ff7a45"/><stop offset="1" stop-color="#cf1322"/>
    </linearGradient>
    <linearGradient id="fg-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffbb96"/><stop offset="1" stop-color="#d4380d"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <path d="M100 210 L 412 210 Q 375 270 340 290 L 340 340 Q 380 370 395 400 L 117 400 Q 132 370 172 340 L 172 290 Q 115 250 100 210 Z" fill="url(#fg-grad)"/>
    <rect x="110" y="215" width="292" height="24" rx="8" fill="url(#p-sheen)"/>

    <g stroke="#0b1222" stroke-width="12" stroke-linecap="round" stroke-linejoin="round" fill="none">
      <path d="M225 275 L 200 300 L 225 325"/>
      <path d="M287 275 L 312 300 L 287 325"/>
      <line x1="264" y1="270" x2="248" y2="330"/>
    </g>

    <line x1="256" y1="170" x2="256" y2="110" stroke="#fff2e8" stroke-width="12" stroke-linecap="round"/>
    <line x1="310" y1="180" x2="360" y2="130" stroke="url(#fg-glow)" stroke-width="10" stroke-linecap="round"/>
    <line x1="202" y1="180" x2="152" y2="130" stroke="url(#fg-glow)" stroke-width="10" stroke-linecap="round"/>
    <line x1="350" y1="200" x2="410" y2="175" stroke="url(#fg-glow)" stroke-width="8" stroke-linecap="round"/>
    <line x1="162" y1="200" x2="102" y2="175" stroke="url(#fg-glow)" stroke-width="8" stroke-linecap="round"/>
  </g>
</svg>`,
    },

    crucible: {
        title: 'CRUCIBLE',
        role: 'Isolated Execution & Sandbox Verification Engine',
        color: '#F759AB',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="CRUCIBLE">
  <defs>
    <linearGradient id="cr-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fff0f6"/><stop offset="0.45" stop-color="#f759ab"/><stop offset="1" stop-color="#722ed1"/>
    </linearGradient>
    <linearGradient id="cr-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffadd2"/><stop offset="1" stop-color="#eb2f96"/>
    </linearGradient>
    <linearGradient id="cr-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Outer Containment Vessel (Heavy Alloy Hexagon) -->
    <polygon points="256,70 410,158 410,334 256,422 102,334 102,158" fill="none" stroke="#22314e" stroke-width="18" stroke-linejoin="round"/>
    
    <!-- Inner High-Assurance Sandbox Barrier -->
    <polygon points="256,115 368,180 368,308 256,373 144,308 144,180" fill="#0d1527" stroke="url(#cr-grad)" stroke-width="10" stroke-dasharray="18 10"/>

    <!-- Floating Purified Execution Core -->
    <g transform="translate(256 244) rotate(45) translate(-256 -244)">
      <rect x="216" y="204" width="80" height="80" rx="18" fill="url(#cr-glow)" stroke="#ffffff" stroke-width="6"/>
      <rect x="222" y="210" width="36" height="36" rx="8" fill="url(#cr-sheen)"/>
    </g>

    <!-- Isolation Nodes -->
    <circle cx="256" cy="70" r="14" fill="url(#cr-grad)"/>
    <circle cx="410" cy="158" r="14" fill="url(#cr-grad)"/>
    <circle cx="410" cy="334" r="14" fill="url(#cr-grad)"/>
    <circle cx="256" cy="422" r="14" fill="url(#cr-grad)"/>
    <circle cx="102" cy="334" r="14" fill="url(#cr-grad)"/>
    <circle cx="102" cy="158" r="14" fill="url(#cr-grad)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="CRUCIBLE">
  <defs>
    ${defs}
    <linearGradient id="cr-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#fff0f6"/><stop offset="0.45" stop-color="#f759ab"/><stop offset="1" stop-color="#722ed1"/>
    </linearGradient>
    <linearGradient id="cr-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffadd2"/><stop offset="1" stop-color="#eb2f96"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <polygon points="256,70 410,158 410,334 256,422 102,334 102,158" fill="none" stroke="#22314e" stroke-width="18" stroke-linejoin="round"/>
    <polygon points="256,115 368,180 368,308 256,373 144,308 144,180" fill="#0d1527" stroke="url(#cr-grad)" stroke-width="10" stroke-dasharray="18 10"/>

    <g transform="translate(256 244) rotate(45) translate(-256 -244)">
      <rect x="216" y="204" width="80" height="80" rx="18" fill="url(#cr-glow)" stroke="#ffffff" stroke-width="6"/>
      <rect x="222" y="210" width="36" height="36" rx="8" fill="url(#p-sheen)"/>
    </g>

    <circle cx="256" cy="70" r="14" fill="url(#cr-grad)"/>
    <circle cx="410" cy="158" r="14" fill="url(#cr-grad)"/>
    <circle cx="410" cy="334" r="14" fill="url(#cr-grad)"/>
    <circle cx="256" cy="422" r="14" fill="url(#cr-grad)"/>
    <circle cx="102" cy="334" r="14" fill="url(#cr-grad)"/>
    <circle cx="102" cy="158" r="14" fill="url(#cr-grad)"/>
  </g>
</svg>`,
    },

    accelerator: {
        title: 'ACCELERATOR',
        role: 'Local & LAN Hardware Accelerator',
        color: '#00E599',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="ACCELERATOR">
  <defs>
    <linearGradient id="ac-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6fffb"/><stop offset="0.45" stop-color="#00e599"/><stop offset="1" stop-color="#005b44"/>
    </linearGradient>
    <linearGradient id="ac-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="0.5" stop-color="#52c41a"/><stop offset="1" stop-color="#003eb3"/>
    </linearGradient>
    <linearGradient id="ac-chip" x1="0" y1="0" x2="0.8" y2="1">
      <stop offset="0" stop-color="#14233c"/><stop offset="1" stop-color="#070e1a"/>
    </linearGradient>
    <linearGradient id="ac-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- High-Speed Interconnect Bus Rails -->
    <g stroke="url(#ac-grad)" stroke-width="8" stroke-linecap="round" fill="none" opacity="0.85">
      <path d="M120 120 L 190 190"/>
      <path d="M90 150 L 170 210"/>
      <path d="M150 90 L 210 170"/>
      
      <path d="M392 120 L 322 190"/>
      <path d="M422 150 L 342 210"/>
      <path d="M362 90 L 302 170"/>

      <path d="M120 392 L 190 322"/>
      <path d="M90 362 L 170 302"/>
      <path d="M150 422 L 210 342"/>

      <path d="M392 392 L 322 322"/>
      <path d="M422 362 L 342 302"/>
      <path d="M362 422 L 302 342"/>
    </g>

    <!-- Peripheral Silicon Package Substrate -->
    <rect x="146" y="146" width="220" height="220" rx="36" fill="url(#ac-chip)" stroke="url(#ac-grad)" stroke-width="12"/>
    
    <!-- Microarchitecture Die Grid Lines -->
    <rect x="176" y="176" width="160" height="160" rx="20" fill="#091322" stroke="#1f3456" stroke-width="4"/>
    <line x1="256" y1="180" x2="256" y2="332" stroke="#1f3456" stroke-width="3"/>
    <line x1="180" y1="256" x2="332" y2="256" stroke="#1f3456" stroke-width="3"/>

    <!-- Floating 3D Frosted Neural Accelerator Glass Core -->
    <g transform="translate(256 256) rotate(45) translate(-256 -256)">
      <rect x="216" y="216" width="80" height="80" rx="20" fill="url(#ac-grad)" stroke="#ffffff" stroke-width="6"/>
      <rect x="222" y="222" width="38" height="38" rx="8" fill="url(#ac-sheen)"/>
      <circle cx="256" cy="256" r="14" fill="#ffffff"/>
    </g>

    <!-- Bus Termination Nodes -->
    <circle cx="120" cy="120" r="10" fill="url(#ac-grad)"/>
    <circle cx="392" cy="120" r="10" fill="url(#ac-grad)"/>
    <circle cx="120" cy="392" r="10" fill="url(#ac-grad)"/>
    <circle cx="392" cy="392" r="10" fill="url(#ac-grad)"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="ACCELERATOR">
  <defs>
    ${defs}
    <linearGradient id="ac-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6fffb"/><stop offset="0.45" stop-color="#00e599"/><stop offset="1" stop-color="#005b44"/>
    </linearGradient>
    <linearGradient id="ac-glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="0.5" stop-color="#52c41a"/><stop offset="1" stop-color="#003eb3"/>
    </linearGradient>
    <linearGradient id="ac-chip" x1="0" y1="0" x2="0.8" y2="1">
      <stop offset="0" stop-color="#14233c"/><stop offset="1" stop-color="#070e1a"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <!-- High-Speed Interconnect Bus Rails -->
    <g stroke="url(#ac-grad)" stroke-width="8" stroke-linecap="round" fill="none" opacity="0.85">
      <path d="M120 120 L 190 190"/>
      <path d="M90 150 L 170 210"/>
      <path d="M150 90 L 210 170"/>
      
      <path d="M392 120 L 322 190"/>
      <path d="M422 150 L 342 210"/>
      <path d="M362 90 L 302 170"/>

      <path d="M120 392 L 190 322"/>
      <path d="M90 362 L 170 302"/>
      <path d="M150 422 L 210 342"/>

      <path d="M392 392 L 322 322"/>
      <path d="M422 362 L 342 302"/>
      <path d="M362 422 L 302 342"/>
    </g>

    <!-- Peripheral Silicon Package Substrate -->
    <rect x="146" y="146" width="220" height="220" rx="36" fill="url(#ac-chip)" stroke="url(#ac-grad)" stroke-width="12"/>
    
    <!-- Microarchitecture Die Grid Lines -->
    <rect x="176" y="176" width="160" height="160" rx="20" fill="#091322" stroke="#1f3456" stroke-width="4"/>
    <line x1="256" y1="180" x2="256" y2="332" stroke="#1f3456" stroke-width="3"/>
    <line x1="180" y1="256" x2="332" y2="256" stroke="#1f3456" stroke-width="3"/>

    <!-- Floating 3D Frosted Neural Accelerator Glass Core -->
    <g transform="translate(256 256) rotate(45) translate(-256 -256)">
      <rect x="216" y="216" width="80" height="80" rx="20" fill="url(#ac-grad)" stroke="#ffffff" stroke-width="6"/>
      <rect x="222" y="222" width="38" height="38" rx="8" fill="url(#p-sheen)"/>
      <circle cx="256" cy="256" r="14" fill="#ffffff"/>
    </g>

    <!-- Bus Termination Nodes -->
    <circle cx="120" cy="120" r="10" fill="url(#ac-grad)"/>
    <circle cx="392" cy="120" r="10" fill="url(#ac-grad)"/>
    <circle cx="120" cy="392" r="10" fill="url(#ac-grad)"/>
    <circle cx="392" cy="392" r="10" fill="url(#ac-grad)"/>
  </g>
</svg>`,
    },

    fleet: {
        title: 'MODEL FLEET',
        role: 'Local & Distributed Model Orchestration',
        color: '#13C2C2',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="MODEL FLEET">
  <defs>
    <linearGradient id="fl-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="0.45" stop-color="#13c2c2"/><stop offset="1" stop-color="#722ed1"/>
    </linearGradient>
    <linearGradient id="fl-node-top" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="1" stop-color="#13c2c2"/>
    </linearGradient>
    <linearGradient id="fl-node-left" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="1" stop-color="#006d75"/>
    </linearGradient>
    <linearGradient id="fl-node-right" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d3adf7"/><stop offset="1" stop-color="#531dab"/>
    </linearGradient>
    <linearGradient id="fl-core" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="0.5" stop-color="#69c0ff"/><stop offset="1" stop-color="#2f54eb"/>
    </linearGradient>
    <linearGradient id="fl-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.7"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Interconnecting Synaptic Laser Rails -->
    <polygon points="256,120 376,330 136,330" fill="none" stroke="url(#fl-grad)" stroke-width="12" stroke-linejoin="round"/>
    <line x1="256" y1="120" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>
    <line x1="136" y1="330" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>
    <line x1="376" y1="330" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>

    <!-- Central Coordinator Nexus Core -->
    <circle cx="256" cy="256" r="44" fill="#0d1b33" stroke="url(#fl-grad)" stroke-width="8"/>
    <circle cx="256" cy="256" r="30" fill="url(#fl-core)"/>
    <ellipse cx="248" cy="246" rx="14" ry="8" fill="url(#fl-sheen)"/>

    <!-- Model Fleet Node 1 (Top / Leader Node) -->
    <circle cx="256" cy="120" r="36" fill="url(#fl-node-top)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="256" cy="120" r="16" fill="#ffffff"/>

    <!-- Model Fleet Node 2 (Bottom-Left / Local Worker) -->
    <circle cx="136" cy="330" r="36" fill="url(#fl-node-left)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="136" cy="330" r="16" fill="#ffffff"/>

    <!-- Model Fleet Node 3 (Bottom-Right / Accelerator Node) -->
    <circle cx="376" cy="330" r="36" fill="url(#fl-node-right)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="376" cy="330" r="16" fill="#ffffff"/>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="MODEL FLEET">
  <defs>
    ${defs}
    <linearGradient id="fl-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="0.45" stop-color="#13c2c2"/><stop offset="1" stop-color="#722ed1"/>
    </linearGradient>
    <linearGradient id="fl-node-top" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#e6f7ff"/><stop offset="1" stop-color="#13c2c2"/>
    </linearGradient>
    <linearGradient id="fl-node-left" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#87e8de"/><stop offset="1" stop-color="#006d75"/>
    </linearGradient>
    <linearGradient id="fl-node-right" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d3adf7"/><stop offset="1" stop-color="#531dab"/>
    </linearGradient>
    <linearGradient id="fl-core" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="0.5" stop-color="#69c0ff"/><stop offset="1" stop-color="#2f54eb"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <polygon points="256,120 376,330 136,330" fill="none" stroke="url(#fl-grad)" stroke-width="12" stroke-linejoin="round"/>
    <line x1="256" y1="120" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>
    <line x1="136" y1="330" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>
    <line x1="376" y1="330" x2="256" y2="256" stroke="url(#fl-grad)" stroke-width="8"/>

    <circle cx="256" cy="256" r="44" fill="#0d1b33" stroke="url(#fl-grad)" stroke-width="8"/>
    <circle cx="256" cy="256" r="30" fill="url(#fl-core)"/>
    <ellipse cx="248" cy="246" rx="14" ry="8" fill="url(#p-sheen)"/>

    <circle cx="256" cy="120" r="36" fill="url(#fl-node-top)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="256" cy="120" r="16" fill="#ffffff"/>

    <circle cx="136" cy="330" r="36" fill="url(#fl-node-left)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="136" cy="330" r="16" fill="#ffffff"/>

    <circle cx="376" cy="330" r="36" fill="url(#fl-node-right)" stroke="#0b1222" stroke-width="6"/>
    <circle cx="376" cy="330" r="16" fill="#ffffff"/>
  </g>
</svg>`,
    },

    settings: {
        title: 'SETTINGS',
        role: 'System Configuration & Preferences',
        color: '#597EF7',
        mark: `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="SETTINGS">
  <defs>
    <linearGradient id="st-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#f0f5ff"/><stop offset="0.45" stop-color="#597ef7"/><stop offset="1" stop-color="#1d39c4"/>
    </linearGradient>
    <linearGradient id="st-sat" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d6e4ff"/><stop offset="0.5" stop-color="#85a5ff"/><stop offset="1" stop-color="#2f54eb"/>
    </linearGradient>
    <linearGradient id="st-core" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="0.5" stop-color="#69c0ff"/><stop offset="1" stop-color="#1d39c4"/>
    </linearGradient>
    <linearGradient id="st-sheen" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.7"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <g transform="translate(256 256) scale(0.85) translate(-256 -256)">
    <!-- Outer Calibration Dial Track -->
    <circle cx="236" cy="276" r="160" fill="none" stroke="#1d2a44" stroke-width="12"/>
    <circle cx="236" cy="276" r="140" fill="none" stroke="url(#st-grad)" stroke-width="4" stroke-dasharray="6 10"/>

    <!-- Primary Gear Teeth & Body -->
    <g transform="translate(236 276)">
      <circle cx="0" cy="0" r="100" fill="#0d182b" stroke="url(#st-grad)" stroke-width="14"/>
      <!-- Cog Teeth -->
      <rect x="-14" y="-120" width="28" height="24" rx="6" fill="url(#st-grad)"/>
      <rect x="-14" y="96" width="28" height="24" rx="6" fill="url(#st-grad)"/>
      <rect x="-120" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      <rect x="96" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      <g transform="rotate(45)">
        <rect x="-14" y="-120" width="28" height="24" rx="6" fill="url(#st-grad)"/>
        <rect x="-14" y="96" width="28" height="24" rx="6" fill="url(#st-grad)"/>
        <rect x="-120" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
        <rect x="96" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      </g>
      <!-- Central Frosted Aperture Iris -->
      <circle cx="0" cy="0" r="54" fill="url(#st-core)" stroke="#0b1222" stroke-width="8"/>
      <ellipse cx="-12" cy="-14" rx="20" ry="10" fill="url(#st-sheen)"/>
      <circle cx="0" cy="0" r="16" fill="#0b1222"/>
    </g>

    <!-- Secondary Intermeshed Satellite Gear -->
    <g transform="translate(346 166)">
      <circle cx="0" cy="0" r="52" fill="#0d182b" stroke="url(#st-sat)" stroke-width="10"/>
      <rect x="-8" y="-66" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="-8" y="50" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="-66" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="50" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <g transform="rotate(45)">
        <rect x="-8" y="-66" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="-8" y="50" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="-66" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="50" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      </g>
      <circle cx="0" cy="0" r="22" fill="url(#st-sat)" stroke="#0b1222" stroke-width="4"/>
      <circle cx="0" cy="0" r="8" fill="#ffffff"/>
    </g>
  </g>
</svg>`,
        icon: (defs, plate) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="SETTINGS">
  <defs>
    ${defs}
    <linearGradient id="st-grad" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
      <stop offset="0" stop-color="#f0f5ff"/><stop offset="0.45" stop-color="#597ef7"/><stop offset="1" stop-color="#1d39c4"/>
    </linearGradient>
    <linearGradient id="st-sat" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d6e4ff"/><stop offset="0.5" stop-color="#85a5ff"/><stop offset="1" stop-color="#2f54eb"/>
    </linearGradient>
    <linearGradient id="st-core" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="0.5" stop-color="#69c0ff"/><stop offset="1" stop-color="#1d39c4"/>
    </linearGradient>
  </defs>
  ${plate}
  <g transform="translate(256 256) scale(0.72) translate(-256 -256)">
    <circle cx="236" cy="276" r="160" fill="none" stroke="#1d2a44" stroke-width="12"/>
    <circle cx="236" cy="276" r="140" fill="none" stroke="url(#st-grad)" stroke-width="4" stroke-dasharray="6 10"/>

    <g transform="translate(236 276)">
      <circle cx="0" cy="0" r="100" fill="#0d182b" stroke="url(#st-grad)" stroke-width="14"/>
      <rect x="-14" y="-120" width="28" height="24" rx="6" fill="url(#st-grad)"/>
      <rect x="-14" y="96" width="28" height="24" rx="6" fill="url(#st-grad)"/>
      <rect x="-120" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      <rect x="96" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      <g transform="rotate(45)">
        <rect x="-14" y="-120" width="28" height="24" rx="6" fill="url(#st-grad)"/>
        <rect x="-14" y="96" width="28" height="24" rx="6" fill="url(#st-grad)"/>
        <rect x="-120" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
        <rect x="96" y="-14" width="24" height="28" rx="6" fill="url(#st-grad)"/>
      </g>
      <circle cx="0" cy="0" r="54" fill="url(#st-core)" stroke="#0b1222" stroke-width="8"/>
      <ellipse cx="-12" cy="-14" rx="20" ry="10" fill="url(#p-sheen)"/>
      <circle cx="0" cy="0" r="16" fill="#0b1222"/>
    </g>

    <g transform="translate(346 166)">
      <circle cx="0" cy="0" r="52" fill="#0d182b" stroke="url(#st-sat)" stroke-width="10"/>
      <rect x="-8" y="-66" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="-8" y="50" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="-66" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <rect x="50" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      <g transform="rotate(45)">
        <rect x="-8" y="-66" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="-8" y="50" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="-66" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
        <rect x="50" y="-8" width="16" height="16" rx="4" fill="url(#st-sat)"/>
      </g>
      <circle cx="0" cy="0" r="22" fill="url(#st-sat)" stroke="#0b1222" stroke-width="4"/>
      <circle cx="0" cy="0" r="8" fill="#ffffff"/>
    </g>
  </g>
</svg>`,
    },
};

/** Build a Vista-style ICO whose payloads are PNGs. */
function encodeIco(images) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0); // reserved
    header.writeUInt16LE(1, 2); // 1 = icon
    header.writeUInt16LE(images.length, 4);

    const entries = [];
    let offset = 6 + images.length * 16;
    for (const { size, data } of images) {
        const e = Buffer.alloc(16);
        e.writeUInt8(size >= 256 ? 0 : size, 0);
        e.writeUInt8(size >= 256 ? 0 : size, 1);
        e.writeUInt8(0, 2); // true colour
        e.writeUInt8(0, 3); // reserved
        e.writeUInt16LE(1, 4); // colour planes
        e.writeUInt16LE(32, 6); // bits per pixel
        e.writeUInt32LE(data.length, 8);
        e.writeUInt32LE(offset, 12);
        entries.push(e);
        offset += data.length;
    }

    return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

async function renderSvgToPng(svgString, size) {
    const density = Math.max(72, Math.ceil((size / 512) * 72 * 12));
    return sharp(Buffer.from(svgString), { density })
        .resize(size, size, { fit: 'contain' })
        .png({ compressionLevel: 9 })
        .toBuffer();
}

async function main() {
    console.log('Building complete Pillar Icon Suite for CAIRN (all 7 Pillars)...\n');

    await fs.mkdir(PILLARS_DIR, { recursive: true });

    const plateElement = `<rect x="0" y="0" width="512" height="512" rx="114" ry="114" fill="url(#p-plate)"/>`;
    const manifest = {};

    for (const [pillarId, config] of Object.entries(PILLAR_SVGS)) {
        const pDir = path.join(PILLARS_DIR, pillarId);
        await fs.mkdir(pDir, { recursive: true });

        console.log(`[Pillar: ${config.title}] — ${config.role}`);

        const markSvg = config.mark.trim();
        const iconSvg = config.icon(PLATE_DEFS, plateElement).trim();

        // 1. Write SVGs
        await fs.writeFile(path.join(pDir, `${pillarId}-mark.svg`), markSvg);
        await fs.writeFile(path.join(pDir, `${pillarId}-icon.svg`), iconSvg);

        // 2. Render all PNG sizes for app plate
        for (const size of PNG_SIZES) {
            const pngBuf = await renderSvgToPng(iconSvg, size);
            await fs.writeFile(path.join(pDir, `${pillarId}-${size}.png`), pngBuf);
        }

        // 3. Render transparent mark PNGs (256 and 512)
        const mark256Buf = await renderSvgToPng(markSvg, 256);
        const mark512Buf = await renderSvgToPng(markSvg, 512);
        await fs.writeFile(path.join(pDir, `${pillarId}-mark-256.png`), mark256Buf);
        await fs.writeFile(path.join(pDir, `${pillarId}-mark-512.png`), mark512Buf);

        // 4. Build multi-size Windows ICO
        const icoImages = [];
        for (const size of ICO_SIZES) {
            icoImages.push({ size, data: await renderSvgToPng(iconSvg, size) });
        }
        const icoBuf = encodeIco(icoImages);
        await fs.writeFile(path.join(pDir, `${pillarId}.ico`), icoBuf);

        manifest[pillarId] = {
            name: config.title,
            role: config.role,
            color: config.color,
            assets: {
                iconSvg: `public/assets/pillars/${pillarId}/${pillarId}-icon.svg`,
                markSvg: `public/assets/pillars/${pillarId}/${pillarId}-mark.svg`,
                ico: `public/assets/pillars/${pillarId}/${pillarId}.ico`,
                png512: `public/assets/pillars/${pillarId}/${pillarId}-512.png`,
                png256: `public/assets/pillars/${pillarId}/${pillarId}-256.png`,
                png180: `public/assets/pillars/${pillarId}/${pillarId}-180.png`,
                png128: `public/assets/pillars/${pillarId}/${pillarId}-128.png`,
                png64: `public/assets/pillars/${pillarId}/${pillarId}-64.png`,
                png32: `public/assets/pillars/${pillarId}/${pillarId}-32.png`,
                png16: `public/assets/pillars/${pillarId}/${pillarId}-16.png`,
                mark256: `public/assets/pillars/${pillarId}/${pillarId}-mark-256.png`,
                mark512: `public/assets/pillars/${pillarId}/${pillarId}-mark-512.png`,
            },
        };

        console.log(`  Rendered SVGs, ICO, and PNG sizes (16, 32, 64, 128, 180, 256, 512)\n`);
    }

    // Write manifest JSON for application & website consumption
    await fs.writeFile(path.join(PILLARS_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));

    console.log(`Pillar icon suite built successfully in ${path.relative(ROOT, PILLARS_DIR)}`);
}

main().catch((err) => {
    console.error('Build failed:', err);
    process.exitCode = 1;
});
