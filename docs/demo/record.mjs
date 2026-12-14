// Records the Control Room hero demo: real UI + fake API + injected cursor, captured as a CDP screencast,
// then composes the final cut with step captions, title cards and camera moves.
//   node record.mjs [--mobile] [--render]
//   node record.mjs --unified   (after both recordings: the desktop cut with a short phone chapter before the closing card)
import {chromium} from 'playwright-core';
import ffmpegPath from 'ffmpeg-static';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createDemo} from './server.mjs';
import {DEMO_TIME_ZONE} from './fixtures.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const scratch = process.env.DEMO_TMP || (await import('node:os')).tmpdir() + '/stardust-factory-demo';
const frameDir = scratch + (process.argv.includes('--mobile') ? '/frames-mobile' : '/frames');
const unified = process.argv.includes('--unified');
const mobile = process.argv.includes('--mobile');
const VIEW = mobile ? {width: 390, height: 844} : {width: 1440, height: 900};
const SCALE = mobile ? 3 : 2;
// Playback speed per labelled stretch (1 = real time). The crane takes 4.3 s per move in the product, so it runs a bit faster.
const FACTORS = {crane: 1.35};
const FPS = 30;
// ---------- Deterministic "human" randomness ----------
let seed = 20261205;
const random = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------- Page-side helpers: the cursor lives in the top layer so modal dialogs cannot cover it ----------
const pageInit = () => {
  const noise = [];
  window.__errors = noise;
  addEventListener('error', event => noise.push('error: ' + event.message));
  addEventListener('unhandledrejection', event => noise.push('rejection: ' + event.reason));
  // The Approve button closes the popup as the request leaves, as a person would expect after approving.
  document.addEventListener('click', event => {
    if (event.target.closest?.('#composer [value=approve]')) setTimeout(() => document.getElementById('task-popup').close(), 160);
  }, true);
  // The viewer plays the proof recording; when the panel redraws, it keeps playing instead of flashing paused controls.
  new MutationObserver(() => document.querySelectorAll('video.stage-media').forEach(video => {
    if (video.dataset.demoPlay) return;
    // Playing with the pointer away looks the same as hidden controls; hiding them also skips the paused overlay while it loads.
    video.dataset.demoPlay = '1'; video.muted = true; video.loop = true; video.controls = false;
    video.play().catch(() => {});
  })).observe(document, {childList: true, subtree: true});
  // Where the hero task sits on screen, for the pulses drawn in the final cut. Null while the crane carries it.
  window.__track = [];
  const watch = () => {
    if (window.__hero) {
      const node = [...document.querySelectorAll('#columns .card, #floor .row')]
        .find(n => n.textContent.includes(window.__hero) && n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden');
      const r = node?.getBoundingClientRect();
      const value = r ? [r.x, r.y, r.width, r.height].map(v => Math.round(v * 2) / 2) : null;
      const last = window.__track.at(-1);
      if (!last || JSON.stringify(last[1]) !== JSON.stringify(value)) window.__track.push([Date.now() / 1000, value]);
    }
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  const build = () => {
    const root = document.createElement('div');
    root.setAttribute('popover', 'manual');
    root.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0;background:transparent;' +
      'overflow:visible;pointer-events:none;color:transparent';
    root.innerHTML = '<div id="__cursor" style="position:absolute;left:0;top:0;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.55));">' +
      (matchMedia('(pointer: coarse)').matches
        ? '<svg width="44" height="44" viewBox="0 0 44 44" style="margin:-19px 0 0 -19px"><circle cx="22" cy="22" r="14" fill="rgba(255,255,255,.4)" stroke="rgba(255,255,255,.9)" stroke-width="2"/></svg></div>'
        : '<svg width="24" height="30" viewBox="0 0 24 30"><path d="M3 2 L3 22 L8.2 17.4 L11.8 25.6 L15.4 24 L11.9 16 L19 15.6 Z" fill="#fff" stroke="#15131c" stroke-width="1.7" stroke-linejoin="round"/></svg></div>');
    document.body.append(root);
    const cursor = root.querySelector('#__cursor');
    cursor.style.transition = 'opacity .3s';
    let x = -50, y = -50;
    const promote = () => { try { root.hidePopover(); } catch {} try { root.showPopover(); } catch {} };
    const place = (nx, ny, scale = 1) => { x = nx; y = ny; cursor.style.transform = 'translate(' + (nx - 3) + 'px,' + (ny - 2) + 'px) scale(' + scale + ')'; };
    const showModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () { showModal.call(this); promote(); };
    promote();
    window.__c = {
      place: (nx, ny) => { place(nx, ny); promote(); },
      hide() { cursor.style.opacity = 0; },
      moveTo(tx, ty, ms) {
        cursor.style.opacity = 1;
        const sx = x, sy = y, dist = Math.hypot(tx - sx, ty - sy);
        // A gentle arc, always bowing the same way for a given pair of points, like a wrist pivot.
        const bow = Math.min(60, dist * 0.12) * (tx > sx ? -1 : 1);
        const cx = (sx + tx) / 2 + (ty - sy) / (dist || 1) * bow * -1, cy = (sy + ty) / 2 + (tx - sx) / (dist || 1) * bow;
        promote();
        return new Promise(resolve => {
          const start = performance.now();
          const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
          const frame = now => {
            const t = Math.min(1, (now - start) / ms), e = ease(t);
            const px = (1 - e) * (1 - e) * sx + 2 * (1 - e) * e * cx + e * e * tx;
            const py = (1 - e) * (1 - e) * sy + 2 * (1 - e) * e * cy + e * e * ty;
            place(px, py);
            t < 1 ? requestAnimationFrame(frame) : resolve();
          };
          requestAnimationFrame(frame);
        });
      },
      press() {
        promote();
        place(x, y, 0.86);
        const ring = document.createElement('i');
        ring.style.cssText = 'position:absolute;left:' + (x - 20) + 'px;top:' + (y - 20) + 'px;width:40px;height:40px;border-radius:50%;' +
          'border:2px solid rgba(182,165,255,.95);background:rgba(182,165,255,.18);box-sizing:border-box;';
        root.append(ring);
        ring.animate([{transform: 'scale(.35)', opacity: 1}, {transform: 'scale(1.25)', opacity: 0}], {duration: 520, easing: 'ease-out'}).onfinish = () => ring.remove();
      },
      release() { place(x, y, 1); }
    };
  };
  if (document.body) build(); else document.addEventListener('DOMContentLoaded', build);
};

// ---------- ffmpeg ----------
function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {stdio: ['ignore', 'inherit', 'inherit']});
    child.on('exit', code => code ? reject(new Error('ffmpeg exited ' + code)) : resolve());
  });
}
const probe = file => new Promise(resolve => {
  const child = spawn(ffmpegPath, ['-i', file], {stdio: ['ignore', 'ignore', 'pipe']});
  let text = '';
  child.stderr.on('data', chunk => { text += chunk; });
  child.on('exit', () => resolve(text));
});

// ---------- Recording ----------
async function record() {
  await fs.rm(frameDir, {recursive: true, force: true});
  await fs.mkdir(frameDir, {recursive: true});
  // A month of shipped work and a week of token use, so the usage and velocity charts have something to show.
  const demo = createDemo({rich: true});
  // A fixed port keeps the task link shown in the panel stable between recordings.
  await new Promise(resolve => demo.server.once('error', () => demo.server.listen(0, '127.0.0.1', resolve)).listen(4173, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + demo.server.address().port;
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--force-device-scale-factor=' + SCALE, '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required', '--font-render-hinting=none']});
  const context = await browser.newContext({viewport: VIEW, deviceScaleFactor: SCALE, timezoneId: DEMO_TIME_ZONE, locale: 'en-US',
    colorScheme: 'dark', isMobile: mobile, hasTouch: mobile});
  await context.addInitScript(pageInit);
  const page = await context.newPage();
  const problems = [];
  page.on('console', message => { if (['error', 'warning'].includes(message.type())) problems.push('console.' + message.type() + ': ' + message.text()); });
  page.on('pageerror', error => problems.push('pageerror: ' + error.message));
  // Playwright reports some POSTs as aborted even though the response arrived; only a request with no response is a problem.
  page.on('requestfailed', async request => {
    if (request.url().includes('/api/task-media') || await request.response().catch(() => null)) return;
    problems.push('requestfailed: ' + request.url() + ' ' + request.failure()?.errorText);
  });
  page.on('response', response => { if (response.status() >= 400) problems.push('http ' + response.status() + ': ' + response.url()); });

  // ----- screencast -----
  const cdp = await context.newCDPSession(page);
  const frames = [];
  let writing = Promise.resolve();
  cdp.on('Page.screencastFrame', ({data, metadata, sessionId}) => {
    const name = frameDir + '/' + String(frames.length).padStart(6, '0') + '.jpg';
    frames.push({t: metadata.timestamp, name});
    writing = writing.then(() => fs.writeFile(name, Buffer.from(data, 'base64')));
    cdp.send('Page.screencastFrameAck', {sessionId}).catch(() => {});
  });
  const marks = [];
  const now = () => Date.now() / 1000;
  const mark = name => marks.push({name, t: now()});
  const speeds = [];
  const withSpeed = async (label, work) => { const from = now(); await work(); speeds.push({from, to: now(), label}); };

  await page.goto(base + '/');
  await page.waitForFunction(selector => document.querySelector(selector), mobile ? '#floor .row' : '#columns .card');
  await page.waitForFunction(() => !document.getElementById('new-task').disabled);
  await page.evaluate(() => document.fonts.ready);
  await sleep(600);
  await page.evaluate(([x, y]) => window.__c.place(x, y), mobile ? [300, 700] : [1120, 640]);
  // Nothing needs review at rest, so the real UI's own panel toggle (P) keeps the board wide.
  if (!mobile) { await page.keyboard.press('p'); await sleep(300); }
  await cdp.send('Page.startScreencast', {format: 'jpeg', quality: 93, maxWidth: VIEW.width * SCALE, maxHeight: VIEW.height * SCALE, everyNthFrame: 2});
  const startedAt = now();

  // ----- actions -----
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const point = async (target, dx = 0, dy = 0) => {
    // Wait for the target to stop moving (smooth scrolls), so the click lands where the pointer goes.
    const locator = typeof target === 'string' ? page.locator(target).first() : target;
    let box = await locator.boundingBox();
    for (let i = 0; i < 20; i++) {
      await sleep(80);
      const next = await locator.boundingBox();
      if (box && next && Math.abs(next.x - box.x) < 0.5 && Math.abs(next.y - box.y) < 0.5) break;
      box = next;
    }
    if (!box) throw new Error('No box for ' + target);
    return [box.x + box.width / 2 + dx, box.y + box.height / 2 + dy];
  };
  async function move(target, ms = 800, dx = 0, dy = 0) {
    const [x, y] = await point(target, dx, dy);
    await page.evaluate(([px, py, d]) => window.__c.moveTo(px, py, d), [x, y, ms]);
    await page.mouse.move(x, y);
    await sleep(70);
  }
  async function click(target, {ms = 800, dx = 0, dy = 0} = {}) {
    await move(target, ms, dx, dy);
    await page.evaluate(() => window.__c.press());
    await page.mouse.down();
    await sleep(70);
    await page.mouse.up();
    await page.evaluate(() => window.__c.release());
  }
  // Typed inside the page so the rhythm is not stretched by DevTools round trips while the screencast runs.
  async function type(text) {
    const delays = [...text].map(char => (char === ' ' ? 44 : 19) + random() * 14);
    await page.evaluate(async ([text, delays]) => {
      const field = document.activeElement;
      for (let i = 0; i < text.length; i++) {
        document.execCommand('insertText', false, text[i]);
        await new Promise(resolve => setTimeout(resolve, delays[i]));
      }
    }, [text, delays]);
  }
  const cards = () => page.locator('#columns .card');
  const landed = (column, text) => page.waitForFunction(([c, t]) => {
    const card = [...document.querySelectorAll('#columns .column')[c]?.querySelectorAll('.card') || []].find(node => node.textContent.includes(t));
    return card && !card.classList.contains('lifted');
  }, [column, text], {timeout: 15000, polling: 100}).catch(async error => {
    await page.screenshot({path: scratch + '/failure.png'});
    console.error(await page.evaluate(() => [...document.querySelectorAll('#columns .column')].map(c => c.innerText.replace(/\n+/g, ' | ')).join('\n')));
    throw error;
  });
  const TITLE = 'One Connect button per app on the connect screen';
  await page.evaluate(title => { window.__hero = title; }, TITLE);
  const heroCard = () => page.locator('#columns .card', {hasText: TITLE});

  const stepTo = async scene => { await fetch(base + '/__demo/goto?scene=' + scene); await refresh(); };
  const rowFor = text => page.locator('#floor .row', {hasText: text});

  // Moves the pointer off the content so it never sits on text or wakes the video controls.
  // On a phone there is no pointer between taps, so the touch marker fades out instead.
  const park = (x, y, ms = 700) => mobile ? page.evaluate(() => window.__c.hide())
    : page.evaluate(([px, py, d]) => window.__c.moveTo(px, py, d), [x, y, ms]).then(() => page.mouse.move(x, y));
  const playProof = scope => page.evaluate(scope => {
    const video = document.querySelector(scope + ' video.stage-media');
    if (!video) return;
    video.muted = true; video.loop = true;
    return video.play().catch(() => {});
  }, scope);

  async function mobileFlow() {
    mark('rest');
    await sleep(2400);
    mark('type');
    await click('#fab', {ms: 800});
    await page.waitForFunction(() => document.getElementById('task-dialog').open);
    await sleep(400);
    await withSpeed('type', () => type(TITLE));
    await sleep(300);
    await click('#task-projects button:has-text("Spaces")', {ms: 450});
    await sleep(300);
    await click('#task-form [type=submit]', {ms: 450});
    await page.waitForFunction(() => !document.getElementById('task-dialog').open);
    mark('queued');
    await park(200, 640);
    await sleep(2600);
    mark('building');
    await stepTo('building');
    await sleep(2300);
    mark('review');
    await stepTo('review');
    await sleep(2200);
    mark('needs');
    await stepTo('needs');
    await sleep(1900);
    mark('open');
    await click(rowFor('One Connect'), {ms: 900});
    await page.waitForFunction(() => document.getElementById('detail-sheet').open);
    await park(330, 300, 600);
    await sleep(1400);
    mark('proof');
    await click('#sheet-stage .stage-sides button[data-side=before]', {ms: 650});
    await sleep(1100);
    await click('#sheet-stage .stage-sides button[data-side=after]', {ms: 600});
    await sleep(800);
    await click('#sheet-stage .stage-thumb >> nth=2', {ms: 650});
    await page.waitForSelector('#sheet-stage video.stage-media', {state: 'attached'});
    await playProof('#sheet-stage');
    await park(330, 230, 600);
    await sleep(1100);
    mark('approve');
    await click('#sheet-actions .btn.primary', {ms: 800});
    // With nothing else to review the sheet slides away by itself; otherwise close it to return to the floor.
    await sleep(900);
    const closed = () => page.waitForFunction(() => !document.getElementById('detail-sheet').open, null, {timeout: 1500});
    await closed().catch(async () => { await click('#detail-sheet .sheet-close', {ms: 600}); await closed(); });
    await park(200, 640);
    await sleep(1100);
    mark('merge');
    await stepTo('merge');
    await sleep(1600);
    mark('done');
    await stepTo('done');
    await sleep(1100);
    await page.evaluate(() => window.scrollTo({top: 9999, behavior: 'smooth'}));
    await sleep(2200);
    // A separate chapter: the usage and velocity sheets.
    mark('insights');
    await page.evaluate(() => window.scrollTo({top: 0, behavior: 'smooth'}));
    await sleep(1900);
    mark('usage');
    await click('#gauge', {ms: 800});
    await page.waitForFunction(() => document.getElementById('insights').open);
    mark('usage-shown');
    await park(200, 640);
    await sleep(2600);
    await page.evaluate(() => document.getElementById('insights').close());
    await sleep(500);
    mark('velocity');
    await click('#rocket', {ms: 700});
    await page.waitForFunction(() => document.getElementById('insights').open);
    mark('velocity-shown');
    await park(200, 640);
    await sleep(3000);
    mark('outro');
    await sleep(3400);
  }

  if (mobile) {
    await mobileFlow();
  } else {
    // a. rest, under the title card
    mark('rest');
    await sleep(2400);

    // b. type a request
    mark('type');
    await click('#new-task', {ms: 800});
    await page.waitForSelector('#task-dialog[open]');
    await sleep(350);
    await withSpeed('type', () => type(TITLE));
    await sleep(300);
    await click('#task-projects button:has-text("Spaces")', {ms: 450});
    await sleep(300);
    await click('#task-form [type=submit]', {ms: 450});
    await page.waitForFunction(() => !document.getElementById('task-dialog').open);
    await page.waitForSelector('#columns .column:nth-child(1) .card:has-text("One Connect")');
    mark('queued');
    await park(640, 560, 1000);
    await sleep(2600);

    // c. building, then second-agent review, then needs you
    mark('building');
    await withSpeed('crane', async () => {
      await stepTo('building');
      await landed(1, 'One Connect');
    });
    await sleep(2000);
    mark('review');
    await stepTo('review');
    await sleep(2200);
    mark('needs');
    await withSpeed('crane', async () => {
      await stepTo('needs');
      await landed(2, 'One Connect');
    });
    await sleep(1300);

    // d. open the review and look at the proof
    mark('open');
    // Clicking the card opens the review: the proof fills the screen and the task sits in the sidebar.
    await click(heroCard(), {ms: 1000});
    await page.waitForSelector('#task-popup[open] #review-stage .stage');
    await park(1260, 300, 800);
    await sleep(1000);
    mark('proof');
    // Before, then After, then the recording, all in place.
    await click('#review-stage .stage-sides button[data-side=before]', {ms: 650});
    await park(700, 500, 500);
    await sleep(1000);
    await click('#review-stage .stage-sides button[data-side=after]', {ms: 600});
    await park(700, 500, 500);
    await sleep(800);
    await click('#review-stage .stage-thumb >> nth=2', {ms: 700});
    await page.waitForSelector('#review-stage video.stage-media', {state: 'attached', timeout: 5000}).catch(async e => { await page.screenshot({path: scratch + '/failure.png'}); throw e; });
    if (!await page.evaluate(() => document.getElementById('task-popup').open)) throw new Error('The task popup closed before approval');
    await playProof('#review-stage');
    await park(1300, 600, 700);
    await sleep(1100);

    // e. approve; it merges after CI
    mark('approve');
    await click('#composer [value=approve]', {ms: 900});
    // Review done: the popup closes by itself; close the sidebar too, to watch the card travel on the full board.
    // The panel redraws after approval, so the click goes to wherever the button is at that moment.
    const press = async selector => {
      await move(selector, 600);
      await page.evaluate(() => window.__c.press());
      await page.locator(selector).click();
      await page.evaluate(() => window.__c.release());
    };
    const popupClosed = await page.waitForFunction(() => !document.getElementById('task-popup').open, null, {timeout: 2000}).then(() => true, () => false);
    if (!popupClosed) { await press('#panel-expand'); await page.waitForFunction(() => !document.getElementById('task-popup').open); }
    await sleep(250);
    await press('#panel-close');
    await sleep(250);
    await page.waitForFunction(() => document.getElementById('panel').getBoundingClientRect().width < 10, null, {timeout: 2000})
      .catch(() => { throw new Error('The sidebar stayed open after review'); });
    await park(640, 600, 800);
    await withSpeed('crane', async () => {
      await landed(3, 'One Connect');
    });
    await sleep(1200);
    mark('merge');
    await stepTo('merge');
    await sleep(300);
    await sleep(1100);
    mark('done');
    await withSpeed('crane', async () => {
      await stepTo('done');
      await page.waitForTimeout(150);
      await landed(4, 'One Connect');
    });
    await park(560, 600, 900);
    await sleep(2400);

    // f. a separate chapter: usage and velocity
    mark('insights');
    await sleep(1900);
    mark('usage');
    await click('#dock-codex', {ms: 900});
    await page.waitForSelector('#insights[open]');
    mark('usage-shown');
    await park(520, 330, 800);
    await sleep(2600);
    mark('velocity');
    await click('#insights [data-tab=velocity]', {ms: 800});
    mark('velocity-shown');
    await park(520, 330, 800);
    await sleep(3000);
    mark('outro');
    await sleep(3400);
  }
  mark('end');
  const endedAt = now();
  await cdp.send('Page.stopScreencast');
  await sleep(300);
  await writing;
  const errors = await page.evaluate(() => window.__errors);
  const track = await page.evaluate(() => window.__track);
  await browser.close();
  demo.server.close();
  return {frames, marks, speeds, startedAt, endedAt, track, problems: [...problems, ...errors]};
}

// ---------- Story: captions, task pulses and camera, keyed to the marks above ----------
// Captions read as narration, not UI: centred under the screen, with the trip's progress beside them.
const CHIPS = ['Brief', 'Build', 'Review', 'Proof', 'Approve', 'Ship'];
const STEPS = [
  {at: 'type', chip: 0, title: '✍️ Describe a task', sub: "If anything's unclear, the agent asks."},
  {at: 'queued', chip: 0, title: '📥 It joins the queue', sub: 'The runner on your Mac picks it up.'},
  {at: 'building', chip: 1, title: '🛠️ A builder agent takes it', sub: 'Sonnet was chosen based on task complexity and tokens left.'},
  {at: 'review', chip: 2, title: '🔍 A second look', sub: 'Another agent may review the work.'},
  {at: 'needs', chip: 3, title: '🙋 Your turn', sub: 'Nothing merges without you. Leave a comment and the agent fixes it.'},
  {at: 'open', chip: 3, title: '🖼️ Check the proof', sub: 'Screenshots and a recording of the change.'},
  {at: 'approve', chip: 4, title: '✅ Approve', sub: 'It merges once CI passes.'},
  {at: 'done', chip: 5, title: '🚀 Shipped', sub: 'From one line to a merged change.', until: 'insights'},
  {at: 'usage-shown', chip: 6, title: '📊 Usage', sub: 'Quota left, and tokens by model.'},
  {at: 'velocity-shown', chip: 6, title: '📈 Velocity', sub: 'What shipped each day.'}
];
// The task is followed with a short ripple each time it lands somewhere new; nothing stays drawn over the UI.
const pulsesFor = phone => [{at: 'queued', delay: phone ? 0.2 : 1.0}, {at: 'building'}, {at: 'needs'}, {at: 'done', delay: phone ? 3.2 : 0}];
// Camera rectangles in viewport pixels (16:10). Each one eases in from its mark.
const WIDE = {x: 0, y: 0, w: 1440};
const cameraFor = phone => phone ? [] : [
  {at: 'type', rect: {x: 250, y: 0, w: 940}},
  {at: 'queued', rect: WIDE},
  {at: 'open', rect: WIDE}
];
const vertical = mobile;
const OUT = vertical ? {width: 1080, height: 1920} : {width: 1920, height: 1200};
// Where the recorded screen sits in the output; on the desktop it sits in a plain browser window.
const PHONE_SCREEN = {x: 184, y: 330, w: 712, h: 1541};
const SCREEN = vertical ? PHONE_SCREEN : {x: 200, y: 48, w: 1520, h: 950};
// In the unified cut the phone chapter puts a larger handset on the right, with its caption beside it.
const HANDSET = {x: 1100, y: 66, w: 497, h: 1076};
const MOVE = 1.1, FADE = 0.3, PULSE = 1.5;
// Desktop look: the dark app sits on a light, iridescent canvas, so everything outside the window reads as narration.
// The caption is a title and one short line over a connected progress bar.
const DESK_THEME = `body{background:radial-gradient(900px 600px at 12% 8%,#d9ccff,transparent 70%),radial-gradient(900px 700px at 92% 18%,#bfe0ff,transparent 70%),
    radial-gradient(1100px 700px at 50% 108%,#f3c9ff,transparent 70%),radial-gradient(800px 600px at 85% 95%,#b8f1e8,transparent 70%),#ebe6fb}
  #cap strong{color:#1a1530;text-shadow:none}#cap span{color:#4a4266}
  #chips{gap:0;align-items:center}
  #chips b{display:block;width:30px;height:3px;border-radius:2px;background:#cdc4ea}
  #chips b.past{background:linear-gradient(90deg,#7c5cff,#4f8cff)}
  #chips i{border-color:#cdc4ea;color:#8079a0;background:#ffffff8c}
  #chips i.past{color:#4b37c2;border-color:#a99bea;background:#efeaff}
  #chips i.now{background:linear-gradient(135deg,#7c5cff,#4f8cff);border-color:transparent;color:#fff;box-shadow:0 4px 16px rgba(92,70,255,.35)}
  #chips i.extra{margin-left:28px}
  #chips i.extra.now{background:linear-gradient(135deg,#2fbfa0,#3aa7e0);box-shadow:0 4px 16px rgba(47,191,160,.35)}
  #chrome{background:#cfc6ea}#chrome i{background:#a99fc9}#chrome span{color:#5e567d}
  #screen,#chrome{box-shadow:0 30px 80px rgba(60,30,140,.35)}`;

const composeHtml = () => `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:${OUT.width}px;height:${OUT.height}px;overflow:hidden;font-family:Inter,system-ui,sans-serif,'Apple Color Emoji';color:#f4f2fa;-webkit-font-smoothing:antialiased;
  background:radial-gradient(1400px 900px at 50% ${vertical ? '0%' : '100%'},#2a2140,#0e0d13 72%)}
#stage{position:absolute;inset:0;overflow:hidden}
#screen{position:absolute;left:${SCREEN.x}px;top:${SCREEN.y}px;width:${SCREEN.w}px;height:${SCREEN.h}px;overflow:hidden;background:#0e0d13}
.desk #screen{border-radius:0 0 14px 14px}
#chrome{position:absolute;left:${SCREEN.x}px;top:${SCREEN.y - 38}px;width:${SCREEN.w}px;height:38px;border-radius:14px 14px 0 0;background:#24202f;
  display:flex;align-items:center;gap:9px;padding:0 16px;box-shadow:0 30px 80px rgba(0,0,0,.6)}
#chrome i{width:13px;height:13px;border-radius:50%;background:#4a4458}
#chrome span{position:absolute;left:50%;transform:translateX(-50%);color:#8e88a0;font-size:16px;font-weight:500}
.phone #screen{border-radius:64px;box-shadow:0 0 0 12px #1f1b2b,0 0 0 13px #3a3350,0 40px 90px rgba(0,0,0,.6)}
#f{position:absolute;left:0;top:0;transform-origin:0 0}
.ripple{position:absolute;left:0;top:0;opacity:0;border-radius:18px;border:3px solid #cbbfff;box-shadow:0 0 28px rgba(182,165,255,.7),inset 0 0 18px rgba(182,165,255,.35);pointer-events:none}
#cap{position:absolute;text-align:center;will-change:opacity,transform}
.desk #cap{left:0;right:0;top:${SCREEN.y + SCREEN.h + 12}px}
.phone #cap{left:50px;right:50px;top:110px}
#chips{position:absolute;display:flex;justify-content:center;gap:8px;left:0;right:0}
.desk #chips{top:${SCREEN.y + SCREEN.h + 124}px}
.phone #chips{top:40px;gap:6px}
.phone #chips b{display:none}
#chips i{font-style:normal;font-weight:700;border-radius:999px;border:2px solid #3a3350;color:#8e88a0;white-space:nowrap}
.desk #chips i{font-size:18px;padding:4px 13px}
.phone #chips i{font-size:23px;padding:6px 12px}
#chips i.past{color:#cfc6f5;border-color:#4b4166}
#chips i.now{background:#b6a5ff;border-color:#b6a5ff;color:#15131c}
#chips i.extra{margin-left:14px}
#chips i.extra.now{background:#7fd8be;border-color:#7fd8be}
#chips i.extra.off{display:none}
.side #cap{left:250px;right:auto;width:760px;top:520px;text-align:left}
.side #cap strong{font-size:60px}.side #cap span{font-size:32px;margin-top:10px}
.side #chips{left:250px;right:auto;justify-content:flex-start;top:452px}
.side #chips i:not(.extra),.side #chips b{display:none}
.side #chips i.extra{margin-left:0;font-size:22px;padding:5px 16px}
#screen.handset{border-radius:44px;box-shadow:0 0 0 9px #1f1b2b,0 0 0 10px #3a3350,0 30px 80px rgba(60,30,140,.35)}
#cap strong{display:block;font-weight:800;letter-spacing:-.01em;line-height:1.15;text-shadow:0 2px 14px rgba(0,0,0,.5)}
#cap span{display:block;color:#d4cee2;font-weight:500;line-height:1.3;text-wrap:balance}
.desk #cap strong{font-size:48px}.desk #cap span{font-size:27px;margin-top:4px}
.phone #cap strong{font-size:60px}.phone #cap span{font-size:36px;margin-top:10px}
.card{position:absolute;inset:0;display:grid;place-content:center;text-align:center;gap:22px;opacity:0;background:rgba(10,9,14,.86)}
.card h1{font-weight:800;letter-spacing:-.02em;line-height:1.05}
.card p,.card h1{text-wrap:balance}
.card p{color:#d6d1e4;font-weight:500;line-height:1.3}
.card .flow{color:#b6a5ff;font-weight:700}
.card .repo{color:#9b96ab;font-weight:500}
.card .tag{justify-self:center;padding:8px 22px;border-radius:999px;background:#7fd8be;color:#15131c;font-weight:800}
.desk .card h1{font-size:84px}.desk .card p{font-size:36px}.desk .card .flow{font-size:34px}.desk .card .repo{font-size:28px}.desk .card .tag{font-size:26px}
.phone .card{padding:0 70px}
.phone .card h1{font-size:96px}.phone .card p{font-size:44px}.phone .card .flow{font-size:40px;line-height:1.5}.phone .card .repo{font-size:32px}.phone .card .tag{font-size:32px}
.card h1 i{font-style:normal;color:#b6a5ff}
#chapter h1 i,#pocket h1 i{color:#7fd8be}
</style>
${vertical ? '' : '<style>' + DESK_THEME + '</style>'}
<body class="${vertical ? 'phone' : 'desk'}"><div id="stage">
${mobile ? '' : '<div id="chrome"><i></i><i></i><i></i><span>Stardust Software Factory</span></div>'}
<div id="screen"><img id="f"><div class="ripple"></div><div class="ripple"></div><div class="ripple"></div></div>
<div id="cap"><strong></strong><span></span></div><div id="chips">${CHIPS.map(c => '<i>' + c + '</i>').join('<b></b>')}<i class="extra">Insights</i><i class="extra">Mobile</i></div>
<div class="card" id="intro"><h1>✨ Stardust${vertical ? '<br>' : ' '}<i>Software Factory</i></h1><p>Build solo. Ship like a team.</p></div>
<div class="card" id="chapter"><span class="tag">Also in the Control Room</span><h1>Usage <i>&amp;</i> velocity</h1><p>See where your tokens go${vertical ? ',<br>' : ', '}and how much you ship.</p></div>
<div class="card" id="pocket"><span class="tag">Also on your phone</span><h1>Ship <i>from anywhere</i></h1><p>Hosted mode puts the Control Room in your pocket.</p></div>
<div class="card" id="outro"><h1>✨ Stardust${vertical ? '<br>' : ' '}<i>Software Factory</i></h1>
<p class="flow">Brief → Build → Review →${vertical ? '<br>' : ' '}Proof → Approve → Ship</p><p class="repo">Open source · github.com/stardust-builders/stardust-factory</p></div>
</div></body>`;

const clamp = v => Math.max(0, Math.min(1, v));
const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

/** Maps the variable-rate screencast onto a fixed output clock and works out what each output frame shows. */
function timeline({frames, marks, speeds, startedAt, endedAt, track = []}, phone = mobile, steps0 = STEPS) {
  const factorAt = t => FACTORS[speeds.find(s => t >= s.from && t < s.to)?.label] ?? 1;
  const starts = [];
  let out = 0;
  frames.forEach((frame, i) => {
    const a = Math.max(frame.t, startedAt), b = Math.min(frames[i + 1]?.t ?? endedAt, endedAt);
    starts.push(out);
    if (b > a) out += (b - a) / factorAt(frame.t);
  });
  const toOut = t => {
    const i = frames.findLastIndex(frame => frame.t <= t);
    if (i < 0) return 0;
    return starts[i] + Math.max(0, t - Math.max(frames[i].t, startedAt)) / factorAt(frames[i].t);
  };
  const at = Object.fromEntries(marks.map(m => [m.name, toOut(m.t)]));
  const real = Object.fromEntries(marks.map(m => [m.name, m.t]));
  const steps = steps0.map((step, i) => ({...step, from: at[step.at] + 0.2, to: at[step.until || steps0[i + 1]?.at || 'outro'] + 0.2}));
  // A pulse fires when the card lands: the first time it reappears after the crane carried it, or shortly after the mark.
  const pulses = pulsesFor(phone).map(pulse => {
    const from = pulse.at === 'queued' ? real.type : real[pulse.at];
    const landing = track.find((entry, i) => entry[0] >= from && entry[0] < from + 12 && entry[1] && !track[i - 1]?.[1]);
    return toOut(landing ? landing[0] + 0.15 : from + 0.6) + (pulse.delay || 0);
  });
  const shots = cameraFor(phone).map(shot => ({...shot, from: at[shot.at] + (shot.delay || 0)}));
  const camera = t => {
    let rect = WIDE;
    for (const shot of shots) {
      if (t < shot.from) break;
      const k = ease(clamp((t - shot.from) / MOVE));
      rect = {x: rect.x + (shot.rect.x - rect.x) * k, y: rect.y + (shot.rect.y - rect.y) * k, w: rect.w + (shot.rect.w - rect.w) * k};
    }
    return rect;
  };
  return {total: out, starts, at, steps, pulses, camera};
}

/** The caption for an output time: one at a time, each fading out before the next fades in. */
function captionAt(steps, t) {
  const step = steps.filter(item => item.from <= t).at(-1);
  if (!step) return null;
  const k = clamp((t - step.from) / FADE);
  return {step, o: Math.min(k, clamp((step.to - t) / FADE)), y: (1 - ease(k)) * 14};
}

const heroIn = track => t => { let found = null; for (const [when, rect] of track) { if (when > t) break; found = rect; } return found; };
// Which recorded frame is on screen at output time t, given the plan's frame start times.
const sourceAt = (plan, frames, t) => { let i = frames.length - 1; while (i > 0 && plan.starts[i] > t) i--; return i; };

/** One look (desktop or phone): everything a single output frame needs, at that look's own output time. */
function single(recording, phone, steps = STEPS) {
  const plan = timeline(recording, phone, steps), hero = heroIn(recording.track || []);
  return {plan, total: plan.total, at: t => {
    const frame = recording.frames[sourceAt(plan, recording.frames, t)];
    return {plan, t, src: frame.name, hero: hero(frame.t), view: phone ? {x: 0, y: 0, w: 390} : plan.camera(t), vw: phone ? 390 : 1440,
      screen: SCREEN, handset: false, fade: 1};
  }};
}

// The phone chapter of the unified cut: its own captions, under a "Mobile" chip, and two short clips of the phone recording.
const POCKET_STEPS = [
  {at: 'type', chip: 7, title: '✍️ Add a task on the go', sub: 'Same one line, from your phone.'},
  {at: 'needs', chip: 7, title: '📱 Your turn, wherever you are', sub: 'Nothing merges without you.'},
  {at: 'open', chip: 7, title: '🖼️ Check the proof', sub: 'Leave a comment and the agent fixes it.'},
  {at: 'approve', chip: 7, title: '✅ Approve on the go', sub: 'It merges once CI passes.'},
  {at: 'done', chip: 7, title: '🚀 Shipped', sub: 'Same flow, from anywhere.', until: 'insights'}
];
const POCKET_CARD = 2.2, DIP = 0.2, END = 3.6;

/** The unified cut: the full desktop story, then a short phone chapter, then the closing card. */
function joined(desk, phone) {
  const A = single(desk, false), B = single(phone, true, POCKET_STEPS);
  const at = B.plan.at;
  // Phone clips in the phone cut's own output time: a short glimpse of each capability, not the whole flow.
  const clips = [[at.queued - 2.4, at.queued + 0.8], [at.needs + 0.1, at.open + 0.1], [at.proof - 0.3, at.proof + 1.6],
    [at.approve - 0.3, at.approve + 1.9], [at.done - 0.1, at.done + 1.9]];
  const deskEnd = A.plan.at.outro;
  const parts = [], add = (len, fn) => { parts.push({from: parts.length ? parts.at(-1).to : 0, len, fn}); parts.at(-1).to = parts.at(-1).from + len; };
  add(deskEnd, t => ({...A.at(t), outro: 0, pocket: clamp((t - deskEnd + 0.6) / 0.6)}));
  // The chapter card sits over the first phone frame; the clips dip through black where they join.
  add(POCKET_CARD, t => ({...B.at(clips[0][0]), screen: HANDSET, handset: true, intro: 0, outro: 0, chapter: 0, cap: null, rings: [],
    pocket: clamp((POCKET_CARD - t) / 0.6), fade: 1}));
  clips.forEach(([from, to], i) => add(to - from, t => ({...B.at(from + t), screen: HANDSET, handset: true, intro: 0, outro: 0, chapter: 0, pocket: 0,
    fade: (i ? clamp(t / DIP) : 1) * (i < clips.length - 1 ? clamp((to - from - t) / DIP) : 1)})));
  add(END, t => ({...B.at(clips.at(-1)[1]), screen: HANDSET, handset: true, intro: 0, chapter: 0, pocket: 0, cap: null, rings: [], outro: clamp(t / 0.7), fade: 1}));
  return {plan: A.plan, total: parts.at(-1).to, at: t => {
    const part = parts.find(p => t < p.to) || parts.at(-1);
    return part.fn(t - part.from);
  }};
}

/** Title cards, caption, chips and ripples for a frame of one look. */
function overlays(f) {
  const {plan, t} = f;
  const cap = captionAt(plan.steps, t);
  const fadeCard = (from, to) => clamp((t - from) / 0.6) * clamp((to - t) / 0.6);
  // Three staggered rings grow out from the card and fade.
  const since = plan.pulses.map(p => t - p).filter(d => d >= 0 && d < PULSE + 0.7).at(-1);
  if ('cap' in f) return {cap: f.cap, rings: f.rings, intro: f.intro, outro: f.outro, chapter: f.chapter, pocket: f.pocket};
  return {pocket: f.pocket ?? 0, cap: cap && {title: cap.step.title, sub: cap.step.sub, chip: cap.step.chip, o: cap.o, y: cap.y},
    intro: f.intro ?? 1 - clamp((t - (plan.at.type - 0.7)) / 0.6), outro: f.outro ?? clamp((t - plan.at.outro) / 0.7),
    chapter: f.chapter ?? fadeCard(plan.at.insights + 0.2, plan.at.usage - 0.1),
    rings: since === undefined ? [] : [0, 0.35, 0.7].map(lag => clamp((since - lag) / PULSE)).map(k => k > 0 && k < 1 ? k : null)};
}

async function compose(cut, only = null) {
  const outDir = scratch + (only ? '/stills' : '/out') + (unified ? '-unified' : mobile ? '-mobile' : '');
  await fs.rm(outDir, {recursive: true, force: true});
  await fs.mkdir(outDir, {recursive: true});
  const htmlFile = scratch + '/compose.html';
  await fs.writeFile(htmlFile, composeHtml());
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--allow-file-access-from-files']});
  const page = await browser.newPage({viewport: OUT, deviceScaleFactor: 1});
  await page.goto('file://' + htmlFile);
  await page.evaluate(() => document.fonts.ready);
  const count = Math.round(cut.total * FPS);
  const times = only ? only.map(s => Math.round(s * FPS)) : [...Array(count).keys()];
  for (const n of times) {
    const f = cut.at(n / FPS);
    const o = overlays(f);
    await page.evaluate(async ({src, view, vw, screen, handset, fade, hero, cap, intro, outro, chapter, pocket, rings}) => {
      const img = document.getElementById('f');
      if (!img.src.endsWith(src)) { img.src = src; await img.decode(); }
      const box = document.getElementById('screen'), chrome = document.getElementById('chrome');
      Object.assign(box.style, {left: screen.x + 'px', top: screen.y + 'px', width: screen.w + 'px', height: screen.h + 'px', opacity: fade});
      box.classList.toggle('handset', handset);
      document.body.classList.toggle('side', handset);
      if (chrome) chrome.style.display = handset ? 'none' : 'flex';
      // Viewport px to screen px: the screen shows the view rectangle of the viewport.
      const k = screen.w / view.w, r = img.naturalWidth / vw;
      img.style.transform = 'scale(' + k / r + ') translate(' + (-view.x * r) + 'px,' + (-view.y * r) + 'px)';
      const node = document.getElementById('cap');
      if (cap) {
        node.querySelector('strong').textContent = cap.title;
        node.querySelector('span').textContent = cap.sub;
      }
      node.style.opacity = cap ? cap.o : 0;
      node.style.transform = 'translateY(' + (cap ? cap.y : 0) + 'px)';
      // Progress: earlier stages read as done, the current one is filled; Insights appears only for the bonus chapter.
      const current = cap ? cap.chip : -1;
      document.querySelectorAll('#chips i').forEach((chip, i) => {
        chip.className = (i >= 6 ? 'extra' + (current === i ? '' : ' off') + ' ' : '') + (i === current ? 'now' : i < current ? 'past' : '');
      });
      document.querySelectorAll('#chips b').forEach((link, i) => { link.className = i < current ? 'past' : ''; });
      document.querySelectorAll('.ripple').forEach((ring, i) => {
        const g = rings[i];
        if (g == null || !hero) { ring.style.opacity = 0; return; }
        const grow = 4 + g * 30;
        Object.assign(ring.style, {opacity: String((1 - g) * 0.95), borderRadius: (16 + grow * 0.6) + 'px',
          transform: 'translate(' + ((hero[0] - view.x) * k - grow) + 'px,' + ((hero[1] - view.y) * k - grow) + 'px)',
          width: hero[2] * k + grow * 2 + 'px', height: hero[3] * k + grow * 2 + 'px'});
      });
      document.getElementById('intro').style.opacity = intro;
      document.getElementById('chapter').style.opacity = chapter;
      document.getElementById('outro').style.opacity = outro;
      document.getElementById('pocket').style.opacity = pocket;
    }, {src: f.src, view: f.view, vw: f.vw, screen: f.screen, handset: f.handset, fade: f.fade, hero: f.hero, ...o});
    await page.screenshot({path: outDir + '/' + (only ? 't' + (n / FPS).toFixed(1) : String(n).padStart(6, '0')) + '.jpg', type: 'jpeg', quality: 95});
    if (!only && n % 150 === 0) process.stdout.write('\rcomposed ' + n + '/' + count);
  }
  if (only) console.log('marks', JSON.stringify(Object.fromEntries(Object.entries(cut.plan.at).map(([k, v]) => [k, +v.toFixed(1)]))), 'pulses', cut.plan.pulses.map(p => p.toFixed(1)).join(' '));
  else console.log('\rcomposed', count, 'frames,', cut.total.toFixed(1) + 's');
  await browser.close();
  return outDir;
}

async function render(cut) {
  await fs.mkdir(assets, {recursive: true});
  const outDir = await compose(cut);
  const suffix = unified ? '-unified' : mobile ? '-mobile' : '';
  const mp4 = assets + 'demo' + suffix + '.mp4';
  await ffmpeg(['-framerate', String(FPS), '-i', outDir + '/%06d.jpg', '-vf', 'format=yuv420p',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-profile:v', 'high', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-r', String(FPS), '-movflags', '+faststart', mp4]);
  console.log('mp4', mp4);
  if (unified) return; // The unified cut is a social video; the README embeds the separate cuts.
  const gif = assets + 'demo' + suffix + '.gif';
  const palette = scratch + '/palette.png';
  const scaleFilter = vertical ? 'fps=10,scale=360:-2:flags=lanczos' : 'fps=8,scale=880:-2:flags=lanczos';
  await ffmpeg(['-framerate', String(FPS), '-i', outDir + '/%06d.jpg', '-vf', scaleFilter + ',palettegen=stats_mode=diff:max_colors=256', palette]);
  await ffmpeg(['-framerate', String(FPS), '-i', outDir + '/%06d.jpg', '-i', palette, '-lavfi',
    scaleFilter + '[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle', '-loop', '0', gif]);
  console.log('gif', gif);
}

const stills = process.argv.find(arg => arg.startsWith('--stills='))?.slice(9).split(',').map(Number);
const load = async name => JSON.parse(await fs.readFile(scratch + '/' + name, 'utf8'));
let cut;
if (unified) {
  cut = joined(await load('recording.json'), await load('recording-mobile.json'));
} else {
  const renderOnly = process.argv.some(arg => arg === '--render' || arg.startsWith('--stills='));
  // --stills=12,30.5 composes only those output times, to check captions without a full render.
  const file = mobile ? 'recording-mobile.json' : 'recording.json';
  const recording = renderOnly ? await load(file) : await record();
  if (!renderOnly) await fs.writeFile(scratch + '/' + file, JSON.stringify(recording, null, 1));
  console.log('frames', recording.frames.length, 'duration', (recording.endedAt - recording.startedAt).toFixed(1) + 's');
  console.log(recording.problems.length ? 'PAGE PROBLEMS:\n' + recording.problems.join('\n') : 'No page errors or warnings.');
  cut = single(recording, mobile);
}
if (stills) await compose(cut, stills); else await render(cut);
