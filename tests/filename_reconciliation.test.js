/**
 * tests/filename_reconciliation.test.js
 * --------------------------------------
 * The answer and the vault must agree on which file the answer is about.
 *
 * OBSERVED, 2026-08-13. One reply contained both of these sentences:
 *
 *   "The script to monitor the Downloads folder has been synthesized and saved
 *    as monitor_downloads.ps1."
 *   "The script file does not appear in the vault as checked by the command:
 *    Get-ChildItem -Path vault | Where-Object { $_.Name -eq 'monitor_downloads.ps1' }"
 *
 * The file written that turn was `will_monitor_download_folder.ps1`, named by
 * #ensureRequestedArtifact from the operator's own words. So the model invented a
 * filename, reported the save under it, ran a genuinely correct check against the
 * invented name, and reported the absence — and the operator read the whole thing
 * as CAIRN having failed to save their script.
 *
 * The handover had already recorded "the agent's prose still misnames files
 * occasionally" as known-imperfect, with the verification block's `- Script:`
 * line as the mitigation. That makes the right answer available beside the wrong
 * one. It does not reconcile them, and a reader has no reason to prefer it.
 */

import {
    reconcileFilenames,
    extractMentionedScriptNames,
} from '../src/orchestrator/filenameReconciliation.js';

const THE_ANSWER =
    'The script to monitor the Downloads folder has been synthesized and saved as ' +
    '"monitor_downloads.ps1". The script checks for new files based on their creation time. ' +
    'The script file does not appear in the vault as checked by the command:\n\n' +
    "```powershell\nGet-ChildItem -Path vault | Where-Object { $_.Name -eq 'monitor_downloads.ps1' }\n```\n\n" +
    'This indicates that the script file is not present in the specified location.';

describe('a name the vault has never held is reconciled against the one it has', () => {
    test("the operator's turn: the invented name is named, and so is the real one", () => {
        const { note, invented, authoritative } = reconcileFilenames({
            text: THE_ANSWER,
            writtenThisTurn: ['will_monitor_download_folder.ps1'],
            vaultContents: ['will_monitor_download_folder.ps1', 'fs_monitor.ps1'],
        });

        expect(invented).toEqual(['monitor_downloads.ps1']);
        expect(authoritative).toEqual(['will_monitor_download_folder.ps1']);
        expect(note).toMatch(/monitor_downloads\.ps1/);
        expect(note).toMatch(/will_monitor_download_folder\.ps1/);
        // The load-bearing sentence: the reader is told which of the two
        // statements above to act on, and that the other is about nothing.
        expect(note).toMatch(/never a file/i);
        expect(note).toMatch(/is the file to go by/i);
    });

    test('a name that really is in the vault is not a discrepancy', () => {
        // Mentioning an existing script while saving a different one is ordinary
        // and correct. A checker that fired here would be crying wolf, which this
        // codebase has already paid for once in the outcome assertion.
        const { note } = reconcileFilenames({
            text: 'Saved sandbox_probe.ps1. This complements your existing fs_monitor.ps1.',
            writtenThisTurn: ['sandbox_probe.ps1'],
            vaultContents: ['sandbox_probe.ps1', 'fs_monitor.ps1'],
        });
        expect(note).toBe('');
    });

    test('nothing is said when the turn wrote nothing', () => {
        // #ensureRequestedArtifact and the outcome assertion already cover that
        // case. A second component reporting the same shortfall in different
        // words is how one message comes to contradict itself.
        const { note } = reconcileFilenames({
            text: 'I would suggest a script called monitor.ps1 for this.',
            writtenThisTurn: [],
            vaultContents: ['fs_monitor.ps1'],
        });
        expect(note).toBe('');
    });

    test('filenames inside fenced blocks are evidence, not prose', () => {
        // The script's own source and any captured output legitimately contain
        // filenames. houseStyle.js draws the same line for the same reason.
        const names = extractMentionedScriptNames(
            'Saved as real.ps1.\n```powershell\n. .\\helper_module.ps1\nGet-Content other_thing.py\n```\n',
        );
        expect(names).toEqual(['real.ps1']);
    });

    test('an unterminated fence does not leak a whole script into the prose scan', () => {
        const names = extractMentionedScriptNames(
            'Here is the code:\n```powershell\n. .\\helper_module.ps1\nGet-Content leaked.py\n',
        );
        expect(names).toEqual([]);
    });

    test('the same name in two spellings is one discrepancy, not two', () => {
        // Windows filenames are case-insensitive, so reporting both would be
        // noise dressed as two findings.
        const { invented } = reconcileFilenames({
            text: 'Saved Monitor_Downloads.ps1. Running monitor_downloads.ps1 now.',
            writtenThisTurn: ['actual.ps1'],
            vaultContents: ['actual.ps1'],
        });
        expect(invented).toEqual(['Monitor_Downloads.ps1']);
    });

    test('a trailing full stop is punctuation, not part of the name', () => {
        const names = extractMentionedScriptNames('The file is monitor.ps1. It runs hourly.');
        expect(names).toEqual(['monitor.ps1']);
    });
});
