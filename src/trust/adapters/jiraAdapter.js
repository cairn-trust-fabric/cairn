/**
 * src/trust/adapters/jiraAdapter.js
 * ----------------------------------
 * Evidence Adapter for Jira Tickets & Architecture Decisions.
 */

import { createCanonicalEvidence } from '../schemas.js';

export function adaptJiraTicketToEvidence(ticketObj = {}, options = {}) {
    const rawEvidence = {
        id: `ev-jira-${ticketObj.key || Date.now()}`,
        source: 'jira',
        author: ticketObj.assignee || ticketObj.reporter || 'jira-user',
        timestamp: ticketObj.updated || new Date().toISOString(),
        owner: options.owner || ticketObj.project || 'product-team',
        classification: 'INTERNAL',
        confidence: 0.95,
        content: `[Jira Ticket: ${ticketObj.key || 'UNKNOWN'}] ${ticketObj.summary || ''}\nStatus: ${ticketObj.status || 'OPEN'}\nDescription: ${ticketObj.description || ''}`,
        metadata: {
            ticketKey: ticketObj.key,
            issueType: ticketObj.issueType || 'Task',
            status: ticketObj.status,
        },
    };

    return createCanonicalEvidence(rawEvidence).evidence;
}
