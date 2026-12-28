/**
 * tests/console_answers_at_startup.test.js
 * -----------------------------------------
 * In 2.11.1 a console that connected while CAIRN was starting could be shown an
 * approval prompt, and its answer reached nobody: the handler was attached only
 * after the startup model probe. Measured by opening 12 sockets during a start:
 * 0 of 12 answers arrived, and 12 of 12 with the handler attached first.
 */

import fs from 'fs';

const server = fs.readFileSync(new URL('../src/api/server.js', import.meta.url), 'utf8');
const page = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('nothing is awaited between accepting consoles and listening to them', () => {
    const accepting = server.indexOf('const wss = new WebSocketServer(');
    const listening = server.indexOf("wss.on('connection', onConsoleConnection)");
    expect(accepting).toBeGreaterThan(-1);
    expect(listening).toBeGreaterThan(accepting);
    // `await` at the module's top level is what opens the gap. There is none in between.
    expect(server.slice(accepting, listening)).not.toMatch(/\bawait\b/);
    expect(server.match(/wss\.on\('connection'/g)).toHaveLength(1);
});

test('the prompt stays open when the answer cannot be sent', () => {
    const send = page.slice(page.indexOf('function sendApprovalDecision('));
    const check = send.indexOf('readyState !== WebSocket.OPEN');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(send.indexOf(".classList.remove('active')"));
});

test('the record says CAIRN has started before a call can arrive', () => {
    const opened = server.indexOf('openCoverage()');
    expect(opened).toBeGreaterThan(server.indexOf('await ensurePortAvailable(PORT)'));
    expect(opened).toBeLessThan(server.indexOf('app.listen('));
});
