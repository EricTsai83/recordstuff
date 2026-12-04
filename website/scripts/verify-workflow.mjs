/**
 * Browser regression for the homepage walkthrough and the cut demonstration. Run against the production pages served by Astro:
 * pnpm --dir website exec node scripts/verify-workflow.mjs [http://127.0.0.1:4173]
 * Or --local to route requests directly to the built dist/ files without starting a server.
 * Covers the walkthrough's pause and its hover-revealed button, reduced motion, the cut demonstration playing once to its
 * result, and no sideways scroll on phones.
 * No desktop or capture permissions: Chrome is headless. Pictures go to compare/workflow/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const local = process.argv[2] === '--local';
const origin = local ? 'https://workflow.local' : process.argv[2] ?? 'http://127.0.0.1:4173';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const output = fileURLToPath(new URL('../compare/workflow/', import.meta.url));
fs.mkdirSync(output, { recursive: true });
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
    const p = await b.newPage();
    const errors = [];
    p.on('pageerror', e => errors.push(String(e)));
    await p.setViewport({ width: 1280, height: 900 });
    await p.setRequestInterception(true);
    p.on('request', async r => {
        if (!local) { await r.continue(); return; }
        const url = new URL(r.url());
        const name = path.resolve(dist, `.${decodeURIComponent(url.pathname)}`, url.pathname.endsWith('/') ? 'index.html' : '');
        if (url.origin !== origin || !name.startsWith(dist) || !fs.existsSync(name)) { await r.respond({ status: 404 }); return; }
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };
        await r.respond({ status: 200, contentType: types[path.extname(name)] ?? 'application/octet-stream', body: fs.readFileSync(name) });
    });
    await p.goto(origin, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('[data-workflow][data-playing]');
    const playing = () => p.$eval('[data-workflow]', e => e.dataset.playing);
    assert.equal((await p.$$('video')).length, 0, 'the home page loads no video');
    await p.$eval('.workflow', e => scrollTo(0, e.getBoundingClientRect().top + scrollY - 85));
    await p.waitForFunction(() => document.querySelector('[data-workflow]').dataset.playing === 'true');
    await p.mouse.move(5, 5);
    await p.waitForFunction(() => Number(getComputedStyle(document.querySelector('[data-toggle]')).opacity) < 1);
    await p.hover('.scene-frame');
    await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-toggle]')).opacity === '1');
    const inside = await p.evaluate(() => {
        const t = document.querySelector('[data-toggle]').getBoundingClientRect(), f = document.querySelector('.scene-frame').getBoundingClientRect();
        return t.right <= f.right && t.bottom <= f.bottom && t.left >= f.left + f.width / 2 && t.top >= f.top + f.height / 2;
    });
    assert(inside, 'pause button is not in the recording frame\'s bottom-right corner');
    await p.click('[data-toggle]');
    assert.equal(await playing(), 'false');
    const time = () => p.$eval('[data-scene-frame]', e => e.getAnimations({ subtree: true })[0]?.currentTime ?? 0);
    // A pause takes effect on the next frame, so the time is read once it has.
    await new Promise(r => setTimeout(r, 100));
    const t = await time();
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await time(), t, 'a paused walkthrough kept moving');
    await p.click('[data-toggle]');
    assert.equal(await playing(), 'true');
    console.log('PASS: the walkthrough pauses and resumes from its corner button');
    // The cut demonstration waits at its start until it is in view, plays once and rests on the result.
    assert.equal(await p.$eval('[data-cut]', e => e.dataset.cut), 'start');
    await p.$eval('.cut-demo', e => e.scrollIntoView({ block: 'center' }));
    await p.waitForFunction(() => document.querySelector('[data-cut]').dataset.cut !== 'start');
    await (await p.$('.cut')).screenshot({ path: `${output}/cut-playing.png` });
    await p.waitForFunction(() => document.querySelector('[data-cut]').dataset.cut === 'end', { timeout: 15000 });
    assert(await p.$eval('[data-cut]', e => 'replay' in e.dataset), 'Replay did not appear after the demonstration');
    assert.equal(await p.$eval('.cut-replay', e => getComputedStyle(e).visibility), 'visible');
    const shown = await p.$$eval('.cut-frame', frames => frames.map(f => getComputedStyle(f).opacity !== '0'));
    assert.deepEqual(shown, [true, true, false, false, true, true, true, true]);
    // The later frames sit right after the first two: the gap is closed.
    const edges = await p.$$eval('.cut-frame', frames => frames.map(f => { const r = f.getBoundingClientRect(); return { left: r.left, right: r.right }; }));
    assert(Math.abs(edges[4].left - edges[1].right) < 1, 'the gap between 0:01 and 0:04 did not close');
    // Only Replay's own fade-in may still be running: the script's animations have handed over to the stylesheet.
    assert.equal(await p.$eval('[data-cut]', e => e.getAnimations({ subtree: true }).filter(a => !(a instanceof CSSTransition)).length), 0, 'animations left running at the end');
    await (await p.$('.cut')).screenshot({ path: `${output}/cut-end.png` });
    await p.click('.cut-replay');
    // Replay fades the result out, then starts from the uncut strip.
    await p.waitForFunction(() => document.querySelector('[data-cut]').dataset.cut === 'start', { timeout: 2000 });
    await p.waitForFunction(() => document.querySelector('[data-cut]').dataset.cut === 'end', { timeout: 15000 });
    console.log('PASS: the cut demonstration plays once to its result, and Replay plays it again');
    for (const width of [320, 390]) {
        await p.setViewport({ width, height: 1000 });
        await p.evaluate(() => scrollTo(0, 0));
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${width} px`);
        await p.$eval('.cut', e => e.scrollIntoView({ block: 'center' }));
        await new Promise(r => setTimeout(r, 400));
        await (await p.$('.cut')).screenshot({ path: `${output}/cut-${width}.png` });
    }
    console.log('PASS: no sideways scroll at 320 and 390 px');
    // Reduced motion: the walkthrough waits for an explicit Play, and a fresh page shows the cut's result at once.
    await p.setViewport({ width: 1280, height: 900 });
    await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForSelector('[data-workflow][data-playing]');
    assert.equal(await playing(), 'false');
    assert.equal(await p.$eval('[data-toggle]', e => e.getAttribute('aria-label')), 'Play demo');
    assert.equal(await p.$eval('[data-cut]', e => e.dataset.cut), 'end');
    assert.equal(await p.$eval('.cut-replay', e => getComputedStyle(e).visibility), 'hidden');
    console.log('PASS: reduced motion waits for Play and shows the cut\'s result without motion');
    assert.deepEqual(errors, []);
    console.log('PASS: no page errors');
}
finally {
    await b.close();
}
