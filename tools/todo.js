/**
 * todo.js
 * -------
 * Persistent task list for CAIRN. Stored at vault/todo.json.
 *
 * Tools exposed:
 * todo_add(task, priority?)     — add a new task, returns its ID
 * todo_list(filter?)            — list tasks: 'all' | 'pending' | 'done'
 * todo_complete(id)             — mark a task as done
 * todo_remove(id)               — permanently delete a task
 */

import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR } from '../config/index.js';

const TODO_PATH = path.join(VAULT_DIR, 'todo.json');

// ── Store Helpers ──────────────────────────────────────────────────────────────

async function loadTodos() {
    try {
        const raw = await fs.readFile(TODO_PATH, 'utf8');
        return JSON.parse(raw);
    } catch {
        return [];
    }
}

async function saveTodos(todos) {
    await fs.mkdir(path.dirname(TODO_PATH), { recursive: true });
    await fs.writeFile(TODO_PATH, JSON.stringify(todos, null, 2), 'utf8');
}

function generateId() {
    return `todo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

const PRIORITY_LABELS = { high: '', medium: '', low: '' };

// ── Tool Implementations ───────────────────────────────────────────────────────

/**
 * Add a new task to the list.
 * @param {string} task - Task description
 * @param {'high'|'medium'|'low'} priority - Task priority (default: 'medium')
 */
export async function todoAdd(task, priority = 'medium') {
    const todos = await loadTodos();
    const validPriority = ['high', 'medium', 'low'].includes(priority) ? priority : 'medium';
    const newTask = {
        id: generateId(),
        task,
        priority: validPriority,
        status: 'pending',
        createdAt: new Date().toISOString(),
        completedAt: null,
    };
    todos.push(newTask);
    await saveTodos(todos);
    return `PASS Task added [${PRIORITY_LABELS[validPriority]} ${validPriority}]: "${task}" (ID: ${newTask.id})`;
}

/**
 * List tasks with optional filtering.
 * @param {'all'|'pending'|'done'} filter
 */
export async function todoList(filter = 'pending') {
    const todos = await loadTodos();
    const valid = ['all', 'pending', 'done'];
    const f = valid.includes(filter) ? filter : 'all';

    const filtered =
        f === 'all' ? todos : todos.filter((t) => t.status === (f === 'done' ? 'done' : 'pending'));

    if (filtered.length === 0) {
        return f === 'pending' ? 'No pending tasks. ' : `No ${f} tasks found.`;
    }

    const lines = filtered.map((t) => {
        const icon = t.status === 'done' ? 'PASS' : '';
        const pri = PRIORITY_LABELS[t.priority] || '';
        const date = t.completedAt
            ? ` [done ${t.completedAt.split('T')[0]}]`
            : ` [added ${t.createdAt.split('T')[0]}]`;
        return `${icon} ${pri} ${t.task}${date}\n ID: ${t.id}`;
    });

    return `Tasks (${f}) — ${filtered.length} item${filtered.length !== 1 ? 's' : ''}:\n\n${lines.join('\n\n')}`;
}

/**
 * Mark a task as done.
 * @param {string} id - Task ID
 */
export async function todoComplete(id) {
    const todos = await loadTodos();
    const task = todos.find((t) => t.id === id || t.id.includes(id));
    if (!task) return `Task not found: ${id}. Use todo_list to see current IDs.`;
    if (task.status === 'done') return `Task "${task.task}" is already marked as done.`;

    task.status = 'done';
    task.completedAt = new Date().toISOString();
    await saveTodos(todos);
    return `PASS Marked as done: "${task.task}"`;
}

/**
 * Permanently remove a task.
 * @param {string} id - Task ID
 */
export async function todoRemove(id) {
    const todos = await loadTodos();
    const idx = todos.findIndex((t) => t.id === id || t.id.includes(id));
    if (idx === -1) return `Task not found: ${id}. Use todo_list to see current IDs.`;

    const [removed] = todos.splice(idx, 1);
    await saveTodos(todos);
    return ` Removed task: "${removed.task}"`;
}
