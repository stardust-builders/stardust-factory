import {capacityTone, day, report} from './report.mjs';
import {STATIONS, estimateCost, formatCost, modelLabel, parseProof, stationOf, isErrored, taskAttention, mergeStatus, taskTextBlocks, taskLabel, findTaskByReference} from './board.mjs';
import {crane as makeCrane, smith} from './figures.mjs';
import {createProofViewer, proofLabel} from './proof-viewer.mjs';

const $ = id => document.getElementById(id);
const el = (tag, text = '', className = '') => {
  const node = document.createElement(tag);
  if (text !== '' && text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const ORDER = STATIONS.map(station => station.key);
const stationInfo = Object.fromEntries(STATIONS.map(station => [station.key, station]));
const palette = ['#b6a5ff', '#79cbb4', '#86a9ec', '#e7a979', '#df96c8', '#b6c083'];
const time = new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeStyle: 'short'});
const clock = new Intl.DateTimeFormat('en', {hour: '2-digit', minute: '2-digit', hour12: false});
const calendarDate = new Intl.DateTimeFormat('en', {month: 'short', day: 'numeric', timeZone: 'UTC'});
const compact = new Intl.NumberFormat('en', {notation: 'compact', maximumFractionDigits: 1});
const labelDate = date => calendarDate.format(new Date(date + 'T12:00:00Z'));
const desktop = matchMedia('(min-width: 1024px)');
const openProof = createProofViewer($('proof-viewer'));

// ---------- Local state that survives reloads ----------
function stored(storage, key, legacy, fallback, valid) {
  try {
    const value = JSON.parse(storage.getItem(key) || (legacy && storage.getItem(legacy)) || 'null');
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}
function save(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch {}
}
let pendingTasks = stored(localStorage, 'stardust-pending-intake', null, [], Array.isArray);
let pendingApprovals = stored(localStorage, 'stardust-pending-approvals', null, {},
  value => value && typeof value === 'object' && !Array.isArray(value));
const pendingComments = stored(sessionStorage, 'factory-pending-comments', null, {}, value => value && typeof value === 'object');
const savePendingTasks = () => save(localStorage, 'stardust-pending-intake', pendingTasks);
const savePendingApprovals = () => save(localStorage, 'stardust-pending-approvals', pendingApprovals);
const savePendingComments = () => save(sessionStorage, 'factory-pending-comments', pendingComments);

function pendingComment(task) {
  const entry = pendingComments[task.id];
  if (!entry) return null;
  if (task.conversation?.some(item => item.id === entry.id) || (task.review?.id || task.replyId) !== entry.reviewId ||
      Date.now() - Date.parse(entry.createdAt) > 7 * 86400000) {
    delete pendingComments[task.id];
    savePendingComments();
    return null;
  }
  return entry;
}

// ---------- View state ----------
const ui = {
  selected: null, column: 2, panel: true, side: 'after', cancelArmed: null,
  sound: localStorage.getItem('factory-sound') === 'on',
  tab: 'tokens', period: 'daily', velocityDate: null, project: 0,
  fresh: new Set(), flights: new Map(), previous: null, sheetKey: null, replying: false
};
let snapshot;
let tasks = [];
let linkedTask;
let boardOffset = 0;
const taskDetails = new Map();
const taskDetailVersion = task => JSON.stringify([task.updatedAt,task.review?.id,task.replyId]);

async function fetchTask(reference) {
  const url = new URL('/api/snapshot', location.origin);
  url.searchParams.set('task', reference);
  const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(12000)});
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Task details are temporarily unavailable.');
  return response.json();
}

function loadTaskDetails(task) {
  if (!snapshot?.taskDetails || !task.id || task.pending) return null;
  let cached = taskDetails.get(task.id);
  const version = taskDetailVersion(task);
  if (cached?.version === version) return cached;
  if (taskDetails.size >= 30) taskDetails.delete(taskDetails.keys().next().value);
  cached = {version};
  taskDetails.set(task.id, cached);
  fetchTask(task.id).then(detail => {
    cached.detail = detail;
    if (!detail) cached.error = true;
  }, () => { cached.error = true; }).finally(drawDetailViews);
  return cached;
}

// ---------- Snapshot → board ----------
const keyOf = task => task.id || task.pr || task.url || task.title;
const stageName = stage => ({review: 'Review', build: 'Build', inspect: 'Investigation'})[stage] || 'Work';

function completions() {
  const done = (snapshot.tasks || []).filter(task => task.completedAt);
  const recorded = new Set(done.map(task => task.pr));
  return [
    ...done,
    ...snapshot.prs.filter(pr => pr.merged && !recorded.has(pr.url))
      .map(pr => ({title: pr.title, project: pr.project, pr: pr.url, completedAt: pr.merged}))
  ].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
}

function latestRoute(identifier) {
  return identifier ? (snapshot.routes || []).find(route => route.ticket === identifier) : undefined;
}

function providerOf(task, route) {
  const provider = task.worker?.provider || route?.provider;
  if (provider === 'glm') return 'glm';
  if (provider) return provider === 'claudeAgent' || provider === 'claude' ? 'claude' : 'codex';
  if (task.platform) return {Codex: 'codex', GLM: 'glm'}[task.platform] || 'claude';
  if (route?.model) return /^claude/.test(route.model) ? 'claude' : /glm/i.test(route.model) ? 'glm' : 'codex';
  return null;
}

function costOf(task, route) {
  if (!task.runKey) return null;
  if (snapshot.taskCosts) return snapshot.taskCosts[task.runKey] ?? null;
  const events = snapshot.usage.filter(event => String(event.run || '').split('-')[0] === task.runKey);
  return estimateCost(events, route?.model);
}

function buildTasks() {
  const full = Array.isArray(snapshot.tasks);
  const published = full ? snapshot.tasks : snapshot.attention;
  const ids = new Set(published.map(task => task.id));
  const waiting = pendingTasks.filter(task => !ids.has(task.id));
  if (waiting.length !== pendingTasks.length) {
    pendingTasks = waiting;
    savePendingTasks();
  }
  let reconciled = false;
  const live = published.filter(task => !task.completedAt).map(task => {
    const feedback = pendingComment(task);
    if (feedback && (task.review?.id || task.replyId) === feedback.reviewId) {
      return {...task, commentPending: true};
    }
    const approval = pendingApprovals[task.id];
    if (!approval) return task;
    if (task.status === 'Awaiting Approval' && task.review?.id === approval.reviewId && !task.reviewQueued) {
      return {...task, reviewQueued: true, approvalPending: true};
    }
    delete pendingApprovals[task.id];
    reconciled = true;
    return task;
  });
  if (reconciled) savePendingApprovals();
  const today = Date.parse(day(new Date()));
  const recent = completions().filter(task => {
    const distance = (today - Date.parse(day(task.completedAt))) / 86400000;
    return distance >= 0 && distance < 7;
  });
  const visible = [...waiting, ...live, ...recent].filter(task => stationOf(task));
  const linked = taskAtAddress();
  if (linked && !visible.some(task => keyOf(task) === keyOf(linked))) {
    visible.push({...linked, linkedOnly: true});
  }
  return visible.map(task => {
    const station = stationOf(task) || 'done';
    const route = latestRoute(task.identifier);
    const cost = costOf(task, route);
    return {
      ...task, key: keyOf(task), station, route, errored: isErrored(task),
      provider: providerOf(task, route),
      model: route?.model,
      cost,
      costText: formatCost(cost, station === 'done'),
      stageLabel: route ? stageName(route.stage) + ' r' + route.round : '',
      reviewing: route?.stage === 'review',
      startedAt: route?.at ? Date.parse(route.at) : Date.parse(task.updatedAt || '') || null
    };
  });
}

/** Cards in a column. A card waiting for the crane stays in its old column, at its old position. */
function inStation(key) {
  const list = tasks.filter(task => !task.linkedOnly && task.station === key && ui.flights.get(task.key)?.phase !== 'wait');
  const waiting = [...ui.flights].filter(([, flight]) => flight.phase === 'wait' && flight.from === key).sort((a, b) => a[1].index - b[1].index);
  for (const [flightKey, flight] of waiting) {
    const task = tasks.find(item => item.key === flightKey && !item.linkedOnly);
    if (task) list.splice(Math.min(flight.index, list.length), 0, task);
  }
  return list;
}
const selectedTask = () => tasks.find(task => task.key === ui.selected);
const needs = () => tasks.filter(task => !task.linkedOnly && task.station === 'needs');

// ---------- Small helpers ----------
function minutesSince(at) {
  return at ? Math.max(0, Math.round((Date.now() - at) / 60000)) : null;
}
function duration(minutes) {
  if (minutes == null) return '';
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h' + (minutes % 60 ? ' ' + minutes % 60 + 'm' : '');
  return Math.floor(hours / 24) + 'd' + (hours % 24 ? ' ' + hours % 24 + 'h' : '');
}
function ago(iso) {
  const minutes = minutesSince(Date.parse(iso));
  if (minutes == null) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60 * 24) return duration(minutes) + ' ago';
  return labelDate(day(iso));
}
function link(text, url, host) {
  const anchor = el('a', text);
  if (typeof url === 'string' && url.startsWith('https://' + host + '/')) {
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  } else return null;
  return anchor;
}
function icon(provider, className = 'worker-icon') {
  const image = el('img', '', className);
  image.src = {claude: '/claude.svg', glm: '/glm.svg'}[provider] || '/codex.svg';
  image.alt = '';
  return image;
}
/** Neutral glyph for a queued task that no agent has picked up yet. */
const waitingIcon = className => el('span', '', 'waiting' + (className ? ' ' + className : ''));
const providerName = provider => ({claude: 'Claude', glm: 'GLM'})[provider] || 'Codex';
function workerLabel(task) {
  if (task.model) return modelLabel(task.model);
  return task.provider ? providerName(task.provider) : '';
}

/** Opens the live session: T3 Connect on phones, the runner Mac otherwise. */
function sessionUrl(task) {
  const worker = task.worker;
  if (task.status !== 'In Progress' || !worker || !['codex', 'claudeAgent', 'glm'].includes(worker.provider) ||
      !/^http:\/\/127\.0\.0\.1:438[78]\/[A-Za-z0-9_-]+\/[A-Za-z0-9_:-]+$/.test(worker.sessionUrl)) return null;
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const mobile = ios || /Android/i.test(navigator.userAgent);
  const path = new URL(worker.sessionUrl).pathname;
  return {href: mobile ? new URL((ios ? '/threads' : '') + path, 'https://app.t3.codes').href : worker.sessionUrl, mobile};
}

let audio;
function blip(kind) {
  if (!ui.sound) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    const [start, end] = {move: [520, 780], approve: [660, 990], add: [400, 800]}[kind] || [600, 600];
    oscillator.type = 'triangle';
    oscillator.frequency.setValueAtTime(start, audio.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(end, audio.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.25);
    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.26);
  } catch {}
}

let toastTimer;
function toast(text) {
  const node = $('action-status');
  node.textContent = text;
  node.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('on'), 2200);
}

// ---------- Header ----------
function drawHeader() {
  const count = key => tasks.filter(task => !task.linkedOnly && task.station === key).length;
  const chips = [
    {text: count('needs') + ' need you', key: 'J', color: 'var(--amber)', hot: count('needs') > 0, go: () => needNav(1)},
    {text: count('building') + ' building', key: '2', color: 'var(--violet)', go: () => jump(1)}
  ];
  $('chips').replaceChildren(...chips.map(chip => {
    const button = el('button', '', 'chip' + (chip.hot ? ' hot' : ''));
    button.type = 'button';
    const dot = el('i');
    dot.style.setProperty('--c', chip.color);
    button.append(dot, chip.text, el('kbd', chip.key));
    button.onclick = chip.go;
    return button;
  }));
  $('lamps').replaceChildren(...STATIONS.map(station => {
    const lamp = el('div', '', count(station.key) ? '' : 'zero');
    lamp.style.setProperty('--c', station.color);
    lamp.append(el('b', String(count(station.key))), el('i'), el('span', station.label));
    return lamp;
  }));
  $('sound').firstChild.textContent = ui.sound ? '♪ On ' : '♪ Off ';
  $('sound').setAttribute('aria-pressed', String(ui.sound));
  $('panel-open').hidden = ui.panel;
  $('room').classList.toggle('closed', !ui.panel);
}

// ---------- Board ----------
function tagOf(task) {
  if (task.errored) return ['ERROR', 'error'];
  switch (task.station) {
    case 'needs': return [task.status === 'Needs Input' ? 'NEEDS INPUT' : 'APPROVAL NEEDED', 'needs'];
    case 'merging': return [mergeStatus(task).toUpperCase(), task.mergeWait === 'failed' ? 'error' : 'merging'];
    case 'done': return [ago(task.completedAt), ''];
    case 'queued': if (task.runnerRetrying) return ['RETRYING', 'paused'];
      return task.waitingForCapacity ? ['WAITING', ''] : task.pending ? ['QUEUED', ''] : ['', ''];
    case 'building': if (task.runnerRetrying) return ['RETRYING', 'paused'];
      return task.waitingForCapacity ? ['PAUSED', 'paused'] : task.commentPending ? ['CHANGES SENT', 'paused'] : ['', ''];
  }
  return ['', ''];
}

function subOf(task) {
  if (task.errored) return taskAttention(task);
  if (task.station === 'done') return [task.project, task.pr && 'PR #' + task.pr.split('/').pop()].filter(Boolean).join(' · ');
  if (task.station === 'queued' && task.pending) return Date.now() - task.queuedAt > 60000 ? 'Still waiting for the runner' : task.project;
  return task.project;
}

function card(task, index) {
  const button = el('button', '', 'card ' + task.station + (task.errored ? ' errored' : ''));
  button.type = 'button';
  button.dataset.key = task.key;
  if (task.key === ui.selected) button.classList.add('selected');
  if (ui.flights.get(task.key)?.phase === 'carry') button.classList.add('lifted');
  if (ui.fresh.has(task.key)) button.classList.add('landing');
  const top = el('div', '', 'card-top');
  top.append(el('span', taskLabel(task), 'card-id'));
  if (task.station !== 'building' && task.costText) top.append(el('span', task.costText, 'card-cost'));
  if (task.provider) top.append(icon(task.provider));
  else if (task.station === 'queued') top.append(waitingIcon());
  button.append(top);
  const [tag, tone] = tagOf(task);
  if (tag) button.append(el('span', tag, 'tag ' + tone));
  button.append(el('div', task.title, 'card-title'));
  if (task.station === 'building') {
    const foot = el('div', '', 'card-build');
    const info = el('div');
    const elapsed = duration(minutesSince(task.startedAt));
    info.append(el('span', task.runnerRetrying ? 'Factory will retry automatically' : [task.stageLabel, elapsed].filter(Boolean).join(' · ') || 'Running'));
    if (task.costText || task.waitingForCapacity) {
      info.append(el('span', (task.waitingForCapacity ? 'paused · ' : '') + (task.costText || ''), 'cost' + (task.waitingForCapacity ? ' paused' : '')));
    }
    foot.append(smith(task.provider || 'codex', 32, {sleep: Boolean(task.waitingForCapacity), delay: index * 0.37, review: task.reviewing}), info);
    button.append(foot);
  } else {
    const sub = subOf(task);
    if (sub) button.append(el('div', sub, 'card-sub'));
  }
  button.setAttribute('aria-label', [taskLabel(task), task.title, stationInfo[task.station].label, tag].filter(Boolean).join(', '));
  button.onclick = () => {
    writeTaskReference(task);
    select(task.key);
    ui.panel = true;
    drawAll();
    openTaskPopup(true);
  };
  return button;
}

function cursorColumn() {
  const task = selectedTask();
  return task ? ORDER.indexOf(task.station) : ui.column;
}

function drawColumns() {
  const cursor = cursorColumn();
  const columns = $('columns');
  const board = columns.closest('.board');
  const scrollLeft = board.scrollLeft;
  const previousKey = columns.querySelector('.card.selected')?.dataset.key ?? null;
  const sameSelection = previousKey === ui.selected && columns.children[cursor]?.classList.contains('cursor');
  columns.replaceChildren(...STATIONS.map((station, i) => {
    const list = inStation(station.key);
    const column = el('section', '', 'column' + (station.key === 'needs' && list.length ? ' hot' : '') + (i === cursor ? ' cursor' : ''));
    column.style.setProperty('--c', station.color);
    column.setAttribute('aria-label', station.label + ', ' + list.length);
    const head = el('div', '', 'column-head');
    head.append(el('i'), el('strong', station.label), el('kbd', String(i + 1)), el('b', String(list.length)));
    const cards = el('div', '', 'cards');
    cards.append(...list.map(card));
    if (!list.length) cards.append(el('p', station.key === 'done' ? 'Nothing shipped this week' : 'Empty', 'empty'));
    column.append(head, cards);
    return column;
  }));
  (columns.querySelector('.card.selected') || columns.querySelector('.column.cursor'))
    ?.scrollIntoView({block: 'nearest', inline: 'nearest'});
  if (sameSelection) board.scrollLeft = scrollLeft;
}
// ---------- Task detail (desktop panel and phone sheet) ----------
const modes = {needs: 'Review', building: 'Building', queued: 'Queued', merging: 'Merging', done: 'Done'};

function requestOf(task) {
  const entries = task.conversation || [];
  if (entries[0] && entries[0].id === task.id) return {request: entries[0], rest: entries.slice(1)};
  const body = task.review?.requirement || task.description;
  return {request: body ? {author: 'You', body, createdAt: task.createdAt} : null, rest: entries};
}

function proofEntries(proof) {
  return [
    ...proof.before.map(block => ({block, side: 'Before'})),
    ...proof.after.map(block => ({block, side: 'After'}))
  ];
}

function proofNodes(entries, visible = entries) {
  const media = entries.filter(({block}) => block.kind !== 'text');
  const nodes = visible.map(entry => {
    const {block} = entry;
    if (block.kind === 'text') return el('p', block.text);
    const caption = proofLabel(block);
    const button = el('button', '', 'proof-tile');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    const preview = el('span', '', 'proof-preview');
    if (block.kind === 'image' || block.kind === 'diagram') {
      const image = el('img');
      image.src = block.src;
      image.alt = '';
      image.loading = 'lazy';
      image.referrerPolicy = 'no-referrer';
      preview.append(image);
    } else {
      preview.textContent = block.kind === 'video' ? '▶ Video' : 'Attachment';
    }
    button.append(preview, el('span', caption, 'proof-caption'));
    button.onclick = () => openProof(media, entry);
    return button;
  });
  if (!visible.some(({block}) => block.kind !== 'text')) return nodes;
  const grid = el('div', '', 'proof-grid');
  grid.append(...nodes);
  return [grid];
}

// ---------- Review stage: the proof, large, with notes pinned on it ----------
// Notes pinned on proof images, per review round, until they are sent with the requested changes.
const drafts = new Map();
const draftOf = task => {
  const id = task?.review?.id;
  if (!id) return {pins: []};
  if (!drafts.has(id)) drafts.set(id, {pins: []});
  return drafts.get(id);
};
const pinnable = block => block.kind === 'image' || block.kind === 'diagram';
const pinsOf = task => canReview(task) ? draftOf(task).pins : [];

function reviewMedia(task) {
  if (!task?.review) return [];
  return proofEntries(parseProof(task.review.proof, task.review.summary)).filter(({block}) => block.kind !== 'text');
}

/** The proof on show. A newly opened review starts on its first After proof. */
function pickFor(task, media) {
  if (ui.pickFor !== task.key) {
    ui.pickFor = task.key;
    ui.pick = Math.max(0, media.findIndex(entry => entry.side === 'After'));
    ui.pinMode = false;
    ui.pinDraft = null;
  }
  return Math.max(0, Math.min(ui.pick, media.length - 1));
}

function showProof(task, index) {
  pickFor(task, reviewMedia(task));
  ui.pick = index;
  ui.pinDraft = null;
  drawDetailViews();
}

/** B: the matching proof on the other side. */
function flipSide(task) {
  const media = reviewMedia(task);
  if (!media.length) return;
  const current = media[pickFor(task, media)];
  const same = media.filter(entry => entry.side === current.side);
  const other = media.filter(entry => entry.side !== current.side);
  if (other.length) showProof(task, media.indexOf(other[Math.min(same.indexOf(current), other.length - 1)]));
}

function stepProof(task, offset) {
  const media = reviewMedia(task);
  const index = pickFor(task, media) + offset;
  if (index >= 0 && index < media.length) showProof(task, index);
}

function togglePins(task, on = !ui.pinMode) {
  if (!canReview(task)) return;
  pickFor(task, reviewMedia(task));
  ui.pinMode = on;
  ui.pinDraft = null;
  drawDetailViews();
}

function removePin(task, pin) {
  const draft = draftOf(task);
  draft.pins = draft.pins.filter(item => item !== pin);
  drawDetailViews();
}

/** The requested changes as one message: what was typed, then each pinned note with where it sits on which proof. */
function changesNote(task, typed) {
  const where = (x, y) => (y < 34 ? 'top' : y < 67 ? 'middle' : 'bottom') + ' ' + (x < 34 ? 'left' : x < 67 ? 'center' : 'right');
  const pins = pinsOf(task).map((pin, i) => (i + 1) + '. ' + pin.text + '\n   Pinned on the ' + pin.side.toLowerCase() + ' proof "' + pin.label +
    '", ' + where(pin.x, pin.y) + ' (' + Math.round(pin.x) + '% from left, ' + Math.round(pin.y) + '% from top).');
  return [typed, ...pins].filter(Boolean).join('\n\n');
}

function pinMark(number, pin, fresh) {
  const mark = el('span', String(number), 'pin' + (fresh ? ' fresh' : ''));
  mark.style.left = pin.x + '%';
  mark.style.top = pin.y + '%';
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

function pinForm(task, entry, spot, number) {
  const form = el('form', '', 'pin-pop');
  form.style.left = 'clamp(0px, calc(' + spot.x + '% - 140px), calc(100% - min(280px, 100%)))';
  if (spot.y < 62) form.style.top = 'calc(' + spot.y + '% + 14px)';
  else form.style.bottom = 'calc(' + (100 - spot.y) + '% + 34px)';
  const field = el('textarea');
  field.rows = 2;
  field.maxLength = 1000;
  field.placeholder = 'What should change here?';
  field.setAttribute('aria-label', 'Note ' + number);
  const row = el('div', '', 'pin-pop-actions');
  const cancel = el('button', 'Cancel', 'btn ghost');
  cancel.type = 'button';
  const add = el('button', 'Add note', 'btn primary');
  add.type = 'submit';
  row.append(cancel, add);
  form.append(field, row);
  const close = () => { ui.pinDraft = null; drawDetailViews(); };
  cancel.onclick = close;
  form.onclick = event => event.stopPropagation();
  form.onsubmit = event => {
    event.preventDefault();
    const text = field.value.trim();
    if (!text) return field.focus();
    draftOf(task).pins.push({src: entry.block.src, side: entry.side, label: proofLabel(entry.block), x: spot.x, y: spot.y, text});
    ui.pinDraft = null;
    drawDetailViews();
  };
  field.onkeydown = event => {
    // The field leaves the page on submit, so keep these keys from reaching the page's shortcuts.
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); form.requestSubmit(); }
  };
  requestAnimationFrame(() => field.focus({preventScroll: true}));
  return form;
}

function stageMedia(block, label) {
  if (pinnable(block)) {
    const image = el('img', '', 'stage-media');
    image.src = block.src;
    image.alt = label;
    image.referrerPolicy = 'no-referrer';
    image.draggable = false;
    return image;
  }
  if (block.kind === 'video') {
    const video = el('video', '', 'stage-media');
    video.src = block.src;
    video.muted = video.loop = video.autoplay = video.controls = video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', label);
    return video;
  }
  return el('span', label, 'stage-media file');
}

/** Draws the proof stage into host. Returns false when the task has no proof media. Unchanged stages are left alone, so videos keep playing. */
function drawStage(task, host) {
  const media = reviewMedia(task);
  if (!media.length) {
    host.replaceChildren();
    host.dataset.sig = '';
    return false;
  }
  const index = pickFor(task, media);
  const entry = media[index];
  const {block} = entry;
  const label = proofLabel(block);
  const reviewing = canReview(task);
  const pinning = reviewing && ui.pinMode && pinnable(block);
  const all = pinsOf(task);
  const sig = JSON.stringify([task.key, task.review.id, index, block.src, media.length, pinning, ui.pinDraft, all, reviewing, desktop.matches]);
  if (host.dataset.sig === sig) return true;
  const kept = host.querySelector('.stage-media');
  const mediaNode = kept?.dataset.src === block.src ? kept : stageMedia(block, label);
  mediaNode.dataset.src = block.src;

  const root = el('div', '', 'stage' + (pinning ? ' pinning' : ''));
  const top = el('div', '', 'stage-top');
  const left = el('div', '', 'stage-left');
  if (media.some(item => item.side === 'Before')) {
    const sides = el('div', '', 'stage-sides');
    sides.setAttribute('role', 'group');
    sides.setAttribute('aria-label', 'Proof side');
    for (const side of ['Before', 'After']) {
      const button = el('button', side);
      button.type = 'button';
      button.dataset.side = side.toLowerCase();
      button.setAttribute('aria-pressed', String(entry.side === side));
      button.onclick = () => { if (entry.side !== side) flipSide(task); };
      sides.append(button);
    }
    left.append(sides, el('kbd', 'B', 'desktop-only'));
  }
  left.append(el('span', label, 'stage-label'));
  const right = el('div', '', 'stage-right');
  if (reviewing && pinnable(block)) {
    const pin = el('button', pinning ? (desktop.matches ? 'Click the proof to pin a note' : 'Tap the proof to pin a note') : '✎ Comment', 'stage-tool' + (pinning ? ' on' : ''));
    pin.type = 'button';
    pin.setAttribute('aria-pressed', String(pinning));
    pin.append(el('kbd', 'C', 'desktop-only'));
    pin.onclick = () => togglePins(task);
    right.append(pin);
  }
  const zoom = el('button', '⤢', 'stage-tool square');
  zoom.type = 'button';
  zoom.setAttribute('aria-label', 'Open ' + label + ' full screen');
  zoom.onclick = () => openProof(media, entry);
  right.append(zoom);
  top.append(left, right);

  const canvas = el('div', '', 'stage-canvas');
  const fit = el('div', '', 'stage-fit');
  const shot = el('div', '', 'stage-shot');
  shot.append(mediaNode);
  for (const pin of all) if (pin.src === block.src) shot.append(pinMark(all.indexOf(pin) + 1, pin));
  if (pinning && ui.pinDraft?.src === block.src) shot.append(pinMark(all.length + 1, ui.pinDraft, true), pinForm(task, entry, ui.pinDraft, all.length + 1));
  if (block.kind !== 'video') {
    shot.classList.add('clickable');
    shot.onclick = event => {
      if (!pinning) return openProof(media, entry);
      const box = mediaNode.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const x = Math.max(0, Math.min(100, (event.clientX - box.left) / box.width * 100));
      const y = Math.max(0, Math.min(100, (event.clientY - box.top) / box.height * 100));
      ui.pinDraft = {src: block.src, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10};
      drawDetailViews();
    };
  }
  fit.append(shot);
  canvas.append(fit);
  // Swipe between proofs on touch screens.
  let touch;
  canvas.addEventListener('touchstart', event => { touch = event.touches.length === 1 ? event.touches[0] : null; }, {passive: true});
  canvas.addEventListener('touchend', event => {
    const end = event.changedTouches[0];
    if (!touch || !end) return;
    const dx = end.clientX - touch.clientX, dy = end.clientY - touch.clientY;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) stepProof(task, dx < 0 ? 1 : -1);
    touch = null;
  });
  root.append(top, canvas);

  if (media.length > 1) {
    const strip = el('div', '', 'stage-strip');
    media.forEach((item, i) => {
      const thumb = el('button', '', 'stage-thumb');
      thumb.type = 'button';
      thumb.setAttribute('aria-pressed', String(i === index));
      thumb.setAttribute('aria-label', item.side + ': ' + proofLabel(item.block));
      const frame = el('span', '', 'thumb-frame');
      if (pinnable(item.block)) {
        const image = el('img');
        image.src = item.block.src;
        image.alt = '';
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        frame.append(image);
      } else frame.append(el('span', item.block.kind === 'video' ? '▶' : 'File', 'thumb-icon'));
      const count = all.filter(pin => pin.src === item.block.src).length;
      if (count) frame.append(el('b', String(count), 'thumb-pins'));
      thumb.append(frame, el('span', item.side, 'thumb-label'));
      thumb.onclick = () => showProof(task, i);
      strip.append(thumb);
    });
    strip.append(el('span', (index + 1) + ' / ' + media.length, 'stage-count'));
    root.append(strip);
  }
  host.replaceChildren(root);
  host.dataset.sig = sig;
  // Keep a playing video going: re-inserting it can pause it.
  if (mediaNode === kept && mediaNode.tagName === 'VIDEO' && mediaNode.paused) mediaNode.play?.().catch(() => {});
  return true;
}

/** Pinned notes, listed where the changes are written. */
function pinList(task) {
  const pins = pinsOf(task);
  const media = reviewMedia(task);
  return pins.map((pin, i) => {
    const item = el('li', '', 'pin-note');
    const go = el('button', '', 'pin-note-go');
    go.type = 'button';
    go.append(el('span', String(i + 1), 'pin-badge'));
    const text = el('span');
    text.append(el('span', pin.text), el('small', pin.side + ' · ' + pin.label));
    go.append(text);
    go.onclick = () => {
      const index = media.findIndex(entry => entry.block.src === pin.src);
      if (index >= 0) showProof(task, index);
    };
    const remove = el('button', '×', 'pin-remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove note ' + (i + 1));
    remove.onclick = () => removePin(task, pin);
    item.append(go, remove);
    return item;
  });
}

function message(entry) {
  const item = el('li', '', entry.author === 'You' ? 'you' : '');
  if (entry.pending) item.classList.add('fresh');
  const head = el('header');
  head.append(el('strong', entry.author), el('small', entry.createdAt ? time.format(new Date(entry.createdAt)) : ''));
  if (entry.pending) head.append(el('small', 'Queued'));
  item.append(head);
  const oldError = entry.body.match(/^(?:\*\*Factory\*\* · )?(?:Runner|(?:codex|claudeAgent) (?:build|review)) needs attention\./i);
  const proof = parseProof(oldError ? 'Factory logged a failure in an earlier attempt.' : entry.body);
  if (proof.summary) item.append(el('p', proof.summary));
  item.append(...proofNodes(proofEntries(proof)));
  return item;
}

const capacityRequests = new Map();
const capacityProvider = provider => ({codex: 'Codex', claudeAgent: 'Claude Code', glm: 'GLM'})[provider];

function capacityDetails(task) {
  const wait = task.capacityWait;
  const box = el('div', '', 'request capacity-detail');
  const stage = wait.stage ? stageName(wait.stage) : 'Work';
  const provider = capacityProvider(wait.provider);
  const window = wait.windows?.join(' and ');
  const reason = {
    headroom: provider && window ? provider + ' needs more room in ' + window + '.' : 'This stage needs more subscription headroom.',
    limit: provider ? provider + ' reached its usage limit.' : 'The provider reached its usage limit.',
    readings_or_active: 'Waiting for capacity readings or other work to finish.',
    capacity: 'Waiting for a provider with available quota.'
  }[wait.reason];
  box.append(el('strong', stage + ' waiting for capacity'));
  if (reason) box.append(el('p', reason));
  const retry = wait.retryAt && new Date(wait.retryAt * 1000);
  if (retry && Number.isFinite(retry.getTime())) {
    const label = retry > new Date() ? 'Next expected check ' + time.format(retry) + '.' : 'The runner will recheck when it is next online.';
    box.append(el('p', label, 'quiet'));
  }
  const attempt = capacityRequests.get(wait.id);
  if (wait.overrideQueued || attempt?.queued) {
    box.append(el('p', 'Run now requested. Waiting for the runner.', 'quiet'));
  } else if (wait.canOverride) {
    const button = el('button', 'Run now');
    button.type = 'button';
    button.disabled = Boolean(attempt?.sending);
    button.onclick = async () => {
      const request = capacityRequests.get(wait.id) || {id: crypto.randomUUID()};
      if (request.sending || request.queued) return;
      capacityRequests.set(wait.id, request);
      request.sending = button.disabled = true;
      try {
        await submitCommand({id: request.id, action: 'run-now', taskId: task.id, capacityId: wait.id});
        request.queued = true;
        toast('Run now queued for ' + taskLabel(task));
        void refresh();
      } catch (error) {
        toast(error.message);
      } finally {
        request.sending = false;
        drawDetailViews();
      }
    };
    box.append(button);
  }
  return box;
}

const sameText = (a, b) => String(a || '').trim().replace(/[.!\s]+$/, '').toLowerCase() === String(b || '').trim().replace(/[.!\s]+$/, '').toLowerCase();

/** The task's facts and links, last and small: who built it, tokens, cost, the code, the session and a link to the task. */
function detailFoot(task) {
  const foot = el('div', '', 'detail-foot');
  const tokens = Number.isFinite(task.tokens) ? compact.format(task.tokens) + ' tokens' : '';
  const cost = task.costText ? task.costText + (['needs', 'merging', 'queued'].includes(task.station) ? ' est.' : '') : '';
  const facts = [workerLabel(task), tokens, cost].filter(Boolean).join(' · ');
  if (facts) foot.append(el('span', facts, 'foot-facts'));
  const pr = link('Code ↗', task.pr, 'github.com');
  if (pr) {
    pr.setAttribute('aria-label', 'Open the pull request on GitHub');
    foot.append(pr);
  }
  const session = sessionUrl(task);
  if (session && task.station !== 'building') {
    const anchor = el('a', 'Session ↗');
    anchor.href = session.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    foot.append(anchor);
  }
  const reference = referenceForTask(task);
  if (reference) {
    const url = new URL('/', location.origin);
    url.searchParams.set('task', reference);
    const copy = el('button', 'Copy link', 'foot-link');
    copy.type = 'button';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url.href);
        toast('Task link copied');
      } catch {
        toast('Copy the task link from the address bar');
      }
    };
    foot.append(copy);
  }
  return foot.childElementCount ? foot : null;
}

/** Your request, in the conversation. Left out when it only repeats the title. */
function requestItem(task, request) {
  const blocks = taskTextBlocks(request.body);
  if (blocks.every(block => block.kind === 'text') && sameText(blocks.map(block => block.text).join(' '), task.title)) return null;
  const item = el('li', '', 'you');
  const head = el('header');
  head.append(el('strong', 'You'), el('small', request.createdAt ? time.format(new Date(request.createdAt)) : ''));
  item.append(head, ...proofNodes(blocks.map(block => ({block}))));
  return item;
}

/**
 * The task, top to bottom: title, what changed, status, conversation, then facts and links.
 * staged: the proof is drawn large beside or above this, so it is left out here.
 */
function detail(task, {staged = false} = {}) {
  const cached = loadTaskDetails(task);
  if (cached?.detail) task = {...task, conversation: cached.detail.conversation,
    review:task.review && {...(cached.detail.review?.id===task.review.id?cached.detail.review:{}),...task.review}};
  const nodes = [];
  const head = el('div', '', 'detail-head');
  head.append(el('div', [taskLabel(task), task.project].filter(Boolean).join(' · '), 'meta-line'), el('h2', task.title, 'detail-title'));
  nodes.push(head);
  const triage = task.triage;
  if (triage && ['queued','building','needs'].includes(task.station) && !task.review) {
    const effort = triage.effort ? triage.effort + ' effort' : 'effort unknown';
    const tier = {routine: 'standard model', complex: 'stronger model', sensitive: 'stronger model for sensitive work'}[triage.tier];
    const summary = [triage.mode === 'shadow' ? 'Triage preview' : stageName(triage.stage) + ' estimate', effort, tier].filter(Boolean);
    nodes.push(el('p', summary.join(' · '), 'quiet'));
  }
  if (task.capacityWait) nodes.push(capacityDetails(task));
  if (task.review) {
    const proof = parseProof(task.review.proof, task.review.summary);
    const notes = [...proof.before, ...proof.after].filter(block => block.kind === 'text');
    if (proof.summary || notes.length) {
      const changed = el('section', '', 'changed');
      changed.append(el('div', 'WHAT CHANGED', 'label'));
      if (proof.summary) changed.append(el('p', proof.summary, 'summary'));
      changed.append(...notes.map(block => el('p', block.text, 'summary quiet')));
      nodes.push(changed);
    }
    if (task.station === 'needs' && task.commentPending) nodes.push(el('p', 'Changes requested. Waiting for the runner to pick them up.', 'quiet'));
    const media = reviewMedia(task);
    if (!staged && media.length) {
      // The docked sidebar shows a preview; the review opens with the proof full size.
      const index = pickFor(task, media);
      const peek = el('button', '', 'proof-peek');
      peek.type = 'button';
      const frame = el('span', '', 'proof-peek-frame');
      const shown = media.find(entry => pinnable(entry.block) && entry.side === media[index].side) || media.find(entry => pinnable(entry.block));
      if (shown) {
        const image = el('img');
        image.src = shown.block.src;
        image.alt = '';
        image.referrerPolicy = 'no-referrer';
        frame.append(image);
      } else frame.append(el('span', '▶', 'thumb-icon'));
      const text = el('span', '', 'proof-peek-text');
      text.append(el('strong', media.length === 1 ? '1 proof' : media.length + ' proofs'), el('small', 'Open review ⤢'));
      peek.append(frame, text);
      peek.onclick = () => openTaskPopup();
      nodes.push(peek);
    }
  }
  if (task.station === 'building' && !task.errored && (task.worker || !task.capacityWait)) {
    const worker = el('div', '', 'worker-card');
    const info = el('div');
    const elapsed = duration(minutesSince(task.startedAt)) || 'now';
    info.append(el('strong', workerLabel(task) || 'Builder'),
      el('span', [task.stageLabel, 'running ' + elapsed].filter(Boolean).join(' · '), 'desktop-only'),
      el('span', [task.stageLabel, elapsed].filter(Boolean).join(' · '), 'mobile-only'));
    if (task.costText) info.append(el('b', (task.waitingForCapacity ? 'Paused · ' : '') + task.costText, 'worker-cost mobile-only' + (task.waitingForCapacity ? ' warn' : '')));
    if (task.runnerRetrying) nodes.push(el('p', 'Factory hit a temporary error and will retry automatically.', 'quiet'));
    if (task.waitingForCapacity && !task.capacityWait) info.append(el('span', 'Paused until the provider has capacity', 'warn desktop-only'));
    else if (task.commentPending) info.append(el('span', 'Your changes are queued for this round', 'warn'));
    worker.append(smith(task.provider || 'codex', 72, {sleep: Boolean(task.waitingForCapacity), review: task.reviewing}), info);
    nodes.push(worker);
    const session = sessionUrl(task);
    if (session) {
      const take = el('a', 'Take control · open session ↗ ', 'take-control');
      take.href = session.href;
      take.target = '_blank';
      take.rel = 'noopener noreferrer';
      take.append(el('kbd', 'O'));
      take.dataset.session = '';
      nodes.push(take);
    }
  } else if (task.errored) {
    nodes.push(el('p', taskAttention(task), 'error-note'));
    if (task.replyId) nodes.push(el('p', 'Reply with any context the runner needs to retry.', 'quiet'));
  } else if (task.station === 'queued' && (!task.capacityWait || task.runnerRetrying)) {
    nodes.push(el('p', task.runnerRetrying ? 'Factory hit a temporary error and will retry automatically.' :
      task.waitingForCapacity ? 'Waiting for capacity. The router assigns a builder when one is free.' :
      task.pending ? 'Queued. The runner picks this up automatically.' : 'Queued. The router assigns a builder when one has capacity.', 'quiet'));
  } else if (task.station === 'merging') {
    const descriptions = {
      'Approval queued': 'Your approval is queued for the runner.',
      'Retrying': 'Your approval is recorded. Factory will retry automatically.',
      'Checks failed': 'Open the code to see which checks failed. Factory will continue when the checks pass.',
      'Waiting for checks': 'Your approval is recorded. Factory is waiting for GitHub checks.',
      'Merging': 'The checks passed. Factory is merging the approved revision.'
    };
    nodes.push(el('p', descriptions[mergeStatus(task)], 'quiet'));
    if (canWithdraw(task)) {
      const withdraw = el('button', 'Withdraw approval', 'btn');
      withdraw.type = 'button';
      withdraw.onclick = () => review(task, 'withdraw', '');
      nodes.push(withdraw);
    }
  } else if (task.station === 'done' && task.completedAt) {
    nodes.push(el('p', 'Merged ' + ago(task.completedAt) + (task.platform ? ' · built with ' + task.platform : ''), 'quiet'));
  }
  if (cached && !cached.detail) {
    if (cached.error) {
      const retry = el('button', 'Retry task details', 'btn');
      retry.type = 'button';
      retry.onclick = () => { taskDetails.delete(task.id); drawDetailViews(); };
      nodes.push(retry);
    } else nodes.push(el('p', 'Loading task details…', 'quiet'));
  }
  const {request, rest} = requestOf(task);
  const feed = rest.filter(entry => entry.body !== task.review?.proof);
  const pending = pendingComment(task);
  if (pending) feed.push({...pending, pending: true});
  const first = request && requestItem(task, request);
  if (first || feed.length) {
    const list = el('ol', '', 'feed');
    list.setAttribute('aria-label', 'Conversation');
    if (first) list.append(first);
    list.append(...feed.map(message));
    nodes.push(el('div', 'CONVERSATION', 'label'), list);
  }
  const foot = detailFoot(task);
  if (foot) nodes.push(foot);
  return nodes;
}

// Review ids this tab already acted on, so a cancel cannot be sent twice while the runner catches up.
const sentReviews = new Set();
// Unsent reply drafts in the phone sheet, kept per task so switching cards or closing the sheet never loses them.
const sheetDrafts = new Map();
const canReview = task => task?.station === 'needs' && task.review && !task.reviewQueued && !task.commentPending &&
  task.status === 'Awaiting Approval' && !sentReviews.has(task.review.id);
const canWithdraw = task => task?.station === 'merging' && task.canWithdraw && task.review?.id;
const canReply = task => task?.replyId && (task.errored || task.status === 'Needs Input') &&
  !task.commentPending && !sentReviews.has(task.replyId);

let panelKey;
function drawPanel() {
  const task = selectedTask();
  const popup = $('task-popup');
  $('panel-expand').hidden = !task && !popup.open;
  const color = task ? stationInfo[task.station].color : 'var(--faint)';
  $('panel-dot').style.setProperty('--c', color);
  $('panel-dot').classList.toggle('pulse', task?.station === 'needs');
  $('panel-mode').textContent = task?.status === 'Needs Input' ? 'Needs input' : task ? (task.linkedOnly ? task.status : modes[task.station]) : 'Nothing selected';
  const list = needs();
  $('panel-pos').textContent = task?.station === 'needs' ? (list.indexOf(task) + 1) + ' of ' + list.length : '';
  // In the popup, a task with proof opens as a review: the proof fills the screen and the task sits in the sidebar.
  const staged = Boolean(popup.open && task && drawStage(task, $('review-stage')));
  if (!staged) drawStage(null, $('review-stage'));
  popup.classList.toggle('staged', staged);
  const body = $('panel-body');
  const scroll = task?.key === panelKey ? body.scrollTop : 0;
  if (task) body.replaceChildren(...detail(task, {staged}));
  else body.replaceChildren(el('p', snapshot?.synced ? (taskReference() ? 'This task is unavailable.' : 'Pick a card with the arrow keys or click one.') : 'Waiting for the first runner sync.', 'quiet'));
  body.scrollTop = scroll;
  if (task?.key !== panelKey) {
    $('note').value = '';
    $('review-error').textContent = '';
    ui.cancelArmed = null;
  }
  panelKey = task?.key;
  const composer = $('composer');
  composer.hidden = !(canReview(task) || canReply(task));
  $('pin-notes').replaceChildren(...pinList(task));
  drawComposer();
}

/** One clear next step: Approve & merge, until notes are written; then Send changes. */
function drawComposer() {
  const task = selectedTask();
  const replying = canReply(task);
  const composer = $('composer');
  const approve = composer.querySelector('[value="approve"]');
  const comment = composer.querySelector('[value="comment"]');
  const notes = pinsOf(task).length + ($('note').value.trim() ? 1 : 0);
  const changes = !replying && notes > 0;
  comment.hidden = !replying && !changes;
  comment.classList.toggle('primary', Boolean(replying || changes));
  comment.firstChild.textContent = replying ? (task.errored ? 'Reply & retry ' : 'Send reply ') :
    notes === 1 ? 'Send 1 change ' : 'Send ' + notes + ' changes ';
  approve.hidden = Boolean(replying);
  approve.classList.toggle('primary', !changes);
  approve.firstChild.textContent = changes ? 'Approve anyway ' : 'Approve & merge ';
  approve.querySelector('kbd').hidden = changes;
  $('note').placeholder = replying ? 'What should the runner know?' : pinsOf(task).length ? 'Anything else?' :
    reviewMedia(task).some(entry => pinnable(entry.block)) ? 'Ask for changes, or press C to pin a note on the proof' : 'Ask for changes';
  const cancel = $('cancel');
  cancel.hidden = Boolean(replying);
  const armed = ui.cancelArmed === task?.key;
  cancel.classList.toggle('armed', armed);
  cancel.firstChild.textContent = armed ? 'Press X again to cancel ' : 'Cancel task ';
}
// ---------- Capacity ----------
const toneColor = {healthy: 'var(--teal)', watch: 'var(--amber)', critical: 'var(--red)', neutral: 'var(--quiet)'};
const windowLabels = {'300 min': '5-hour', '10080 min': 'Weekly', 'five hour': '5-hour', 'seven day': 'Weekly'};
const baseProviders = [['codex', 'Codex'], ['claude', 'Claude Code']];
/** Codex and Claude Code always; GLM once the runner reports its balance. */
const activeProviders = () => snapshot?.limits?.glm ? [...baseProviders, ['glm', 'GLM']] : baseProviders;
const money = dollars => '$' + dollars.toFixed(2);

/** The GLM lane is pay-per-use: its gauge is the OpenRouter balance, not a usage window. */
function glmCapacity(record) {
  const credit = record?.credit;
  const observed = record?.at ? Date.parse(record.at) : NaN;
  const age = Number.isFinite(observed) ? (record.stale ? 'Last read ' : 'Read ') + (minutesSince(observed) ? duration(minutesSince(observed)) + ' ago' : 'just now') : '';
  if (!credit || !Number.isFinite(credit.left)) return {rows: [], status: 'No reading', warn: false, note: age};
  const left = credit.total > 0 ? Math.max(0, Math.min(100, Math.round(credit.left / credit.total * 100))) : null;
  const low = credit.left < 1;
  const tone = record.stale ? 'neutral' : low ? 'critical' : credit.left < 5 ? 'watch' : 'healthy';
  const today = Number.isFinite(record.today) ? money(record.today) + ' today' : '';
  return {
    rows: [{label: 'Credit', left, tone, color: toneColor[tone], text: money(credit.left) + ' left',
            detail: [credit.total > 0 ? 'of ' + money(credit.total) : '', today].filter(Boolean).join(' · ')}],
    status: low ? 'Low credit · paused' : 'Pay per use', warn: low,
    note: [age, today].filter(Boolean).join(' · ')
  };
}

function capacity(provider) {
  const record = snapshot?.limits?.[provider];
  if (provider === 'glm') return glmCapacity(record);
  const now = Date.now();
  const rows = (record?.windows || []).map(window => {
    const label = windowLabels[window.name] || window.name;
    const used = Number.isFinite(window.used) ? Math.max(0, Math.min(100, window.used)) : null;
    const reset = window.reset ? window.reset * 1000 : null;
    const minutes = reset ? (reset - now) / 60000 : Infinity;
    const tone = record.stale ? 'neutral' : capacityTone(used, minutes, label === '5-hour' ? 300 : 10080);
    const left = used === null ? null : 100 - (used === 100 ? 100 : Math.min(99, Math.round(used)));
    const resetText = !Number.isFinite(minutes) ? '' : minutes <= 0 ? 'Reset passed' : duration(Math.ceil(minutes));
    return {label, left, tone, color: toneColor[tone], resetText, exhausted: used >= 100 && minutes > 0};
  });
  const exhausted = rows.filter(row => row.exhausted);
  const status = exhausted.length ? (record.stale ? 'Last reported: ' : 'Limit reached: ') + exhausted.map(row => row.label).join(' and ') :
    record?.unmeasured ? 'Not tracked' : rows.length ? 'Available' : 'No reading';
  const observed = record?.at ? Date.parse(record.at) : NaN;
  const age = Number.isFinite(observed) ? (record.stale ? 'Last read ' : 'Read ') + (minutesSince(observed) ? duration(minutesSince(observed)) + ' ago' : 'just now') : '';
  const waits = snapshot?.quotaWaits?.length || 0;
  const note = [age, waits ? waits + (waits === 1 ? ' run' : ' runs') + ' paused for capacity' : ''].filter(Boolean).join(' · ');
  return {rows, status, warn: exhausted.length > 0, note};
}

function meter(left, color, big) {
  const bar = el('div', '', 'meter' + (big ? ' big' : ''));
  bar.style.setProperty('--tone', color);
  bar.style.setProperty('--pct', Math.max(0, left ?? 0) + '%');
  bar.append(el('i'));
  return bar;
}

function drawDock() {
  const glm = activeProviders().length > baseProviders.length;
  $('dock').classList.toggle('has-glm', glm);
  $('dock-glm').hidden = !glm;
  for (const [provider, name] of activeProviders()) {
    const info = capacity(provider);
    const cell = $('dock-' + provider);
    const main = el('div', '', 'dock-main');
    const top = el('div', '', 'dock-name');
    top.append(el('strong', name), el('span', info.status, info.warn ? 'warn' : ''));
    main.append(top);
    for (const row of info.rows) {
      const line = el('div', '', 'window-row');
      line.style.setProperty('--tone', row.color);
      line.append(el('span', row.label), meter(row.left, row.color),
        el('span', row.text ?? (row.left === null ? 'Unknown' : row.left + '%' + (row.resetText && row.left < 100 ? ' · ' + row.resetText : ''))));
      main.append(line);
    }
    cell.replaceChildren(icon(provider, ''), main);
    cell.setAttribute('aria-label', name + ' usage: ' + info.status + '. Open token insights');
  }
  const velocity = velocityData('daily');
  const today = velocity.counts.at(-1) || 0;
  const most = Math.max(1, ...velocity.counts);
  const cell = $('dock-velocity');
  const lead = el('div', '', 'velocity-today');
  lead.append(el('b', String(today)), el('span', 'shipped today'));
  const bars = el('div', '', 'mini-bars');
  velocity.keys.forEach((key, i) => {
    const column = el('div');
    const bar = el('i');
    bar.style.height = velocity.counts[i] / most * 100 + '%';
    // Color each day by the project that shipped most, as in the Velocity chart.
    const shipped = velocity.byKey.get(key);
    const top = velocity.projects.map((project, j) => [shipped.filter(task => task.project === project).length, j]).sort((a, b) => b[0] - a[0])[0];
    if (top?.[0]) bar.style.setProperty('--c', palette[top[1] % palette.length]);
    column.append(bar, el('span', String(Number(key.slice(-2)))));
    bars.append(column);
  });
  const week = el('div', '', 'velocity-week');
  const insights = el('span');
  insights.append(el('kbd', 'T'), ' ', el('kbd', 'V'), ' insights');
  week.append(el('span', velocity.total + ' this week'), insights);
  cell.replaceChildren(lead, bars, week);
  cell.setAttribute('aria-label', today + ' shipped today, ' + velocity.total + ' this week. Open velocity');
  // Phone gauges: the tightest window per provider.
  $('gauge').replaceChildren(...activeProviders().map(([provider]) => {
    const rows = capacity(provider).rows.filter(row => row.left !== null);
    const tightest = rows.sort((a, b) => a.left - b.left)[0];
    const line = el('div');
    line.style.setProperty('--tone', tightest?.color || 'var(--quiet)');
    line.append(icon(provider, ''), meter(tightest ? Math.max(3, tightest.left) : 0, tightest?.color || 'var(--quiet)'), el('b', tightest ? tightest.left + '%' : '–'));
    return line;
  }));
  $('rocket-count').textContent = String(today);
}

// ---------- Velocity ----------
function velocityData(period) {
  const done = completions();
  const {usage} = report(snapshot);
  const dates = Object.keys(usage);
  const weekStart = key => {
    const date = new Date(key + 'T12:00:00Z');
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return date.toISOString().slice(0, 10);
  };
  const group = period === 'weekly' ? weekStart : value => value;
  const keys = period === 'weekly' ? [...new Set(dates.map(group))].slice(-4) : dates.slice(-7);
  const byKey = new Map(keys.map(key => [key, []]));
  for (const task of done) byKey.get(group(day(task.completedAt)))?.push(task);
  const projects = [...new Set(done.map(task => task.project))].sort();
  const counts = keys.map(key => byKey.get(key).length);
  return {keys, byKey, projects, counts, total: counts.reduce((a, b) => a + b, 0)};
}

function legend(names, colors) {
  const node = el('div', '', 'legend');
  node.append(...names.map((name, i) => {
    const item = el('span');
    const key = el('i');
    key.style.background = colors[i];
    item.append(key, name);
    return item;
  }));
  return node;
}

function velocityView() {
  const data = velocityData(ui.period);
  if (!data.keys.includes(ui.velocityDate)) ui.velocityDate = data.keys.at(-1);
  const colors = data.projects.map((_, i) => palette[i % palette.length]);
  const chartBox = el('div', '', 'card-box');
  const head = el('div', '', 'box-head');
  const switcher = el('div', '', 'switch');
  for (const [key, label] of [['daily', 'Daily'], ['weekly', 'Weekly']]) {
    const button = el('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(ui.period === key));
    button.onclick = () => { ui.period = key; ui.velocityDate = null; drawInsights(); };
    switcher.append(button);
  }
  head.append(el('strong', 'Completed'), el('span', String(data.counts.reduce((a, b) => a + b, 0)), 'big-count'),
    el('small', ui.period === 'weekly' ? 'past 4 weeks' : 'past 7 days', 'quiet'), switcher);
  const bars = el('div', '', 'bars');
  bars.style.setProperty('--n', data.keys.length);
  bars.setAttribute('role', 'group');
  bars.setAttribute('aria-label', 'Completed work by ' + (ui.period === 'weekly' ? 'week' : 'day'));
  // Boxes keep their full size until the busiest day would overflow the chart, then every column shrinks evenly.
  const most = Math.max(1, ...data.keys.map(key => data.byKey.get(key).length));
  for (const key of data.keys) {
    const items = data.byKey.get(key);
    const button = el('button');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(key === ui.velocityDate));
    button.setAttribute('aria-label', (ui.period === 'weekly' ? 'Week of ' : '') + labelDate(key) + ', ' + items.length + ' completed');
    const stack = el('div', '', 'stack boxes');
    stack.style.height = 'min(' + items.length * 42 + 'px, (100% - 18px) * ' + (items.length / most).toFixed(4) + ')';
    for (const task of items) {
      const box = el('i');
      box.style.background = colors[data.projects.indexOf(task.project)];
      stack.append(box);
    }
    button.append(stack, el('span', ui.period === 'weekly' ? labelDate(key) : String(Number(key.slice(-2)))));
    button.onclick = () => { ui.velocityDate = key; drawInsights(); };
    bars.append(button);
  }
  chartBox.append(head, bars, legend(data.projects, colors));
  const listBox = el('div', '', 'card-box');
  const items = data.byKey.get(ui.velocityDate) || [];
  const heading = el('strong', (ui.period === 'weekly' ? 'Week of ' : '') + labelDate(ui.velocityDate) + ' · shipped', 'desktop-only');
  const today = ui.period === 'daily' && ui.velocityDate === day(new Date());
  listBox.append(heading, el('strong', today ? 'Today' : labelDate(ui.velocityDate), 'mobile-only list-day'));
  const list = el('ul', '', 'shipped');
  list.append(...items.map(task => {
    const item = el('li');
    const text = el('div');
    const cost = Number.isFinite(task.tokens) ? compact.format(task.tokens) + ' tokens' : 'Cost unavailable';
    text.append(el('strong', task.title), el('small', [task.project, task.platform, cost].filter(Boolean).join(' · ')));
    item.append(text);
    const pr = link('PR ↗', task.pr, 'github.com');
    if (pr) item.append(pr);
    return item;
  }));
  if (!items.length) list.append(el('li', 'No completed work in this period.', 'quiet'));
  listBox.append(list);
  const grid = el('div', '', 'insight-grid velocity');
  grid.append(chartBox, listBox);
  return grid;
}

function tokensView() {
  const grid = el('div', '', 'insight-grid tokens' + (activeProviders().length > baseProviders.length ? ' has-glm' : ''));
  for (const [provider, name] of activeProviders()) {
    const info = capacity(provider);
    const box = el('div', '', 'card-box' + (info.warn ? ' exhausted' : ''));
    const head = el('div', '', 'box-head');
    head.append(icon(provider, ''), el('strong', name), el('span', info.status, info.warn ? 'warn' : ''));
    box.append(head);
    for (const row of info.rows) {
      const window = el('div', '', 'window');
      window.style.setProperty('--tone', row.color);
      const top = el('div', '', 'window-top');
      top.append(el('span', row.label), el('b', row.text ?? (row.left === null ? '–' : row.left + '%' + (desktop.matches ? '' : ' left'))));
      window.append(top, meter(row.left, row.color, true), el('small', row.detail ?? (row.resetText && row.left < 100 ? 'Resets in ' + row.resetText : 'Full')));
      box.append(window);
    }
    if (info.note) box.append(el('span', info.note, 'box-note desktop-only'));
    grid.append(box);
  }
  const note = capacity('codex').note || capacity('claude').note;
  if (note) grid.append(el('span', note, 'box-note mobile-only'));
  // Tokens by model, last 7 days.
  const {usage} = report(snapshot);
  const dates = Object.keys(usage).slice(-7);
  const measured = new Map(dates.map(date => [date, new Map()]));
  for (const event of snapshot.usage) {
    if (!Number.isFinite(event.tokens)) continue;
    const name = modelLabel(event.model) || ({codex: 'Codex', glm: 'GLM'}[event.provider] || 'Claude Code') + ' · unreported model';
    const values = measured.get(event.date ?? day(event.at));
    if (values) values.set(name, (values.get(name) || 0) + event.tokens);
  }
  const names = [...new Set([...measured.values()].flatMap(values => [...values.keys()]))].sort();
  const colors = names.map((_, i) => 'hsl(' + Math.round((252 + i * 137.508) % 360) + ' 65% 72%)');
  const totals = dates.map(date => [...measured.get(date).values()].reduce((a, b) => a + b, 0));
  const most = Math.max(1, ...totals);
  const box = el('div', '', 'card-box models');
  const head = el('div', '', 'box-head');
  head.append(el('strong', 'Tokens by model'), el('span', '7 days', 'quiet'));
  const bars = el('div', '', 'bars');
  bars.setAttribute('role', 'img');
  bars.setAttribute('aria-label', 'Tokens by model per day: ' + dates.map((date, i) => labelDate(date) + ' ' + compact.format(totals[i])).join(', '));
  dates.forEach((date, i) => {
    const column = el('div');
    const stack = el('div', '', 'stack');
    stack.style.height = totals[i] / most * 100 + '%';
    names.forEach((name, j) => {
      const value = measured.get(date).get(name) || 0;
      if (!value) return;
      const segment = el('i');
      segment.style.flex = String(value);
      segment.style.background = colors[j];
      segment.title = name + ' ' + compact.format(value);
      stack.append(segment);
    });
    column.append(stack, el('span', String(Number(date.slice(-2)))));
    bars.append(column);
  });
  box.append(head, bars, legend(names, colors));
  grid.append(box);
  return grid;
}

function routingView() {
  const list = el('ol', '', 'routes');
  list.append(...(snapshot.routes || []).map(route => {
    const row = el('li');
    row.append(el('span', route.ticket, 'mono'),
      el('span', stageName(route.stage) + ' ' + route.round, 'quiet'),
      el('span', route.model, 'mono'), el('span', route.reason),
      el('span', route.triage ? [
        route.triage.mode === 'shadow' ? 'Preview' : '',
        route.triage.effort ? route.triage.effort + ' effort' : 'effort unknown',
        route.triage.tier === 'routine' ? 'standard model' : route.triage.tier ? 'stronger model' : '',
        {would_wait: 'would wait', overridden: 'run now'}[route.triage.capacity],
        {scope: 'would ask about scope', behavior: 'would ask about behavior', investigate: 'would investigate'}[route.triage.readiness],
        Number.isFinite(route.triage.observedTokens) ? compact.format(route.triage.observedTokens) + ' tokens observed' : ''
      ].filter(Boolean).join(' · ') : route.skills?.join(', ') || '', 'quiet'),
      el('time', clock.format(new Date(route.at))));
    return row;
  }));
  if (!list.children.length) list.append(el('li', 'No routing decisions yet.', 'quiet'));
  return list;
}

function drawInsights() {
  if (!$('insights').open || !snapshot) return;
  for (const tab of $('insights').querySelectorAll('[data-tab]')) tab.setAttribute('aria-selected', String(tab.dataset.tab === ui.tab));
  $('sheet-title').textContent = {tokens: 'Usage', velocity: 'Velocity', routing: 'Model routing'}[ui.tab];
  if (ui.tab === 'velocity') {
    $('sheet-title').append(el('b', String(velocityData('daily').total)), el('small', 'shipped · 7 days'));
  }
  $('insight-body').replaceChildren({tokens: tokensView, velocity: velocityView, routing: routingView}[ui.tab]());
}

function openInsights(tab) {
  if (!snapshot) return;
  if ($('insights').open && ui.tab === tab) return closeDialogs();
  closeDialogs();
  ui.tab = tab;
  $('insights').showModal();
  drawInsights();
}
// ---------- Phone floor ----------
const floorOrder = ORDER;

function drawFloor() {
  const groups = floorOrder.map(key => {
    const all = tasks.filter(task => !task.linkedOnly && task.station === key);
    if (!all.length) return null;
    const station = stationInfo[key];
    const group = el('section', '', 'group');
    group.style.setProperty('--c', station.color);
    const head = el('div', '', 'group-head');
    head.append(el('i'), el('strong', station.label), el('b', String(all.length)));
    const list = el('ol');
    (key === 'done' ? all.slice(0, 2) : all).forEach((task, i) => {
      const row = el('button', '', 'row ' + key + (task.errored ? ' errored' : '') + (ui.fresh.has(task.key) ? ' landing' : ''));
      row.type = 'button';
      const figure = el('span', '', 'row-fig');
      figure.append(key === 'building' ? smith(task.provider || 'codex', 34, {sleep: Boolean(task.waitingForCapacity), delay: i * 0.3, review: task.reviewing}) :
        task.provider ? icon(task.provider, '') : key === 'queued' ? waitingIcon() : icon('codex', 'unknown'));
      const main = el('span', '', 'row-main');
      const elapsed = duration(minutesSince(task.startedAt));
      const sub = {
        needs: [task.project, 'waiting ' + (duration(minutesSince(Date.parse(task.updatedAt))) || 'now'), task.costText].filter(Boolean).join(' · '),
        building: [task.runnerRetrying ? 'Retrying automatically' : task.stageLabel, elapsed, task.waitingForCapacity ? 'waiting for capacity' : '', task.costText].filter(Boolean).join(' · '),
        queued: task.runnerRetrying ? 'Retrying automatically' : task.waitingForCapacity ? 'Waiting for capacity' : task.project,
        merging: [tagOf(task)[0].toLowerCase(), task.costText].filter(Boolean).join(' · '),
        done: [task.pr && 'PR #' + task.pr.split('/').pop(), ago(task.completedAt), task.costText].filter(Boolean).join(' · ')
      }[key];
      main.append(el('strong', task.title), el('span', task.errored ? taskAttention(task) : sub, task.errored ? 'bad' : task.waitingForCapacity ? 'warn' : ''));
      const cta = task.errored ? [task.replyId ? 'Reply' : 'View', 'reply'] :
        key === 'needs' ? [task.status === 'Needs Input' ? 'Reply' : 'Review', 'review'] : ['›', ''];
      row.append(figure, main, el('span', cta[0], 'cta ' + cta[1]));
      row.onclick = () => openSheet(task.key);
      list.append(row);
    });
    group.append(head, list);
    return group;
  }).filter(Boolean);
  if (!groups.length) groups.push(el('p', snapshot?.synced ? 'Nothing in the factory. Tap + to add a task.' : 'Waiting for the first runner sync.', 'empty quiet'));
  // On phones the page controls live at the end of the floor; keep them in the list or the wipe would destroy them.
  $('floor').replaceChildren(...groups, ...desktop.matches ? [] : [$('task-pages')]);
}

function openSheet(key) {
  writeTaskReference(tasks.find(task => task.key === key));
  showTaskSheet(key);
}

function showTaskSheet(key) {
  ui.sheetKey = key;
  ui.replying = false;
  ui.sheetExpanded = false;
  drawSheet();
  if (!$('detail-sheet').open) {
    $('detail-sheet').showModal();
    // Land focus on the content, not the close button, so no ring shows on a tap.
    $('sheet-body').focus({preventScroll: true});
  }
}

function drawSheet() {
  const sheet = $('detail-sheet');
  const task = tasks.find(item => item.key === ui.sheetKey);
  if (!task) {
    if (sheet.open) sheet.close();
    return;
  }
  const head = $('sheet-head');
  const close = el('button', '×', 'sheet-close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.onclick = () => sheet.close();
  const list = needs();
  // Review: the proof fills the screen with the task in a card below. Every other task is a short sheet with a grab handle.
  const compact = task.station !== 'needs';
  sheet.classList.toggle('compact', compact);
  const staged = !compact && drawStage(task, $('sheet-stage'));
  if (!staged) drawStage(null, $('sheet-stage'));
  sheet.classList.toggle('staged', staged);
  sheet.classList.toggle('expanded', Boolean(staged && ui.sheetExpanded));
  if (compact) head.replaceChildren(el('span', '', 'grab'));
  else head.replaceChildren(close, el('span', 'REVIEW · ' + (list.indexOf(task) + 1) + ' of ' + list.length, 'label'));
  const grab = $('sheet-grab');
  grab.hidden = !staged;
  grab.setAttribute('aria-expanded', String(Boolean(ui.sheetExpanded)));
  grab.setAttribute('aria-label', ui.sheetExpanded ? 'Show the proof' : 'Show task details');
  const body = $('sheet-body');
  const scroll = body.dataset.key === task.key ? body.scrollTop : 0;
  body.replaceChildren(...detail(task, {staged}));
  body.dataset.key = task.key;
  body.scrollTop = scroll;
  const actions = $('sheet-actions');
  actions.className = 'sheet-actions';
  actions.replaceChildren();
  const replyToRunner = canReply(task);
  const composer = $('sheet-composer');
  const reply = $('sheet-reply');
  const compose = ui.replying && (canReview(task) || replyToRunner);
  // The composer is pinned outside the scrollable body and is never rebuilt, so a background refresh keeps the keyboard, the caret and the draft in place.
  const opening = composer.hidden && compose;
  composer.hidden = !compose;
  if (compose) {
    reply.placeholder = replyToRunner ? 'What should the runner know?' : 'What should change? Use the mic to dictate.';
    reply.setAttribute('aria-label', replyToRunner ? 'Reply to the runner' : 'Requested changes');
    if (reply.dataset.key !== task.key) {
      reply.value = sheetDrafts.get(task.key) || '';
      reply.dataset.key = task.key;
    }
    if (opening) requestAnimationFrame(() => reply.focus());
  }
  if (canReview(task) || replyToRunner) {
    const changes = el('button', ui.replying ? 'Send' : replyToRunner ? 'Reply' : 'Changes', ui.replying || replyToRunner ? 'btn primary' : 'btn');
    changes.type = 'button';
    changes.onclick = () => {
      if (!ui.replying) { ui.replying = true; return drawSheet(); }
      const note = reply.value.trim();
      if (!note && !pinsOf(task).length) return reply.focus();
      review(task, 'comment', note, 'left');
    };
    const approve = el('button', ui.replying ? 'Cancel' : 'Approve & merge', ui.replying ? 'btn' : 'btn primary');
    approve.type = 'button';
    approve.onclick = () => {
      if (ui.replying) { ui.replying = false; return drawSheet(); }
      review(task, 'approve', '', 'right');
    };
    actions.append(changes);
    if (!replyToRunner || ui.replying) actions.append(approve);
  } else if (task.station === 'building' && sessionUrl(task)) {
    actions.classList.add('stack');
    const take = el('a', 'Take control · open in T3 ↗', 'btn primary');
    take.href = sessionUrl(task).href;
    take.target = '_blank';
    take.rel = 'noopener noreferrer';
    actions.append(take);
  }
}

/** After resolving a review on the phone, slide the sheet away and load the next one. */
function flySheet(direction) {
  const sheet = $('detail-sheet');
  if (!sheet.open) return;
  sheet.style.transform = '';
  sheet.classList.add(direction === 'left' ? 'fly-left' : 'fly-right');
  setTimeout(() => {
    sheet.classList.remove('fly-left', 'fly-right');
    const next = needs().find(task => task.key !== ui.sheetKey && canReview(task));
    if (next) openSheet(next.key);
    else sheet.close();
  }, 380);
}
// ---------- Selection ----------
const taskReference = () => new URL(location.href).searchParams.get('task');
const taskCandidates = () => [...(snapshot?.tasks || snapshot?.attention || []), ...pendingTasks, ...(linkedTask ? [linkedTask] : [])];
const taskAtAddress = () => findTaskByReference(taskCandidates(), taskReference());

function referenceForTask(task) {
  if (!task) return;
  const label = taskLabel(task);
  const match = label && findTaskByReference(taskCandidates(), label);
  return match && keyOf(match) === task.key ? label : task.id;
}

function writeTaskReference(task, {replace = false} = {}) {
  const reference = referenceForTask(task);
  if ((reference || null) === taskReference()) return;
  const url = new URL(location.href);
  if (reference) url.searchParams.set('task', reference);
  else url.searchParams.delete('task');
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
}

function selectFromAddress() {
  const reference = taskReference();
  const linked = taskAtAddress();
  const task = linked && tasks.find(item => item.key === keyOf(linked));
  if (task) {
    writeTaskReference(task, {replace: true});
    if (ui.selected !== task.key) ui.panel = true;
    select(task.key);
    if (!desktop.matches && ui.sheetKey !== task.key) showTaskSheet(task.key);
    if (desktop.matches && $('detail-sheet').open) {
      ui.sheetKey = null;
      $('detail-sheet').close();
    }
    return;
  }
  if (reference) ui.selected = null;
  if ($('detail-sheet').open) {
    ui.sheetKey = null;
    $('detail-sheet').close();
  }
}

function select(key) {
  if (ui.selected !== key) ui.cancelArmed = null;
  ui.selected = key;
  const task = selectedTask();
  if (task) ui.column = ORDER.indexOf(task.station);
}
function jump(index) {
  ui.column = index;
  const first = inStation(ORDER[index])[0];
  ui.selected = null;
  if (first) select(first.key);
  writeTaskReference(selectedTask(), {replace: true});
  drawAll();
}
function nav(dc, dr) {
  let column = cursorColumn();
  const current = selectedTask();
  if (dc) {
    column = (column + dc + ORDER.length) % ORDER.length;
    const list = inStation(ORDER[column]);
    const row = current ? Math.min(Math.max(0, inStation(current.station).indexOf(current)), list.length - 1) : 0;
    ui.column = column;
    ui.selected = null;
    if (list.length) select(list[Math.max(0, row)].key);
    writeTaskReference(selectedTask(), {replace: true});
    return drawAll();
  }
  const list = inStation(ORDER[column]);
  if (!list.length) return;
  const row = current ? list.indexOf(current) : -1;
  select(list[Math.max(0, Math.min(list.length - 1, row + dr))].key);
  writeTaskReference(selectedTask(), {replace: true});
  drawAll();
}
function needNav(direction) {
  const list = needs();
  if (!list.length) return toast('Nothing needs you');
  const current = selectedTask();
  const index = current?.station === 'needs' ? list.indexOf(current) : -1;
  select(list[(index + direction + list.length) % list.length].key);
  writeTaskReference(selectedTask(), {replace: true});
  ui.panel = true;
  drawAll();
}
function drawDetailViews() {
  drawPanel();
  if ($('detail-sheet').open) drawSheet();
}

// ---------- Commands ----------
async function submitCommand(command) {
  const response = await fetch('/api/tasks', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(command), signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || 'Could not queue the request. Try again.');
  }
}

let reviewAttempt;
let reviewBusy = false;
async function review(task, action, note, fly) {
  const replyToRunner = action === 'comment' && canReply(task);
  if (reviewBusy || !(action === 'withdraw' ? canWithdraw(task) : canReview(task) || replyToRunner)) return;
  if (action === 'comment' && !replyToRunner) note = changesNote(task, note);
  if (note.length > 4000) return toast('Notes are too long. Keep them under 4,000 characters.');
  if (action === 'comment' && !note) {
    $('note').focus();
    return toast(replyToRunner ? 'Write a reply first' : 'Write what should change first');
  }
  reviewBusy = true;
  $('review-error').textContent = '';
  try {
    const reviewId = replyToRunner ? task.replyId : task.review.id;
    const command = {action, taskId: task.id, reviewId, note};
    const key = JSON.stringify(command);
    if (reviewAttempt?.key !== key) reviewAttempt = {key, id: crypto.randomUUID()};
    await submitCommand({...command, id: reviewAttempt.id});
    if (action === 'comment') {
      pendingComments[task.id] = {id: reviewAttempt.id, reviewId, author: 'You', body: note, createdAt: new Date().toISOString()};
      savePendingComments();
    }
    if (action === 'approve') {
      pendingApprovals[task.id] = {reviewId};
      savePendingApprovals();
    }
    reviewAttempt = null;
    if (task.review?.id && action !== 'withdraw') drafts.delete(task.review.id);
    ui.pinMode = false;
    ui.pinDraft = null;
    if (action === 'withdraw') {
      delete pendingApprovals[task.id];
      savePendingApprovals();
      toast('Approval withdrawn');
      void refresh();
      return;
    }
    blip(action === 'approve' ? 'approve' : 'move');
    toast({approve: 'Approved ' + taskLabel(task) + ' · queued to merge', comment: replyToRunner ? 'Reply queued for the runner' : 'Changes requested · back to the builder',
      cancel: 'Cancel queued for ' + (taskLabel(task) || 'the task')}[action]);
    $('note').value = '';
    ui.cancelArmed = null;
    sentReviews.add(reviewId);
    // The sent reply is picked up by the runner: drop the phone draft and let the keyboard close as the sheet moves on.
    sheetDrafts.delete(task.key);
    ui.replying = false;
    $('sheet-reply').value = '';
    $('sheet-reply').blur();
    const next = needs().find(item => item.key !== task.key && canReview(item));
    drawAll();
    if (desktop.matches && next) { select(next.key); writeTaskReference(next, {replace: true}); drawAll(); }
    if (fly) flySheet(fly);
    void refresh();
  } catch (error) {
    if (desktop.matches) $('review-error').textContent = error.message;
    else toast(error.message);
  } finally {
    reviewBusy = false;
  }
}

$('composer').addEventListener('submit', event => {
  event.preventDefault();
  const task = selectedTask();
  const action = event.submitter?.value || 'comment';
  if (action === 'cancel') return armCancel();
  review(task, action, $('note').value.trim());
});
$('note').addEventListener('input', drawComposer);
$('note').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    review(selectedTask(), 'comment', $('note').value.trim());
  }
});
function armCancel() {
  const task = selectedTask();
  if (!canReview(task)) return;
  if (ui.cancelArmed !== task.key) {
    ui.cancelArmed = task.key;
    drawPanel();
    return toast('Press X again to cancel ' + (task.identifier || 'this task'));
  }
  review(task, 'cancel', $('note').value.trim());
}

// ---------- New task ----------
let createId;
function openPalette() {
  if (!snapshot?.projects?.length) return;
  closeDialogs();
  $('task-error').textContent = '';
  createId = crypto.randomUUID();
  ui.project = Math.min(ui.project, snapshot.projects.length - 1);
  drawProjects();
  $('task-dialog').showModal();
  $('task-description').focus();
}
function drawProjects() {
  $('task-projects').replaceChildren(...snapshot.projects.map((project, i) => {
    const button = el('button', project.name + ' ');
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(i === ui.project));
    if (i < 9) button.append(el('kbd', '⌘' + (i + 1)));
    button.onclick = () => { ui.project = i; drawProjects(); };
    return button;
  }));
}
$('task-media').addEventListener('change', () => {
  const count = $('task-media').files.length;
  $('attach-count').textContent = count ? count + (count === 1 ? ' file' : ' files') : '';
});
$('task-description').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && desktop.matches) {
    event.preventDefault();
    $('task-form').requestSubmit();
  }
});
$('task-form').addEventListener('submit', async event => {
  event.preventDefault();
  const taskForm = event.currentTarget;
  const button = taskForm.querySelector('[type=submit]');
  if (button.disabled) return;
  button.disabled = true;
  $('task-error').textContent = '';
  try {
    const form = new FormData(taskForm);
    const description = String(form.get('description') || '').trim();
    if (!description) throw new Error('Describe what the factory should do.');
    const title = String(form.get('title') || '').trim() || description.split(/[.\n!?]/)[0].trim().slice(0, 60) || description.slice(0, 60);
    const project = snapshot.projects[ui.project].name;
    const files = [...$('task-media').files];
    if (files.length > 3 || files.reduce((sum, file) => sum + file.size, 0) > 150000) throw new Error('Choose up to 3 media files totaling 150 KB or less.');
    const attachments = await Promise.all(files.map(file => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read attachment.'));
      reader.onload = () => resolve({name: file.name, type: file.type, data: reader.result.split(',')[1]});
      reader.readAsDataURL(file);
    })));
    await submitCommand({description, title, project, attachments, action: 'create', id: createId});
    pendingTasks.unshift({id: createId, title, project, description, status: 'Ready for AI', pending: true, queuedAt: Date.now()});
    savePendingTasks();
    ui.fresh.add(createId);
    setTimeout(() => ui.fresh.delete(createId), 700);
    blip('add');
    toast('Queued · ' + project);
    taskForm.reset();
    $('attach-count').textContent = '';
    $('task-dialog').close();
    drawAll();
    void refresh();
  } catch (error) {
    $('task-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
// ---------- Crane ----------
const cardNode = key => [...document.querySelectorAll('#columns .card')].find(node => node.dataset.key === key);
const craneControl = makeCrane($('crane'), {
  lift(key) {
    const flight = ui.flights.get(key);
    if (flight) flight.phase = 'carry';
    drawColumns();
  },
  drop(key) {
    ui.flights.delete(key);
    ui.fresh.add(key);
    blip('move');
    drawColumns();
    setTimeout(() => ui.fresh.delete(key), 600);
  },
  /** Top centre of the card where it is right now (its old spot, or its reserved slot in the new column). */
  where(key) {
    const node = cardNode(key);
    if (!node) return null;
    const box = node.getBoundingClientRect();
    const bounds = node.closest('.cards').getBoundingClientRect();
    return {x: box.left + box.width / 2, y: Math.min(Math.max(box.top, bounds.top), bounds.bottom - 20)};
  }
});

function detectMoves() {
  const now = new Map(tasks.filter(task => !task.linkedOnly).map(task => [task.key, task.station]));
  if (ui.previous && desktop.matches) {
    for (const task of tasks) {
      const before = ui.previous.get(task.key);
      if (task.linkedOnly || !before || before === task.station || ui.flights.has(task.key)) continue;
      const node = cardNode(task.key);
      const index = node ? [...node.parentElement.children].indexOf(node) : 0;
      ui.flights.set(task.key, {from: before, phase: 'wait', index});
      craneControl.move({key: task.key, id: task.identifier, title: task.title});
    }
  }
  ui.previous = now;
}

// ---------- Progress toasts ----------
const agentName = {codex: 'Codex', claude: 'Claude Code', glm: 'GLM'};
let toastState = null;
let toastOffset;

function showToast(text, color) {
  const box = $('toasts');
  const phone = !desktop.matches;
  // On a phone, toasts sit just under the sticky header so the stage counters they announce stay visible.
  if (phone) box.style.top = ($('lamps').getBoundingClientRect().bottom + 14) + 'px';
  else box.style.top = '';
  const node = el('div', text, 'toast-item');
  if (color) node.style.setProperty('--c', color);
  box.append(node);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300);
  }, 3500);
}

/** Announces transitions between two snapshots. Silent on first load and when the page of tasks changes. */
function detectProgress() {
  const now = new Map(tasks.filter(task => !task.linkedOnly).map(task => [task.key, {
    station: task.station, errored: task.errored,
    active: task.station === 'building' && !task.commentPending && !task.errored,
    stage: task.station === 'building' ? task.route?.stage : null
  }]));
  const offset = snapshot.taskOffset || 0;
  if (toastState && offset === toastOffset) {
    for (const task of tasks) {
      const before = toastState.get(task.key), after = now.get(task.key);
      if (task.linkedOnly || !before) continue;
      const id = taskLabel(task) || task.identifier || '';
      const agent = agentName[task.provider] || '';
      if (after.errored && !before.errored) showToast('⚠️ ' + id + ' hit an error', 'var(--red)');
      else if (after.station === 'done' && before.station !== 'done') showToast('🚀 ' + id + ' shipped', 'var(--teal)');
      else if (after.station === 'needs' && before.station !== 'needs') {
        showToast(task.status === 'Needs Input' ? '💬 ' + id + ' needs your answer' : '👀 ' + id + ' is ready for your review', 'var(--amber)');
      } else if (after.active && !before.active) {
        showToast('🔨 ' + id + ' picked up' + (agent ? ' by ' + agent : ''), 'var(--violet)');
      } else if (after.active && after.stage === 'review' && before.stage !== 'review') {
        showToast('🔍 ' + id + ' in review' + (agent ? ' · ' + agent : ''), 'var(--violet)');
      }
    }
  }
  toastState = now;
  toastOffset = offset;
}

// ---------- Draw ----------
function drawAll() {
  if (!snapshot) return;
  tasks = buildTasks();
  detectMoves();
  detectProgress();
  if (ui.selected && !selectedTask()) ui.selected = null;
  if (taskReference()) selectFromAddress();
  if (!ui.selected && desktop.matches && !taskReference()) {
    const first = needs()[0] || inStation(ORDER[ui.column])[0];
    if (first) select(first.key);
  }
  const offset = snapshot.taskOffset || 0;
  $('task-pages').hidden = !(snapshot.moreTasks || offset);
  $('tasks-previous').disabled = !offset;
  $('tasks-next').disabled = !snapshot.moreTasks;
  $('tasks-page').textContent = offset + 1 + '–' + (offset + (snapshot.tasks?.length ?? 0));
  if (desktop.matches) $('columns').parentElement.append($('task-pages'));
  drawHeader();
  drawColumns();
  drawPanel();
  drawDock();
  drawFloor();
  // Keep the active comment and its surrounding card stable during live updates.
  // The latest task state is still used when the operator sends the comment.
  if ($('detail-sheet').open && !ui.replying) drawSheet();
  drawInsights();
}

function closeDialogs() {
  for (const id of ['task-dialog', 'insights', 'help']) if ($(id).open) $(id).close();
}

// ---------- Refresh ----------
let refreshing = false;
let waitingForSnapshot = true;
let lastRefresh = 0;
let refreshAgain = false;
function notice(text, {signIn = false, retry = false} = {}) {
  $('notice').hidden = !text;
  $('dashboard-message').textContent = text || '';
  $('sign-in').hidden = !signIn;
  if (signIn) {
    const login = new URL('/api/auth/login', location.origin);
    if (taskReference()) login.searchParams.set('task', taskReference());
    $('sign-in').href = login;
  }
  $('retry').hidden = !retry;
}
function setLive(live, label) {
  $('live').dataset.live = String(live);
  $('live').title = label;
  $('live').setAttribute('aria-label', label);
}
async function refresh() {
  if (document.visibilityState === 'hidden') return;
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  lastRefresh = Date.now();
  try {
    const url = new URL('/api/snapshot', location.origin);
    if (boardOffset) url.searchParams.set('offset', boardOffset);
    const response = await fetch(url, {cache: 'no-store', signal: AbortSignal.timeout(12000)});
    if (response.status === 401 && response.headers.get('content-type')?.includes('application/json')) {
      const error = await response.json();
      if (error.localLogin) {
        snapshot = undefined;
        setLive(false, 'Open Factory from your Mac.');
        notice('Run python3 runner/install.py --open to sign in.');
        $('new-task').disabled = $('fab').disabled = true;
        return;
      }
      if (error.login === '/api/auth/login') {
        snapshot = undefined;
        setLive(false, 'Sign in to view your factory.');
        notice('Sign in to view your factory.', {signIn: true});
        $('new-task').disabled = $('fab').disabled = true;
        return;
      }
    }
    if (!response.ok) throw new Error('Snapshot unavailable');
    const data = await response.json();
    if (![data.attention, data.prs, data.usage].every(Array.isArray)) throw new Error('Invalid snapshot');
    linkedTask = null;
    const reference = taskReference();
    if (data.taskDetails && reference && !findTaskByReference([...(data.tasks || []),...pendingTasks], reference)) {
      try { linkedTask = await fetchTask(reference); }
      catch { linkedTask = null; }
      if (linkedTask) taskDetails.set(linkedTask.id,{version:taskDetailVersion(linkedTask),detail:linkedTask});
    }
    snapshot = data;
    waitingForSnapshot = !data.synced || Date.now() - Date.parse(data.synced) > 90000;
    notice('');
    $('new-task').disabled = $('fab').disabled = !snapshot.projects?.length;
    drawAll();
    const live = Boolean(snapshot.synced) && Date.now() - Date.parse(snapshot.synced) < 4 * 60 * 1000;
    setLive(live, snapshot.synced ? (live ? 'Live · last sync ' : 'Out of date · last sync ') + time.format(new Date(snapshot.synced)) : 'Waiting for runner sync');
  } catch {
    setLive(false, snapshot?.synced ? 'Refresh failed · last sync ' + time.format(new Date(snapshot.synced)) : 'Couldn’t load factory data.');
    notice('Live data is temporarily unavailable.', {retry: true});
  } finally {
    refreshing = false;
    if (refreshAgain) { refreshAgain = false; void refresh(); }
  }
}

// ---------- Keyboard ----------
const helpGroups = [
  ['MOVE', [['← →', 'Column'], ['↑ ↓', 'Card'], ['1–5', 'Jump to column'], ['J / K', 'Next / prev needs-you'], ['T V M', 'Tokens · Velocity · Routing'], ['P', 'Show / hide panel']]],
  ['ACT', [['N  ⌘K', 'New task'], ['A', 'Approve & merge'], ['R  ⏎', 'Write changes'], ['C', 'Pin a note on the proof'], ['⌘⏎', 'Send'], ['O', 'Open live session'], ['X X', 'Cancel request']]],
  ['PROOF', [['B', 'Before ↔ after'], ['← →', 'Browse proof in a review'], ['+ − 0', 'Zoom or fit in proof viewer'], ['S', 'Sound on / off'], ['Esc', 'Close / leave field']]]
];
$('help-grid').replaceChildren(...helpGroups.map(([name, keys]) => {
  const group = el('div');
  const list = el('ul');
  list.append(...keys.map(([key, text]) => {
    const item = el('li');
    item.append(el('kbd', key), el('span', text));
    return item;
  }));
  group.append(el('h3', name), list);
  return group;
}));

document.addEventListener('keydown', event => {
  const key = event.key, mod = event.metaKey || event.ctrlKey;
  if ($('proof-viewer').open) return;
  if ((key === 'Enter' || key === ' ') && event.target.closest('button,a')) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (mod && key.toLowerCase() === 'k') { event.preventDefault(); return openPalette(); }
  if ($('task-dialog').open) {
    if (mod && /^[1-9]$/.test(key) && snapshot.projects[key - 1]) { event.preventDefault(); ui.project = key - 1; drawProjects(); }
    if (mod && key.toLowerCase() === 'u') { event.preventDefault(); $('task-media').click(); }
    return;
  }
  if (typing) {
    if (key === 'Escape') document.activeElement.blur();
    return;
  }
  if (!desktop.matches || mod || event.altKey) return;
  if (key === '?') { const open = $('help').open; closeDialogs(); if (!open) $('help').showModal(); return; }
  if (/^[tvm]$/i.test(key)) return openInsights({t: 'tokens', v: 'velocity', m: 'routing'}[key.toLowerCase()]);
  if ($('help').open || $('insights').open || !snapshot) return;
  const task = selectedTask();
  // In a review, the arrow keys browse the proof.
  const staged = $('task-popup').open && $('task-popup').classList.contains('staged');
  switch (key) {
    case 'n': case 'N': event.preventDefault(); return openPalette();
    case 's': ui.sound = !ui.sound; localStorage.setItem('factory-sound', ui.sound ? 'on' : 'off'); return drawHeader();
    case 'ArrowLeft': case 'h': event.preventDefault(); return staged ? stepProof(task, -1) : nav(-1, 0);
    case 'ArrowRight': case 'l': event.preventDefault(); return staged ? stepProof(task, 1) : nav(1, 0);
    case 'ArrowUp': event.preventDefault(); return nav(0, -1);
    case 'ArrowDown': event.preventDefault(); return nav(0, 1);
    case 'j': return needNav(1);
    case 'k': return needNav(-1);
    case 'a':
      if (!canReview(task)) return;
      if (pinsOf(task).length || $('note').value.trim()) return toast('Send your notes, or choose Approve anyway');
      review(task, 'approve', ''); return;
    case 'r': case 'Enter':
      if (!ui.panel) { ui.panel = true; drawHeader(); }
      if (canReview(task) || canReply(task)) { event.preventDefault(); $('note').focus(); }
      return;
    case 'x': return armCancel();
    case 'p': case '\\':
      if ($('task-popup').open) return $('task-popup').close();
      ui.panel = !ui.panel;
      return drawHeader();
    case 'o': { const session = task && sessionUrl(task); if (session) window.open(session.href, '_blank', 'noopener'); return; }
    case 'b': return flipSide(task);
    case 'c': if ($('task-popup').classList.contains('staged')) togglePins(task); return;
    default:
      if (/^[1-5]$/.test(key)) jump(Number(key) - 1);
  }
});

// ---------- Wiring ----------
$('new-task').onclick = openPalette;
$('fab').onclick = openPalette;
$('help-open').onclick = () => $('help').showModal();
$('panel-open').onclick = () => { ui.panel = true; drawHeader(); };
$('panel-close').onclick = () => { ui.panel = false; drawHeader(); };
let popupOpenedFromCard = false;
function openTaskPopup(fromCard = false) {
  const dialog = $('task-popup');
  if (dialog.open) return dialog.close();
  popupOpenedFromCard = fromCard;
  dialog.append($('review-stage'), $('panel'));
  $('panel-expand').textContent = 'Back to board';
  dialog.showModal();
  drawPanel();
  $('panel-expand').focus({preventScroll: true});
}
$('panel-expand').onclick = () => openTaskPopup();
$('task-popup').addEventListener('close', () => {
  const button = $('panel-expand');
  $('task-popup').before($('panel'));
  ui.pinMode = false;
  ui.pinDraft = null;
  drawPanel();
  button.textContent = 'Open task';
  button.hidden = !selectedTask();
  if (desktop.matches && ui.panel) {
    const card = popupOpenedFromCard && $('columns').querySelector('.card.selected');
    (card || button).focus({preventScroll: true});
  }
});
$('prev-need').onclick = () => needNav(-1);
$('next-need').onclick = () => needNav(1);
$('sound').onclick = () => { ui.sound = !ui.sound; localStorage.setItem('factory-sound', ui.sound ? 'on' : 'off'); drawHeader(); };
$('gauge').onclick = () => openInsights('tokens');
$('rocket').onclick = () => openInsights('velocity');
for (const cell of document.querySelectorAll('[data-insight]')) cell.onclick = () => openInsights(cell.dataset.insight);
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick = () => { ui.tab = tab.dataset.tab; drawInsights(); };
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
}
// The phone reply box: keep the draft per task, and lift the sheet above the keyboard, which overlays the layout viewport on phones.
$('sheet-reply').addEventListener('input', () => {
  if (ui.sheetKey) sheetDrafts.set(ui.sheetKey, $('sheet-reply').value);
});
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const liftSheet = () => {
    const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    $('detail-sheet').style.transform = document.activeElement === $('sheet-reply') && covered ? 'translateY(' + -covered + 'px)' : '';
  };
  viewport.addEventListener('resize', liftSheet);
  $('sheet-reply').addEventListener('focus', liftSheet);
  $('sheet-reply').addEventListener('blur', liftSheet);
}
$('detail-sheet').addEventListener('close', () => {
  if ($('detail-sheet').open) return;
  if (ui.sheetKey) writeTaskReference(null, {replace: true});
  ui.sheetKey = null;
  ui.replying = false;
  ui.pinMode = false;
  ui.pinDraft = null;
});
$('sheet-grab').onclick = () => { ui.sheetExpanded = !ui.sheetExpanded; drawSheet(); };
window.addEventListener('popstate', () => {
  if (!snapshot) return;
  ui.selected = null;
  if (!taskReference()) selectFromAddress();
  if (taskReference() && !taskAtAddress()) void refresh();
  else drawAll();
});
$('retry').onclick = refresh;
function changeTaskPage(offset) {
  boardOffset = offset;
  ui.selected = null;
  writeTaskReference(null);
  void refresh();
}
$('tasks-previous').onclick = () => changeTaskPage(Math.max(0, snapshot.taskOffset - 50));
$('tasks-next').onclick = () => changeTaskPage(snapshot.taskOffset + 50);
desktop.addEventListener('change', () => {
  if (!desktop.matches && $('task-popup').open) {
    if ($('proof-viewer').open) $('proof-viewer').close();
    $('task-popup').close();
  }
  drawAll();
});

const localLaunch = /^#open=([A-Za-z0-9_-]{43})$/.exec(location.hash);
if (localLaunch && location.hostname === '127.0.0.1') {
  history.replaceState(null, '', location.pathname + location.search);
  try {
    await fetch('/api/local-session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({key: localLaunch[1]}),
      signal: AbortSignal.timeout(12000)
    });
  } catch {}
}
refresh();
setInterval(() => {
  const awaitingFeedback = Object.keys(pendingComments).length > 0;
  const interval = awaitingFeedback ? 5000 : waitingForSnapshot ? 15000 : 60000;
  if (document.visibilityState === 'visible' && Date.now() - lastRefresh >= interval) void refresh();
}, 5000);
// Elapsed times and "needs you" ages tick once a minute without a refetch.
setInterval(() => { if (snapshot && !craneControl.busy) drawAll(); }, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
});
