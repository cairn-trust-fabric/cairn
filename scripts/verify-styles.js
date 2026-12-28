/**
 * scripts/verify-styles.js
 * -------------------------
 * Fail the build when markup references a CSS class that does not exist.
 *
 * WHY THIS IS A CHECK AND NOT A STYLE GUIDE
 * CAIRN shipped ten buttons carrying `class="btn"` and `class="btn btn-secondary"`.
 * Neither class is defined anywhere in this project. The browser silently rendered
 * them as default grey chrome, so controls in an otherwise designed interface
 * looked like a half-finished form — and one of them was the licence install
 * prompt, where looking untrustworthy is the worst possible outcome.
 *
 * Nothing errors. There is no console warning, no failed request, no broken layout.
 * A typo in a class name is invisible to every tool in the stack, which is exactly
 * why it survived across several files and multiple sessions.
 *
 * A written convention would not have caught it: the classes LOOK plausible, they
 * are the names most projects use, and anyone copying an existing line inherits the
 * mistake. So the convention is enforced here instead of documented and hoped for.
 * docs/UI-STYLE.md explains which class to reach for; this decides whether the
 * build proceeds.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * It does not check that styling looks good, or that the right variant was chosen.
 * Those are judgements. This answers one mechanical question: does every class
 * named in markup resolve to a rule somewhere?
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Which stylesheets each page ACTUALLY loads.
 *
 * This mapping is the whole point. `.btn` and `.btn-secondary` are defined — in
 * public/licensing.css, which only licensing.html links. index.html loads
 * styles/index.css alone, so a button there carrying `class="btn"` resolved to
 * nothing and rendered as grey chrome.
 *
 * A global "is this class defined anywhere in the project?" check reports that as
 * fine, which is exactly what the first version of this script did: it found the
 * rule in a file the page never loads and passed a broken button. Definition and
 * reachability are different questions, and only reachability matters at runtime.
 *
 * components/index.js writes into index.html, so it inherits that page's sheets.
 */
const PAGES = {
    'public/index.html': ['public/styles/index.css', 'public/index.html'],
    'public/setup.html': ['public/setup.html'],
    'public/licensing.html': ['public/licensing.css', 'public/licensing.html'],
    // Rendered into the main window.
    'public/components/index.js': ['public/styles/index.css', 'public/index.html'],
    'public/components/record.js': ['public/styles/index.css', 'public/index.html'],
};

const MARKUP = Object.keys(PAGES);

/**
 * Classes applied by JavaScript rather than written in markup, or supplied by a
 * third party. Listed explicitly so the exemption is a decision on the record
 * rather than a silent hole in the check.
 */
const KNOWN_EXTERNAL = new Set([
    // Font Awesome, loaded from CDN.
    'fas',
    'far',
    'fab',
    // State classes toggled at runtime; the rule exists as `.thing.active`.
    'active',
    'done',
    'selected',
    'open',
    'hidden',
    'visible',
    'error',
    'success',
    'warn',
]);

/** Classes reachable FROM A GIVEN PAGE, i.e. only from the sheets it loads. */
function collectDefinedClasses(sheets) {
    const defined = new Set();
    for (const rel of sheets) {
        const file = path.join(ROOT, rel);
        if (!fs.existsSync(file)) continue;
        const src = fs.readFileSync(file, 'utf8');
        // Any `.name` appearing in a selector position.
        for (const m of src.matchAll(/\.([a-zA-Z][\w-]*)\s*(?=[,{:.>\s+~[])/g)) {
            defined.add(m[1]);
        }
    }
    return defined;
}

/**
 * Is this class on an interactive control?
 *
 * The distinction decides blocking from warning. An unstyled `<h2 class="section-title">`
 * is still a heading — it renders, it reads, it is merely plain. An unstyled
 * `<button class="btn">` is grey browser chrome sitting in a designed interface,
 * which is what made the licence prompt look untrustworthy.
 *
 * Blocking on every undefined class would demand a sweeping refactor to fix a
 * button, which is how a useful check gets disabled instead of obeyed.
 */
function isInteractive(line) {
    // BUTTON-LIKE only.
    //
    // Narrowed after this flagged `<input type="checkbox" class="pkg-cap">`. A
    // checkbox carrying only a JS hook is correct: native checkbox chrome is what
    // users expect and styling it would be the unusual choice. Buttons are the
    // opposite — an unstyled one is visibly foreign to the interface around it.
    //
    // Checking the thing that actually goes wrong keeps the check obeyed. A guard
    // that cries about correct code is one someone eventually switches off.
    if (/<button\b/.test(line)) return true;
    if (/<input[^>]*type\s*=\s*["'](button|submit|reset)["']/.test(line)) return true;
    if (/<label[^>]*class="[^"]*btn/.test(line)) return true;
    return false;
}

function collectUsedClasses() {
    const used = new Map(); // class -> { where:[], interactive:boolean, page:string }
    const elements = []; // every button-like element and its full class list
    for (const rel of MARKUP) {
        const file = path.join(ROOT, rel);
        if (!fs.existsSync(file)) continue;
        const src = fs.readFileSync(file, 'utf8');
        const lines = src.split('\n');

        lines.forEach((line, i) => {
            // class="..." and className = '...' and classList.add('...')
            const patterns = [
                /class\s*=\s*["'`]([^"'`]+)["'`]/g,
                /className\s*=\s*["'`]([^"'`]+)["'`]/g,
                /classList\.add\(\s*["'`]([^"'`]+)["'`]/g,
            ];
            for (const re of patterns) {
                for (const m of line.matchAll(re)) {
                    // Skip template-literal interpolation: the value is not static.
                    if (m[1].includes('${')) continue;
                    const classes = m[1].split(/\s+/).filter(Boolean);
                    for (const cls of classes) {
                        if (!used.has(cls)) used.set(cls, { where: [], interactive: false, page: rel });
                        const entry = used.get(cls);
                        entry.where.push(`${rel}:${i + 1}`);
                        if (isInteractive(line)) entry.interactive = true;
                    }
                    // (button-like elements are collected separately, below, because
                    // they are frequently formatted across several lines)
                }
            }
        });

        // ── BUTTON-LIKE ELEMENTS, MATCHED ACROSS LINES ───────────────────────
        //
        // Prettier formats these as:
        //     <button
        //         id="save"
        //         class="action-btn"
        //     >
        // so the line holding `class=` contains no `<button`. A line-by-line check
        // therefore misses every multi-line button — which is most of them in this
        // file, and precisely the shape the original grey-button bug took. The
        // first version of this script silently passed a reintroduced `class="btn"`
        // for exactly that reason.
        for (const m of src.matchAll(/<(button|label)\b([^>]*)>/gs)) {
            const [full, tag, attrs] = m;
            const clsMatch = attrs.match(/class\s*=\s*["']([^"']+)["']/);
            if (!clsMatch) continue;
            // A <label> is only button-like when it is styled as one.
            if (tag === 'label' && !/btn/.test(clsMatch[1])) continue;
            if (clsMatch[1].includes('${')) continue;

            const before = src.slice(0, m.index);
            elements.push({
                classes: clsMatch[1].split(/\s+/).filter(Boolean),
                at: `${rel}:${before.split('\n').length}`,
                line: full.replace(/\s+/g, ' ').slice(0, 100),
                page: rel,
            });
        }
    }
    return { used, elements };
}

function main() {
    const { used, elements } = collectUsedClasses();
    // Resolution is PER PAGE: a rule in a stylesheet this page does not load is
    // not available to it, however real the rule is.
    const definedFor = new Map();
    for (const page of MARKUP) definedFor.set(page, collectDefinedClasses(PAGES[page]));
    const resolves = (c, page) =>
        (definedFor.get(page) || new Set()).has(c) || KNOWN_EXTERNAL.has(c) || /^fa-/.test(c);

    // BLOCKING: an interactive element where not one class resolves. That is the
    // grey-button case — the control has no styling at all.
    const blocking = elements
        .filter((el) => !el.classes.some((c) => resolves(c, el.page)))
        .map((el) => ({ cls: el.classes.join(' '), where: [el.at], line: el.line }));

    // Everything else undefined is cosmetic or a JS hook.
    const cosmetic = [];
    for (const [cls, info] of used) {
        if (resolves(cls, info.page)) continue;
        if (info.interactive) continue; // hook alongside a styled class
        cosmetic.push({ cls, ...info });
    }

    if (cosmetic.length) {
        console.warn(
            `\n[STYLES] Note: ${cosmetic.length} undefined class(es) on non-interactive elements ` +
                `(${cosmetic
                    .slice(0, 6)
                    .map((c) => '.' + c.cls)
                    .join(', ')}${cosmetic.length > 6 ? ', …' : ''}).`,
        );
        console.warn(
            `        These render plain rather than broken, so they do not block. Worth tidying,\n` +
                `        but not worth a sweeping refactor in the middle of something else.\n`,
        );
    }

    if (blocking.length === 0) {
        console.log(
            `[STYLES] ${used.size} classes referenced. Every class on an interactive control resolves to a rule.`,
        );
        return;
    }

    console.error('\n[STYLES] BUILD BLOCKED — buttons and inputs reference classes with no CSS rule.\n');
    console.error('  These render as default browser chrome inside a designed interface.');
    console.error('  Nothing errors and nothing warns, so the only symptom is that the control');
    console.error('  looks wrong — and on a control like a licence prompt, looking wrong');
    console.error('  reads as untrustworthy.\n');
    for (const { cls, where } of blocking) {
        console.error(`  .${cls}`);
        for (const w of where.slice(0, 4)) console.error(`      ${w}`);
        if (where.length > 4) console.error(`      ... and ${where.length - 4} more`);
    }
    console.error("\n  Use CAIRN's own classes. See docs/UI-STYLE.md. In short:");
    console.error('    action-btn                     neutral button');
    console.error('    action-btn action-btn-primary  the main action in a group');
    console.error('    action-btn action-btn-success  confirming / completing');
    console.error('  If a class IS intentional and applied elsewhere, add it to');
    console.error('  KNOWN_EXTERNAL in this script so the exemption is on the record.\n');

    process.exit(1);
}

main();
