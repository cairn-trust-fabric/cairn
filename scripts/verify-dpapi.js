#!/usr/bin/env node
/**
 * scripts/verify-dpapi.js
 * Confirms whether secrets are protected by Windows DPAPI or the weaker fallback.
 * Windows-only meaningful; safe to run anywhere.
 */
import {
    detectBackend,
    describeProtection,
    getDpapiFailureReason,
    setSecret,
    getSecret,
    deleteSecret,
    resetBackendDetection,
    BACKEND,
} from '../src/security/secretStore.js';

resetBackendDetection();
const backend = await detectBackend();
const info = await describeProtection();

console.log('\n CAIRN secret protection');
console.log('  ' + '-'.repeat(46));
console.log(` Platform   ${process.platform}`);
console.log(` Backend    ${backend}`);
console.log(` Strength   ${info.strength}`);
if (backend !== BACKEND.DPAPI) {
    console.log(` Reason     ${await getDpapiFailureReason()}`);
}

// Round-trip a value that would break naive quoting/encoding.
const probe = `p"a'ss w\`ord\n£¬–${'é'}`;
await setSecret('__CAIRN_DPAPI_SELFTEST', probe);
const back = await getSecret('__CAIRN_DPAPI_SELFTEST');
await deleteSecret('__CAIRN_DPAPI_SELFTEST');

const ok = back === probe;
console.log(`\n Round-trip of a value containing quotes, newline and non-ASCII: ${ok ? 'PASS' : 'FAIL'}`);
if (!ok) console.log(` expected ${JSON.stringify(probe)}\n received ${JSON.stringify(back)}`);

console.log(
    backend === BACKEND.DPAPI
        ? '\n Secrets are bound to this Windows account. A copied vault is undecryptable elsewhere.\n'
        : '\n Secrets are encrypted, but the key sits beside the ciphertext — weaker than DPAPI.\n',
);
process.exit(ok ? 0 : 1);
