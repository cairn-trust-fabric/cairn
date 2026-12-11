/**
 * EventBus (C8 — Proactive Event-Driven Mode)
 * --------------------------------------------
 * An in-process pub/sub event bus that allows daemons and background processes
 * to post events that trigger autonomous agent workflows.
 *
 * Pattern:
 * daemon emits event → EventBus receives → registered handler fires agent workflow
 *
 * Usage:
 * import { eventBus } from './eventBus.js';
 * eventBus.emit('disk_alert', { usage: 94, drive: 'C:' });
 * eventBus.on('disk_alert', async (data) => { ... });
 */

import { EventEmitter } from 'events';

class JarvisEventBus extends EventEmitter {
    constructor() {
        super();
        this.setMaxListeners(50);
        this._handlers = new Map(); // eventName → handler description
    }

    /**
     * Register a named event handler with a description for observability.
     * @param {string} eventName   - Event type (e.g., 'disk_alert', 'memory_low')
     * @param {string} description - Human-readable description of the handler
     * @param {function} handler     - Async handler function receiving event data
     */
    register(eventName, description, handler) {
        this._handlers.set(eventName, { description, registeredAt: new Date().toISOString() });
        this.on(eventName, async (data) => {
            try {
                console.log(`[EVENT BUS] Firing handler for '${eventName}': ${description}`);
                await handler(data);
            } catch (e) {
                console.error(`[EVENT BUS] Handler for '${eventName}' failed:`, e.message);
            }
        });
        console.log(`[EVENT BUS] Registered handler for '${eventName}': ${description}`);
    }

    /** Get all registered event types */
    getRegisteredEvents() {
        return [...this._handlers.entries()].map(([name, meta]) => ({ name, ...meta }));
    }

    /**
     * Post a structured event with metadata.
     * @param {string} eventName - Event type
     * @param {object} data      - Event payload
     */
    post(eventName, data = {}) {
        const event = { ...data, timestamp: new Date().toISOString(), source: 'daemon' };
        console.log(`[EVENT BUS] Event posted: ${eventName}`, event);
        this.emit(eventName, event);
    }
}

// Singleton — one event bus for the whole process
export const eventBus = new JarvisEventBus();

/**
 * Wire up built-in proactive event handlers.
 * Called once at server startup.
 * @param {function} broadcastMsg - WebSocket broadcast fn for UI notifications
 */
export function initEventHandlers(broadcastMsg) {
    // Disk space alert
    eventBus.register('disk_alert', 'Notify user when disk usage is critical', async (data) => {
        const msg = `WARNING Disk Alert: ${data.drive || 'System drive'} is at ${data.usage}% capacity. Consider freeing up space.`;
        if (broadcastMsg) broadcastMsg({ type: 'log', message: `[PROACTIVE] ${msg}` });
    });

    // Memory pressure alert
    eventBus.register('memory_alert', 'Notify user when RAM usage is critical', async (data) => {
        const msg = `WARNING Memory Alert: RAM usage at ${data.usage}%. Some processes may be slowed.`;
        if (broadcastMsg) broadcastMsg({ type: 'log', message: `[PROACTIVE] ${msg}` });
    });

    // Scheduled task completion
    eventBus.register('task_completed', 'Notify user when a scheduled task finishes', async (data) => {
        const msg = `PASS Task complete: ${data.label || 'Scheduled task'} finished${data.output ? ` — ${data.output.slice(0, 200)}` : '.'}`;
        if (broadcastMsg) broadcastMsg({ type: 'notification', message: msg });
    });

    // Daemon error
    eventBus.register('daemon_error', 'Alert when a background daemon crashes', async (data) => {
        const msg = `FAIL Daemon "${data.name}" crashed: ${data.error}`;
        if (broadcastMsg) broadcastMsg({ type: 'log', message: `[PROACTIVE] ${msg}` });
    });

    console.log('[EVENT BUS] Proactive event handlers registered.');
}
