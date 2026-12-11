/**
 * IBM Carbon Design System SVG Icon Library Provider for CAIRN Enterprise UI
 * Provides crisp, dark-mode optimized vector SVGs for enterprise AI infrastructure.
 */
(function(window) {
 const SVG_ATTRS = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="currentColor"';

 const ICONS = {
        // AI / Agent / Sidecar Engine
 bot: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2a1 1 0 00-1 1v2.055A10.014 10.014 0 006 15v9a2 2 0 002 2h16a2 2 0 002-2v-9a10.014 10.014 0 00-9-9.945V3a1 1 0 00-1-1zM8 15a8 8 0 0116 0v9H8zm4 3a2 2 0 102 2 2.002 2.002 0 00-2-2zm8 0a2 2 0 102 2 2.002 2.002 0 00-2-2z"/></svg>`,
 chip: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M27 13h-2v-2a2 2 0 00-2-2h-2V7a2 2 0 00-2-2h-2V3h-2v2h-2V3h-2v2H9a2 2 0 00-2 2v2H5a2 2 0 00-2 2v2H1v2h2v2H1v2h2v2a2 2 0 002 2h2v2a2 2 0 002 2h2v2h2v-2h2v2h2v-2h2a2 2 0 002-2v-2h2a2 2 0 002-2v-2h2v-2h-2v-2h2v-2zM9 7h14v14H9V7zm3 3h8v8h-8v-8z"/></svg>`,
        
        // Security / TRUST Gate
 security: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2L4 7v9c0 7.55 5.12 14.62 12 16 6.88-1.38 12-8.45 12-16V7l-12-5zm0 4a4 4 0 014 4v3h1a1 1 0 011 1v7a1 1 0 01-1 1H11a1 1 0 01-1-1v-7a1 1 0 011-1h1v-3a4 4 0 014-4zm0 2a2 2 0 00-2 2v3h4v-3a2 2 0 00-2-2z"/></svg>`,
 shield: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2L4 7v9c0 7.55 5.12 14.62 12 16 6.88-1.38 12-8.45 12-16V7l-12-5zm0 2.18l10 4.16V16c0 6.38-4.24 12.35-10 13.56C10.24 28.35 6 22.38 6 16V8.34l10-4.16z"/></svg>`,

        // Audit / Logs / Compliance
 documentAudit: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M22 2H10a2 2 0 00-2 2v24a2 2 0 002 2h12a2 2 0 002-2V4a2 2 0 00-2-2zm0 26H10V4h12v24zm-8-18h4v2h-4zm0 4h6v2h-6zm0 4h6v2h-6z"/></svg>`,
 catalog: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M4 4h24v4H4zm0 8h24v4H4zm0 8h24v4H4zm0 8h24v4H4z"/></svg>`,

        // Memory / Vector RAG / Layers
 dataRefinery: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2L2 9v14l14 7 14-7V9L16 2zm0 2.39l10 5-10 5-10-5 10-5zM4 11.23l10 5v11.16l-10-5V11.23zm14 16.16V16.23l10-5v11.16l-10 5z"/></svg>`,
 layers: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2L2 9l14 7 14-7-14-7zm0 18L5.5 13.75 2 15.5l14 7 14-7-3.5-1.75L16 20zm0 5l-10.5-5.25L2 21.5l14 7 14-7-3.5-1.75L16 25z"/></svg>`,

        // Settings / Configuration / Tuning
 settings: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M26.29 20.29l-2.43-.81a9.91 9.91 0 00-.76-1.83l1.45-2.12a1 1 0 00-.09-1.29l-2.83-2.83a1 1 0 00-1.29-.09l-2.12 1.45a9.91 9.91 0 00-1.83-.76l-.81-2.43A1 1 0 0014.63 9h-4a1 1 0 00-.96.68l-.81 2.43a9.91 9.91 0 00-1.83.76l-2.12-1.45a1 1 0 00-1.29.09L.79 14.34a1 1 0 00-.09 1.29l1.45 2.12a9.91 9.91 0 00-.76 1.83l-2.43.81A1 1 0 00-1.72 21.35v4a1 1 0 00.68.96l2.43.81c.21.65.47 1.27.76 1.83l-1.45 2.12a1 1 0 00.09 1.29l2.83 2.83a1 1 0 001.29.09l2.12-1.45c.56.29 1.18.55 1.83.76l.81 2.43a1 1 0 00.96.68h4a1 1 0 00.96-.68l.81-2.43c.65-.21 1.27-.47 1.83-.76l2.12 1.45a1 1 0 001.29-.09l2.83-2.83a1 1 0 00.09-1.29l-1.45-2.12c.29-.56.55-1.18.76-1.83l2.43-.81a1 1 0 00.68-.96v-4a1 1 0 00-.68-.96zM16 22a6 6 0 116-6 6.007 6.007 0 01-6 6z"/></svg>`,
 tune: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M14 6h16v2H14zm0 8h16v2H14zm0 8h16v2H14zM2 6h8v2H2zm0 8h8v2H2zm0 8h8v2H2z"/></svg>`,

        // Execution / Flow / Flash
 flash: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M18 2L6 18h7l-3 12 16-18h-8l4-10z"/></svg>`,
 flow: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M8 4a4 4 0 100 8 4 4 0 000-8zm0 6a2 2 0 110-4 2 2 0 010 4zm16 12a4 4 0 100 8 4 4 0 000-8zm0 6a2 2 0 110-4 2 2 0 010 4zm0-24a4 4 0 100 8 4 4 0 000-8zm0 6a2 2 0 110-4 2 2 0 010 4zM10.83 9.41l7.58 7.59 1.42-1.42-7.59-7.58zM19.83 16.41l-7.58 7.59 1.41 1.42 7.59-7.58z"/></svg>`,

        // Discovery / Compass / Search
 search: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M29 27.586l-7.552-7.552a11.018 11.018 0 10-1.414 1.414L27.586 29zM4 13a9 9 0 119 9 9.01 9.01 0 01-9-9z"/></svg>`,
 compass: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2a14 14 0 1014 14A14.016 14.016 0 0016 2zm0 26a12 12 0 1112-12 12.014 12.014 0 01-12 12zm3.17-15.17L11 11l1.83 8.17L21 21z"/></svg>`,

        // Terminal / Code / CLI
 terminal: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M26 4H6a2 2 0 00-2 2v20a2 2 0 002 2h20a2 2 0 002-2V6a2 2 0 00-2-2zm0 22H6V6h20zm-14-6l-1.41-1.41L13.17 16l-2.58-2.59L12 12l4 4zm6 0h6v2h-6z"/></svg>`,
 code: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M11.41 21.59L4.83 15l6.58-6.59L10 7l-8 8 8 8 1.41-1.41zM20.59 10.41L27.17 17l-6.58 6.59L22 25l8-8-8-8-1.41 1.41z"/></svg>`,

        // Status & Approvals
 checkmarkOutline: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2a14 14 0 1014 14A14.014 14.014 0 0016 2zm0 26a12 12 0 1112-12 12.014 12.014 0 01-12 12zm-2.83-8.17l-4.17-4.17 1.41-1.42 2.76 2.76 8.59-8.59 1.41 1.42z"/></svg>`,
 misuseOutline: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2a14 14 0 1014 14A14.014 14.014 0 0016 2zm0 26a12 12 0 1112-12 12.014 12.014 0 01-12 12zm4.59-17.41L16 14.59l-4.59-4.59L10 11.41l4.59 4.59-4.59 4.59 1.41 1.41 4.59-4.59 4.59 4.59 1.41-1.41-4.59-4.59 4.59-4.59z"/></svg>`,
 warning: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M16 2L1 28h30L16 2zm0 6l9.64 16H6.36L16 8zm-1 6h2v6h-2zm0 8h2v2h-2z"/></svg>`,

        // Document / Attachments / Trash
 document: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M22 2H10a2 2 0 00-2 2v24a2 2 0 002 2h12a2 2 0 002-2V4a2 2 0 00-2-2zm0 26H10V4h12v24z"/></svg>`,
 trashCan: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M12 4h8v2h-8zM6 8v2h2v16a2 2 0 002 2h12a2 2 0 002-2V10h2V8H6zm4 18V10h12v16H10z"/></svg>`,
 cloud: `<svg ${SVG_ATTRS} width="20" height="20"><path d="M24 14a8.006 8.006 0 00-7.7-6.006A10.015 10.015 0 007.05 15.05 6.007 6.007 0 008 27h16a6 6 0 000-12zm0 10H8a4 4 0 01-.78-7.92 1 1 0 00.86-.88 8.006 8.006 0 0115.64-1.63 1 1 0 00.9.72A4 4 0 0124 24z"/></svg>`
    };

 window.CarbonIcons = {
 get: function(name, options = {}) {
 const svg = ICONS[name] || ICONS.bot;
 const size = options.size || 18;
 const color = options.color || 'currentColor';
 const className = options.className || '';
 const style = options.style || '';

 return svg
                .replace(/width="[^"]+"/, `width="${size}"`)
                .replace(/height="[^"]+"/, `height="${size}"`)
                .replace('<svg ', `<svg class="${className}" style="fill:${color}; vertical-align: middle; ${style}" `);
        }
    };
})(window);
