/**
 * Browser regression for the homepage workflow. Run against the production pages served by Astro:
 * pnpm --dir website exec node scripts/verify-workflow.mjs [http://127.0.0.1:4173]
 * Or --local to route requests directly to the built dist/ files without starting a server.
 * Covers delayed media readiness, seeking, repeat switches, pause and its hover-revealed button, reduced motion and the full loop.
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
        if (r.resourceType() === 'media' && r.url().includes('editor-demo')) await new Promise(resolve => setTimeout(resolve, 1800));
        if (!local) { await r.continue(); return; }
        const url = new URL(r.url());
        const name = path.resolve(dist, `.${decodeURIComponent(url.pathname)}`, url.pathname.endsWith('/') ? 'index.html' : '');
        if (url.origin !== origin || !name.startsWith(dist) || !fs.existsSync(name)) { await r.respond({ status: 404 }); return; }
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.mp4': 'video/mp4', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };
        await r.respond({ status: 200, contentType: types[path.extname(name)] ?? 'application/octet-stream', body: fs.readFileSync(name) });
    });
    await p.goto(origin, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('[data-workflow][data-playing]');
    const PREV = '[data-chapter="0"]', NEXT = '[data-chapter="1"]';
    const playing = () => p.$eval('[data-workflow]', e => e.dataset.playing);
    const toggleOpacity = () => p.$eval('[data-toggle]', e => Number(getComputedStyle(e).opacity));
    assert.equal(await p.$eval(PREV, e => e.getAttribute('aria-current')), 'step');
    assert.equal(await p.$$eval('[data-chapter-progress]', e => e.length), 2);
    await p.$eval('.workflow', e => scrollTo(0, e.getBoundingClientRect().top + scrollY - 85));
    await p.setViewport({ width: 1280, height: 280 });
    await p.waitForFunction(() => document.querySelector('[data-workflow]').dataset.playing === 'true');
    assert(await p.$eval('[data-pause-icon]', e => !e.hasAttribute('hidden')));
    await p.setViewport({ width: 1280, height: 900 });
    await p.$eval('.workflow', e => scrollTo(0, e.getBoundingClientRect().top + scrollY - 85));
    // The pause button stays out of sight while playing until the pointer is over the demo, then sits inside its frame.
    await p.mouse.move(5, 5);
    await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-toggle]')).opacity === '0');
    // Below the shorter recording frame is still the stage, but not the picture: the button stays hidden there.
    const below = await p.evaluate(() => { const f = document.querySelector('.scene-frame').getBoundingClientRect(), s = document.querySelector('.workflow-stage').getBoundingClientRect(); return { x: f.left + f.width / 2, y: (f.bottom + s.bottom) / 2 }; });
    await p.mouse.move(below.x, below.y);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await toggleOpacity(), 0, 'blank space below the recording frame reveals the pause button');
    await p.hover('#record-demo');
    await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-toggle]')).opacity === '1');
    const inside = async frame => p.evaluate(selector => {
        const t = document.querySelector('[data-toggle]').getBoundingClientRect(), f = document.querySelector(selector).getBoundingClientRect();
        return t.right <= f.right && t.bottom <= f.bottom && t.left >= f.left + f.width / 2 && t.top >= f.top + f.height / 2;
    }, frame);
    assert(await inside('.scene-frame'), 'pause button is not in the recording frame\'s bottom-right corner');
    await p.click('[data-toggle]');
    assert.equal(await playing(), 'false');
    assert(await p.$eval('[data-play-icon]', e => !e.hasAttribute('hidden')));
    await p.mouse.move(5, 5);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await toggleOpacity(), 1, 'a paused demo hides its Play button');
    await p.click('[data-toggle]');
    assert.equal(await playing(), 'true');
    await p.focus(NEXT);
    await p.keyboard.press('Enter');
    assert(await p.$eval(NEXT, e => e === document.activeElement), 'focus moved off the chapter while waiting for media');
    assert(await p.$eval('#record-demo', e => e.hasAttribute('data-active') && getComputedStyle(e).opacity === '1'), 'outgoing frame disappeared before media readiness');
    await p.waitForFunction(() => document.querySelector('#edit-demo').hasAttribute('data-active'));
    assert.equal(await p.$eval(NEXT, e => e.getAttribute('aria-current')), 'step');
    assert.equal(await p.$eval(PREV, e => e.hasAttribute('aria-current')), false);
    assert(await p.$eval(NEXT, e => e === document.activeElement), 'focus was lost after cold-load transition');
    await p.hover('#edit-demo');
    await p.waitForFunction(() => getComputedStyle(document.querySelector('[data-toggle]')).opacity === '1');
    assert(await inside('.editor-motion'), 'pause button is not in the editing frame\'s bottom-right corner');
    assert(await p.$eval('[data-edit-video]', e => e.readyState >= 2));
    console.log('PASS: slow cold load keeps outgoing frame until video is decoded');
    const vid = () => p.$eval('[data-edit-video]', e => ({ time: e.currentTime, paused: e.paused }));
    await p.waitForFunction(() => document.querySelector('[data-edit-video]').currentTime > 0.4);
    const beforePictureClick = await vid();
    await p.click('#edit-demo');
    await p.waitForFunction(time => document.querySelector('[data-edit-video]').currentTime > time + .15, {}, beforePictureClick.time);
    assert.equal((await vid()).paused, false);
    console.log('PASS: clicking the demo picture leaves playback running');
    await p.$eval('.workflow', e => e.scrollIntoView({ block: 'center' }));
    await p.hover('#edit-demo');
    await (await p.$('.workflow')).screenshot({ path: `${output}/demo-playing.png` });
    await p.click('[data-toggle]');
    const t = await vid();
    await new Promise(r => setTimeout(r, 300));
    assert(Math.abs((await vid()).time - t.time) < .05);
    assert((await vid()).paused);
    assert.equal(await playing(), 'false');
    await (await p.$('.workflow')).screenshot({ path: `${output}/demo-paused.png` });
    console.log('PASS: real video progresses and pauses with the corner button');
    const geometry = () => p.$eval('.specs', e => e.getBoundingClientRect().top + scrollY);
    const baseline = await geometry();
    for (let i = 0; i < 6; i++) {
        await p.click(PREV);
        await p.waitForFunction(() => document.querySelector('#record-demo').hasAttribute('data-active'));
        assert.equal(await p.$eval('.hero-scene', e => getComputedStyle(e).opacity), '1');
        assert.equal(await geometry(), baseline);
        await p.focus(NEXT);
        await p.keyboard.press('Enter');
        assert(await p.$eval(NEXT, e => e === document.activeElement), 'focus was lost while replay sought to zero');
        await p.waitForFunction(() => document.querySelector('#edit-demo').hasAttribute('data-active'));
        assert((await vid()).time < .1);
        assert(await p.$eval('[data-edit-video]', e => e.readyState >= 2));
    }
    console.log('PASS: repeated returns stay opaque; replay seeks before swapping; no layout shift');
    // Pending transitions cannot be wrapped or restarted by a second chapter request.
    await p.click(PREV);
    await p.evaluate(() => { document.querySelector('[data-chapter="1"]').click(); document.querySelector('[data-chapter="0"]').click(); });
    await p.waitForFunction(() => document.querySelector('#edit-demo').hasAttribute('data-active'));
    await p.keyboard.press('ArrowRight');
    assert(await p.$eval('#edit-demo', e => e.hasAttribute('data-active')));
    await p.click(PREV);
    await p.waitForFunction(() => document.querySelector('#record-demo').hasAttribute('data-active'));
    await p.keyboard.press('ArrowLeft');
    assert(await p.$eval('#record-demo', e => e.hasAttribute('data-active')));
    for (const width of [320, 390]) {
        await p.setViewport({ width, height: 1000 });
        await p.evaluate(() => scrollTo(0, 0));
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await p.screenshot({ path: `${output}/motion-${width}.png` });
    }
    await p.setViewport({ width: 1280, height: 900 });
    await p.$eval('.workflow', e => scrollTo(0, e.getBoundingClientRect().top + scrollY - 85));
    await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await p.waitForFunction(() => document.querySelector('[data-toggle]').getAttribute('aria-label') === 'Play demo');
    await p.click(NEXT);
    await p.waitForFunction(() => document.querySelector('#edit-demo').hasAttribute('data-active'));
    assert((await vid()).paused);
    await p.click('[data-toggle]');
    await p.waitForFunction(() => document.querySelector('[data-edit-video]').currentTime > .2);
    await p.waitForFunction(() => document.querySelector('#record-demo').hasAttribute('data-active'), { timeout: 18000 });
    console.log('PASS: reduced motion waits for explicit Play; actual video end advances chapter');
    assert.deepEqual(errors, []);
    // Full Record → Edit: confirms the SVG timeline and the media clock meet without hiding either source.
    await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await p.waitForFunction(() => document.querySelector('#edit-demo').hasAttribute('data-active'), { timeout: 35000 });
    assert(await p.$eval('[data-edit-video]', e => e.readyState >= 2 && !e.paused));
    console.log('PASS: full recording animation advances to a decoded, playing video; no page errors');
}
finally {
    await b.close();
}
