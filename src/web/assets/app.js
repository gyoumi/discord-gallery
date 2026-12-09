(() => {
  'use strict';

  const els = {
    userStorage: document.getElementById('user-storage'),
    closeLinkBtn: document.getElementById('close-link-btn'),
    bannerExpired: document.getElementById('banner-expired'),
    bannerExpiredMsg: document.getElementById('banner-expired-msg'),
    bannerStorage: document.getElementById('banner-storage'),
    bannerStorageMsg: document.getElementById('banner-storage-msg'),
    reloadStorageBtn: document.getElementById('reload-storage-btn'),
    bannerError: document.getElementById('banner-error'),
    bannerErrorMsg: document.getElementById('banner-error-msg'),
    workspace: document.getElementById('workspace'),
    progressBar: document.getElementById('progress-bar'),
    progressText: document.getElementById('progress-text'),
    progressMeter: document.getElementById('progress-meter'),
    stopBtn: document.getElementById('stop-btn'),
    resumeBtn: document.getElementById('resume-btn'),
    summaryCard: document.getElementById('summary-card'),
    summaryHeadline: document.getElementById('summary-headline'),
    summaryGalleries: document.getElementById('summary-galleries'),
    summaryNotes: document.getElementById('summary-notes'),
    summaryRejectedWrap: document.getElementById('summary-rejected-wrap'),
    summaryRejected: document.getElementById('summary-rejected'),
    uploadMoreBtn: document.getElementById('upload-more-btn'),
    summaryCloseBtn: document.getElementById('summary-close-btn'),
    addMoreBtn: document.getElementById('add-more-btn'),
    clearQueueBtn: document.getElementById('clear-queue-btn'),
    dropZone: document.getElementById('drop-zone'),
    fileInput: document.getElementById('file-input'),
    queueSummary: document.getElementById('queue-summary'),
    queueList: document.getElementById('queue-list'),
    gallerySearchWrap: document.getElementById('gallery-search-wrap'),
    gallerySearch: document.getElementById('gallery-search'),
    galleryList: document.getElementById('gallery-list'),
    noGalleriesNote: document.getElementById('no-galleries-note'),
    captionInput: document.getElementById('caption-input'),
    captionCount: document.getElementById('caption-count'),
    startUploadBtn: document.getElementById('start-upload-btn'),
  };

  // API routes live under this page's own path (/batch/s/<session id>), where the session cookie is scoped.
  const base = window.location.pathname.replace(/\/+$/, '');

  let state = null;
  let queue = [];
  const rowRefs = new Map();
  const itemByServerId = new Map();
  let nextItemId = 1;
  let selectedGalleries = new Set();

  function unreachable(value) {
    throw new Error(`Unexpected state: ${JSON.stringify(value)}`);
  }

  // Upload lifecycle. Only `run` is mutated, and only through dispatch():
  //   { status: 'idle', lastRunId }            lastRunId: this tab's last run, sent as replaceRunId so a new run can take it over
  //   { status: 'starting', lastRunId }        POST /start in flight
  //   { status: 'running', runId, ctx, stopRequested }
  //   { status: 'paused', runId, ctx, stopRequested, at: { stage: 'file', itemKey } | { stage: 'flush' } }
  //                                            a reply was lost after every retry; Resume continues the same run
  //   { status: 'ended' }                      the session expired or the link was closed
  // ctx = { toUpload, runStats, stoppedEarly } is the run's working data, carried from running to paused and back.
  let run = { status: 'idle', lastRunId: null };

  function transition(s, event) {
    if (event.type === 'EXPIRE') return { status: 'ended' };
    switch (s.status) {
      case 'idle':
        if (event.type === 'START') return { status: 'starting', lastRunId: s.lastRunId };
        return s;
      case 'starting':
        if (event.type === 'STARTED') return { status: 'running', runId: event.runId, ctx: event.ctx, stopRequested: false };
        if (event.type === 'START_FAILED') return { status: 'idle', lastRunId: s.lastRunId };
        return s;
      case 'running':
        if (event.type === 'STOP') return { ...s, stopRequested: true };
        if (event.type === 'PAUSE') {
          return { status: 'paused', runId: s.runId, ctx: s.ctx, stopRequested: s.stopRequested, at: event.at };
        }
        if (event.type === 'FINISH') return { status: 'idle', lastRunId: s.runId };
        if (event.type === 'TAKEN_OVER') return { status: 'idle', lastRunId: null };
        return s;
      case 'paused':
        if (event.type === 'RESUME') return { status: 'running', runId: s.runId, ctx: s.ctx, stopRequested: s.stopRequested };
        return s;
      case 'ended':
        return s;
      default:
        return unreachable(s);
    }
  }

  function dispatch(event) {
    run = transition(run, event);
  }

  // True while this tab is starting, running or paused on a run.
  function isBusy() {
    switch (run.status) {
      case 'idle':
      case 'ended':
        return false;
      case 'starting':
      case 'running':
      case 'paused':
        return true;
      default:
        return unreachable(run);
    }
  }

  // True when the queue, galleries and caption can't be changed.
  function isLocked() {
    return run.status === 'ended' || isBusy();
  }

  function isCurrentRun(runId) {
    return run.status === 'running' && run.runId === runId;
  }

  function newItemKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function formatSize(bytes) {
    if (bytes >= 1024 * 1024) {
      return `${+(bytes / 1024 / 1024).toFixed(1)} MB`;
    }
    return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
  }

  function baseNameWithoutExt(filename) {
    return filename.replace(/\.[^.]*$/, '').trim() || filename;
  }

  function isVideoFile(file) {
    if (file.type && file.type.startsWith('video/')) return true;
    return /\.(mp4|mov|m4v|webm)$/i.test(file.name);
  }

  // Mirrors estimateParts in src/media/split.ts: parts aim at 90% of the limit, and there are at least two.
  const SPLIT_MARGIN = 0.9;
  function estimateParts(size, maxPartBytes) {
    return Math.max(2, Math.ceil(size / (maxPartBytes * SPLIT_MARGIN)));
  }

  // The largest video the server splits into parts that fit the per-file limit (0 if it doesn't say).
  function maxSplitBytes() {
    return state && typeof state.storage.maxSplitBytes === 'number' ? state.storage.maxSplitBytes : 0;
  }

  // How a file's size fits the limit: 'fits', 'split' (a video the server cuts into parts) or 'skip'.
  function sizeFit(item) {
    if (!state || item.file.size <= state.storage.sizeLimit) return 'fits';
    return item.isVideo && item.file.size <= maxSplitBytes() ? 'split' : 'skip';
  }

  function overSplitLimit() {
    return `over the ${formatSize(maxSplitBytes())} the bot can split`;
  }

  function isImageFile(file) {
    if (file.type && file.type.startsWith('image/')) return true;
    return /\.(jpe?g|png|webp|gif|heic|heif|avif)$/i.test(file.name);
  }

  function formatStorageLabel(storage) {
    const rawDesc = storage.description.startsWith('<#')
      ? `a server channel${storage.description.includes(' in ') ? storage.description.slice(storage.description.indexOf(' in ')) : ''}`
      : storage.description;
    const desc = rawDesc.replace(/\\([\\*_~`|<>#\-[\]()])/g, '$1');
    return `${desc} · up to ${formatSize(storage.sizeLimit)} per file`;
  }

  function resetUnstoredToQueued() {
    for (const item of queue) {
      // A split video with parts still waiting to be sent goes back whole; parts already stored come back as repeats.
      const unsentSplit = item.status === 'split' && item.parts.some((p) => p.status === 'staged');
      if (item.status === 'cleaned' || item.status === 'uploading' || item.status === 'waiting' || unsentSplit) {
        forgetServerIds(item);
        item.status = 'queued';
        item.serverId = null;
        item.parts = [];
        updateRow(item);
      }
    }
  }

  function forgetServerIds(item) {
    if (item.serverId) itemByServerId.delete(item.serverId);
    for (const part of item.parts) itemByServerId.delete(part.id);
  }

  // The queue item a server id belongs to: a file's own id, or one of a split video's parts.
  function itemForServerId(id) {
    return itemByServerId.get(id) || queue.find((q) => q.serverId === id || q.parts.some((p) => p.id === id)) || null;
  }

  function findPart(item, id) {
    return item.status === 'split' ? item.parts.find((p) => p.id === id) || null : null;
  }

  function rejectPart(item, part, reason, runStats) {
    if (part.status === 'rejected') return;
    part.status = 'rejected';
    part.reason = reason;
    runStats.rejected.push({ filename: `${item.file.name} (part ${part.n})`, reason });
  }

  function showError(message) {
    els.bannerErrorMsg.textContent = message;
    els.bannerError.classList.remove('hidden');
  }

  function clearError() {
    els.bannerError.classList.add('hidden');
    els.bannerErrorMsg.textContent = '';
  }

  function showStorageChanged(message) {
    els.bannerStorageMsg.textContent = message;
    els.bannerStorage.classList.remove('hidden');
  }

  function clearStorageChanged() {
    els.bannerStorage.classList.add('hidden');
    els.bannerStorageMsg.textContent = '';
  }

  function showExpired(message) {
    dispatch({ type: 'EXPIRE' });
    els.bannerExpiredMsg.textContent =
      message || 'This private upload link has expired or been closed. Run /batch-upload in Discord for a fresh link.';
    els.bannerExpired.classList.remove('hidden');
    els.workspace.classList.add('hidden');
    els.closeLinkBtn.disabled = true;
    els.summaryCloseBtn.disabled = true;
    els.userStorage.textContent = 'Session ended';
  }

  function updateHeader() {
    if (!state) return;
    els.userStorage.textContent = `${state.user.displayName} · Saving to ${formatStorageLabel(state.storage)}`;
  }

  function renderGalleries() {
    if (!state) return;
    const filter = els.gallerySearch.value.trim().toLowerCase();
    els.galleryList.textContent = '';

    if (!state.galleries.length) {
      els.gallerySearchWrap.classList.add('hidden');
      els.noGalleriesNote.classList.remove('hidden');
      return;
    }

    els.noGalleriesNote.classList.add('hidden');
    if (state.galleries.length > 5) {
      els.gallerySearchWrap.classList.remove('hidden');
    } else {
      els.gallerySearchWrap.classList.add('hidden');
    }

    const filtered = filter
      ? state.galleries.filter((g) => g.name.toLowerCase().includes(filter))
      : state.galleries;

    for (const g of filtered) {
      const label = document.createElement('label');
      label.className = 'gallery-option';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = g.id;
      cb.checked = selectedGalleries.has(g.id);
      cb.disabled = isLocked();
      cb.addEventListener('change', () => {
        if (cb.checked) selectedGalleries.add(g.id);
        else selectedGalleries.delete(g.id);
      });

      const span = document.createElement('span');
      span.textContent = g.name;

      label.appendChild(cb);
      label.appendChild(span);
      els.galleryList.appendChild(label);
    }
  }

  function revokeItemUrl(item) {
    if (item.objectUrl) {
      URL.revokeObjectURL(item.objectUrl);
      item.objectUrl = null;
    }
  }

  function clearQueue() {
    for (const item of queue) revokeItemUrl(item);
    queue = [];
    rowRefs.clear();
    itemByServerId.clear();
    els.queueList.textContent = '';
    updateQueueSummary();
    updateControls();
  }

  function addFiles(fileList) {
    if (!fileList || !fileList.length || isLocked()) return;
    clearError();
    els.summaryCard.classList.add('hidden');

    const frag = document.createDocumentFragment();
    for (const file of fileList) {
      const video = isVideoFile(file);
      const image = !video && isImageFile(file);
      const objectUrl = image ? URL.createObjectURL(file) : null;
      const item = {
        localId: nextItemId++,
        // Sent as X-File-Key, so a resent file in the same run gets the server's first answer instead of saving twice.
        key: newItemKey(),
        file,
        isVideo: video,
        isImage: image,
        objectUrl,
        customName: '',
        status: 'queued',
        statusDetail: '',
        serverId: null,
        storedName: null,
        // Set when the server split the video: { id, n, status: 'staged'|'stored'|'repeat'|'rejected', reason, storedName }.
        parts: [],
      };
      queue.push(item);
      const refs = createRow(item);
      frag.appendChild(refs.li);
    }
    els.queueList.appendChild(frag);
    updateQueueSummary();
    updateControls();
  }

  function removeItem(localId) {
    if (isLocked()) return;
    const idx = queue.findIndex((item) => item.localId === localId);
    if (idx === -1) return;
    const [removed] = queue.splice(idx, 1);
    revokeItemUrl(removed);
    forgetServerIds(removed);
    const refs = rowRefs.get(localId);
    if (refs) {
      refs.li.remove();
      rowRefs.delete(localId);
    }
    updateQueueSummary();
    updateControls();
  }

  function itemWarning(item) {
    if (!state) return null;
    if (item.file.size === 0) return 'File is empty and will be skipped.';
    const over = `Over the ${formatSize(state.storage.sizeLimit)} per-file limit (${formatSize(item.file.size)})`;
    switch (sizeFit(item)) {
      case 'fits':
        break;
      case 'split':
        return `${over} — will be split into about ${estimateParts(item.file.size, state.storage.sizeLimit)} parts.`;
      case 'skip':
        return item.isVideo ? `${over} — will be skipped: ${overSplitLimit()}.` : `${over} — will be skipped.`;
      default:
        return unreachable(sizeFit(item));
    }
    if (!item.isImage && !item.isVideo) {
      return 'Unsupported file type — may be skipped.';
    }
    return null;
  }

  function isPartDone(part) {
    return part.status === 'stored' || part.status === 'repeat';
  }

  /**
   * Stored now, or already uploaded before (a repeat, filed under its existing name instead of stored again); a split
   * video once every part that wasn't rejected is.
   */
  function isDone(item) {
    switch (item.status) {
      case 'stored':
      case 'repeat':
        return true;
      case 'split': {
        const live = item.parts.filter((p) => p.status !== 'rejected');
        return live.length > 0 && live.every(isPartDone);
      }
      default:
        return false;
    }
  }

  function isFailed(item) {
    return item.status === 'skipped' || (item.status === 'split' && item.parts.every((p) => p.status === 'rejected'));
  }

  const GONE_REASON = 'its earlier copy was deleted during this upload; upload it again';

  function badgeInfo(item) {
    switch (item.status) {
      case 'uploading':
        return { text: sizeFit(item) === 'split' ? 'Splitting…' : 'Uploading…', cls: 'badge-uploading' };
      case 'waiting':
        return { text: 'Waiting to resume', cls: 'badge-uploading' };
      case 'cleaned':
        return { text: 'Cleaned', cls: 'badge-cleaned' };
      case 'stored':
        return { text: item.storedName ? `Stored as ${item.storedName}` : 'Stored', cls: 'badge-stored' };
      case 'repeat':
        return { text: `Already uploaded as ${item.storedName}`, cls: 'badge-stored' };
      case 'skipped':
        return { text: `Skipped: ${item.statusDetail}`, cls: 'badge-skipped' };
      case 'split': {
        const cls = isDone(item) ? 'badge-stored' : isFailed(item) ? 'badge-skipped' : 'badge-cleaned';
        return { text: `Split into ${item.parts.length} parts`, cls };
      }
      default:
        return { text: 'Queued', cls: '' };
    }
  }

  function updateQueueSummary() {
    if (!queue.length) {
      els.queueSummary.classList.add('hidden');
      els.queueList.classList.add('hidden');
      return;
    }

    const totalBytes = queue.reduce((sum, i) => sum + i.file.size, 0);
    const overCount = queue.filter((i) => sizeFit(i) === 'skip').length;
    const parts = [`${queue.length} ${queue.length === 1 ? 'file' : 'files'} (${formatSize(totalBytes)})`];
    if (overCount > 0) parts.push(`${overCount} over size limit`);
    els.queueSummary.textContent = parts.join(' · ');
    els.queueSummary.classList.remove('hidden');
    els.queueList.classList.remove('hidden');
  }

  function createRow(item) {
    const li = document.createElement('li');
    li.className = 'queue-item';

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (item.objectUrl) {
      const img = document.createElement('img');
      img.src = item.objectUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        thumb.textContent = '';
        const fallback = document.createElement('span');
        fallback.className = 'thumb-badge';
        fallback.textContent = 'IMG';
        thumb.appendChild(fallback);
      });
      thumb.appendChild(img);
    } else {
      const badge = document.createElement('span');
      badge.className = 'thumb-badge';
      badge.textContent = item.isVideo ? 'VIDEO' : 'FILE';
      thumb.appendChild(badge);
    }

    const body = document.createElement('div');
    body.className = 'queue-body';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'name-input';
    nameInput.maxLength = 80;
    nameInput.placeholder = baseNameWithoutExt(item.file.name);
    nameInput.value = item.customName;
    nameInput.setAttribute('aria-label', `Name for ${item.file.name}`);
    nameInput.addEventListener('input', () => {
      item.customName = nameInput.value;
    });

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${item.file.name} · ${formatSize(item.file.size)}`;

    const warnEl = document.createElement('div');
    warnEl.className = 'file-warning hidden';

    const statusRow = document.createElement('div');
    statusRow.className = 'status-row';
    const statusBadge = document.createElement('span');
    statusRow.appendChild(statusBadge);

    body.appendChild(nameInput);
    body.appendChild(meta);
    body.appendChild(warnEl);
    body.appendChild(statusRow);

    // A split video's rejected or already uploaded parts.
    const partsEl = document.createElement('ul');
    partsEl.className = 'split-parts hidden';
    body.appendChild(partsEl);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'remove-btn';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', `Remove ${item.file.name}`);
    removeBtn.addEventListener('click', () => removeItem(item.localId));

    li.appendChild(thumb);
    li.appendChild(body);
    li.appendChild(removeBtn);

    const refs = { li, nameInput, warnEl, statusBadge, partsEl, removeBtn };
    rowRefs.set(item.localId, refs);
    updateRow(item);
    return refs;
  }

  function updateRow(item) {
    const refs = rowRefs.get(item.localId);
    if (!refs) return;

    const warning = itemWarning(item);
    refs.li.classList.toggle('is-done', isDone(item));
    refs.li.classList.toggle('is-error', isFailed(item));
    refs.li.classList.toggle('is-warning', !isDone(item) && !isFailed(item) && Boolean(warning));

    refs.nameInput.disabled = isLocked() || item.status !== 'queued';
    refs.removeBtn.disabled = isLocked();

    if (warning && item.status === 'queued') {
      refs.warnEl.textContent = warning;
      refs.warnEl.classList.remove('hidden');
    } else {
      refs.warnEl.textContent = '';
      refs.warnEl.classList.add('hidden');
    }

    const info = badgeInfo(item);
    refs.statusBadge.className = info.cls ? `badge ${info.cls}` : 'badge';
    refs.statusBadge.textContent = info.text;

    refs.partsEl.textContent = '';
    const notes = item.status === 'split' ? item.parts.map(partNote).filter((note) => note !== null) : [];
    for (const note of notes) {
      const li = document.createElement('li');
      li.textContent = note;
      refs.partsEl.appendChild(li);
    }
    refs.partsEl.classList.toggle('hidden', notes.length === 0);
  }

  function partNote(part) {
    switch (part.status) {
      case 'staged':
      case 'stored':
        return null;
      case 'repeat':
        return `Part ${part.n}: already uploaded as ${part.storedName}`;
      case 'rejected':
        return `Part ${part.n}: ${part.reason}`;
      default:
        return unreachable(part);
    }
  }

  function updateAllRows() {
    for (const item of queue) {
      updateRow(item);
    }
    updateQueueSummary();
  }

  function updateControls() {
    const queuedCount = queue.filter((i) => i.status === 'queued').length;
    const locked = isLocked();
    els.startUploadBtn.disabled = locked || queuedCount === 0;
    els.addMoreBtn.disabled = locked;
    els.clearQueueBtn.disabled = locked || queue.length === 0;
    els.captionInput.disabled = locked;
    els.gallerySearch.disabled = locked;
    els.closeLinkBtn.disabled = locked;
    const checkboxes = els.galleryList.querySelectorAll('input[type="checkbox"]');
    for (const cb of checkboxes) cb.disabled = locked;
  }

  const PAUSED_MESSAGE = 'Lost connection to the server. Nothing has been lost: press Resume to continue where it stopped.';

  // Shows the progress card, Stop and Resume for the current run state.
  function renderRun() {
    switch (run.status) {
      case 'idle':
        els.progressBar.classList.add('hidden');
        els.resumeBtn.classList.add('hidden');
        break;
      case 'starting':
        els.progressBar.classList.remove('hidden');
        els.resumeBtn.classList.add('hidden');
        els.stopBtn.classList.remove('hidden');
        els.stopBtn.disabled = true;
        els.stopBtn.textContent = 'Stop after current file';
        break;
      case 'running':
        els.progressBar.classList.remove('hidden');
        els.resumeBtn.classList.add('hidden');
        els.stopBtn.classList.remove('hidden');
        els.stopBtn.disabled = run.stopRequested;
        els.stopBtn.textContent = run.stopRequested ? 'Stopping after current file…' : 'Stop after current file';
        break;
      case 'paused':
        els.progressBar.classList.remove('hidden');
        els.progressText.textContent = PAUSED_MESSAGE;
        els.stopBtn.classList.add('hidden');
        els.resumeBtn.classList.remove('hidden');
        els.resumeBtn.disabled = false;
        break;
      case 'ended':
        break;
      default:
        unreachable(run);
    }
    updateAllRows();
    updateControls();
  }

  function updateProgress(current, total, stored, batches) {
    const batchWord = batches === 1 ? 'batch' : 'batches';
    els.progressText.textContent = `Uploading ${current} of ${total} · ${stored} stored in ${batches} ${batchWord}`;
    els.progressMeter.max = Math.max(1, total);
    els.progressMeter.value = current;
  }

  function applyFlushedBatch(batch, runStats) {
    if (!batch) return;
    // No message is posted when every file in the batch was already uploaded.
    if (batch.messageId !== null) runStats.batches += 1;
    runStats.stored += batch.images.length;
    runStats.repeats += batch.repeats.length;
    for (const g of batch.galleries) runStats.galleries.add(g);
    for (const r of batch.repeats) for (const g of r.addedTo) runStats.galleries.add(g);
    for (const a of batch.alreadyIn) {
      const by = a.byYou ? 'you' : a.by;
      runStats.alreadyIn.push(`"${a.name}" is already in ${a.gallery} (added by ${by}), so it wasn't added again.`);
    }
    for (const s of batch.skipped) runStats.skippedGalleries.add(s);
    for (const d of batch.differs) {
      const img = batch.images[d.image];
      const shownName = img ? img.name : `file ${d.image + 1}`;
      runStats.differs.push(`In ${d.gallery}, "${shownName}" was stored as "${d.name}" (name taken).`);
    }
    for (const img of batch.images) {
      const item = itemForServerId(img.id);
      if (!item) continue;
      const part = findPart(item, img.id);
      const target = part || item;
      target.status = 'stored';
      target.storedName = img.name;
      updateRow(item);
    }
    for (const r of batch.repeats) {
      const item = itemForServerId(r.id);
      if (!item) continue;
      const part = findPart(item, r.id);
      const target = part || item;
      target.status = 'repeat';
      target.storedName = r.name;
      updateRow(item);
    }
    // Repeats whose earlier copy was deleted during the upload weren't uploaded.
    for (const g of batch.gone) {
      const item = itemForServerId(g.id);
      if (!item) continue;
      const part = findPart(item, g.id);
      if (part) {
        if (!isPartDone(part)) rejectPart(item, part, GONE_REASON, runStats);
        updateRow(item);
      } else if (item.status !== 'skipped' && !isDone(item)) {
        skipItem(item, GONE_REASON, runStats);
      }
    }
  }

  function reconcileFailedIds(failedIds, reason, runStats, currentItem = null) {
    const idSet = new Set(Array.isArray(failedIds) ? failedIds : []);
    for (const id of idSet) {
      const item = itemForServerId(id);
      const part = item ? findPart(item, id) : null;
      if (part) {
        if (!isPartDone(part)) rejectPart(item, part, reason, runStats);
        updateRow(item);
      } else if (item && item.status !== 'skipped' && !isDone(item)) {
        item.status = 'skipped';
        item.statusDetail = reason;
        runStats.rejected.push({ filename: item.file.name, reason });
        updateRow(item);
      }
    }
    if (currentItem && currentItem.status !== 'skipped' && !isDone(currentItem)) {
      currentItem.status = 'skipped';
      currentItem.statusDetail = reason;
      runStats.rejected.push({ filename: currentItem.file.name, reason });
      updateRow(currentItem);
    }
  }

  function renderSummary(runStats, stoppedEarly) {
    const batchWord = runStats.batches === 1 ? 'batch' : 'batches';
    const fileWord = runStats.stored === 1 ? 'file' : 'files';
    const repeated = runStats.repeats > 0 ? ` · ${runStats.repeats} already uploaded` : '';
    const counts = runStats.stored > 0
      ? `${runStats.stored} ${fileWord} stored in ${runStats.batches} ${batchWord}${repeated}`
      : `Nothing new uploaded${repeated}`;
    els.summaryHeadline.textContent = stoppedEarly ? `Stopped early · ${counts}` : counts;

    // Only places that got a new or reused entry in this run.
    const targetNames = [...(runStats.stored > 0 ? ['My uploads'] : []), ...runStats.galleries];
    els.summaryGalleries.textContent = targetNames.length ? `Saved to: ${targetNames.join(', ')}` : '';
    els.summaryGalleries.classList.toggle('hidden', targetNames.length === 0);

    els.summaryNotes.textContent = '';
    const notes = [...runStats.differs, ...runStats.alreadyIn];
    if (runStats.skippedGalleries.size > 0) {
      notes.push(`Not added to ${[...runStats.skippedGalleries].join(', ')}: you are no longer a member.`);
    }
    if (notes.length > 0) {
      for (const note of notes) {
        const li = document.createElement('li');
        li.textContent = note;
        els.summaryNotes.appendChild(li);
      }
      els.summaryNotes.classList.remove('hidden');
    } else {
      els.summaryNotes.classList.add('hidden');
    }

    els.summaryRejected.textContent = '';
    if (runStats.rejected.length > 0) {
      for (const r of runStats.rejected) {
        const li = document.createElement('li');
        li.textContent = `${r.filename}: ${r.reason}`;
        els.summaryRejected.appendChild(li);
      }
      els.summaryRejectedWrap.classList.remove('hidden');
    } else {
      els.summaryRejectedWrap.classList.add('hidden');
    }

    els.summaryCard.classList.remove('hidden');
  }

  async function apiJson(url, options = {}) {
    const res = await fetch(url, options);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { res, data };
  }

  async function loadState(preserveSelections = false) {
    clearError();
    clearStorageChanged();
    let out;
    try {
      out = await apiJson(`${base}/state`, { method: 'GET' });
    } catch {
      // A network failure: keep whatever the page already shows (so "Reload storage info" leaves it usable).
      showError(
        state
          ? "Couldn't reach the server. Check your connection and try Reload storage info again."
          : "Couldn't reach the server. Check your connection and reload this page.",
      );
      return false;
    }
    const { res, data } = out;
    if (res.status === 401) {
      showExpired();
      return false;
    }
    if (!res.ok || !data) {
      showError((data && data.error) || 'Could not load upload session.');
      return false;
    }

    state = data;
    if (!preserveSelections) {
      selectedGalleries = new Set();
      if (state.preselect && state.galleries.some((g) => g.id === state.preselect)) {
        selectedGalleries.add(state.preselect);
      }
    } else {
      const validIds = new Set(state.galleries.map((g) => g.id));
      selectedGalleries = new Set([...selectedGalleries].filter((id) => validIds.has(id)));
    }

    updateHeader();
    renderGalleries();
    updateAllRows();
    els.workspace.classList.remove('hidden');
    updateControls();
    return true;
  }

  const RETRY_DELAYS_MS = [1000, 2000, 4000];

  // Sends a POST /file or /flush, retrying when its outcome is unknown: the request failed, a 2xx body was unreadable
  // (a truncated reply), or a 5xx other than BATCH_FLUSH_FAILED. Retrying is safe: the server replays a file's result by
  // its X-File-Key and a final flush's result by its runId. Resolves to { kind: 'reply', res, data }, or { kind: 'lost' }
  // when every attempt's outcome stayed unknown.
  async function sendWithRetry(url, makeOptions) {
    for (let attempt = 0; ; attempt += 1) {
      let out = null;
      try {
        out = await apiJson(url, makeOptions());
      } catch {
        out = null;
      }
      if (out) {
        const unknown =
          (out.res.ok && !out.data) || (out.res.status >= 500 && !(out.data && out.data.code === 'BATCH_FLUSH_FAILED'));
        if (!unknown) return { kind: 'reply', res: out.res, data: out.data };
      }
      if (attempt >= RETRY_DELAYS_MS.length) return { kind: 'lost' };
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }

  function postStart(replaceRunId) {
    return apiJson(`${base}/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': state.csrfToken,
      },
      body: JSON.stringify({
        galleryIds: [...selectedGalleries],
        caption: els.captionInput.value,
        storagePlaceKey: state.storage.placeKey,
        ...(replaceRunId ? { replaceRunId } : {}),
      }),
    });
  }

  function isRunTakenOver(out) {
    return out.res.status === 409 && !!out.data && out.data.code === 'INVALID_RUN';
  }

  // Another tab started a new run, which ended this one. Files saved so far stay saved; the rest go back in the queue.
  function handleRunTakenOver(runStats) {
    resetUnstoredToQueued();
    dispatch({ type: 'TAKEN_OVER' });
    showError("This upload was stopped because it was started again from another tab. Files that weren't saved are back in the queue.");
    if (runStats.stored > 0 || runStats.repeats > 0 || runStats.rejected.length > 0) {
      renderSummary(runStats, true);
    }
  }

  function doneCount(ctx) {
    return ctx.toUpload.filter((i) => i.status !== 'queued' && i.status !== 'waiting' && i.status !== 'uploading').length;
  }

  function showRunProgress(ctx, extra = 0) {
    updateProgress(doneCount(ctx) + extra, ctx.toUpload.length, ctx.runStats.stored, ctx.runStats.batches);
  }

  async function runUpload() {
    if (!state || run.status !== 'idle') return;
    const toUpload = queue.filter((item) => item.status === 'queued');
    if (!toUpload.length) return;

    clearError();
    clearStorageChanged();
    els.summaryCard.classList.add('hidden');

    const replaceRunId = run.lastRunId;
    dispatch({ type: 'START' });
    renderRun();

    const ctx = {
      toUpload,
      runStats: {
        stored: 0,
        batches: 0,
        galleries: new Set(),
        skippedGalleries: new Set(),
        differs: [],
        alreadyIn: [],
        repeats: 0,
        rejected: [],
      },
      stoppedEarly: false,
    };
    showRunProgress(ctx);

    try {
      let startRes = await postStart(replaceRunId);
      if (startRes.res.status === 409 && startRes.data && startRes.data.code === 'RUN_IN_PROGRESS') {
        const replace = window.confirm(
          "Another upload from this link is still running, maybe in another tab. Stop it and start here? Files it hasn't saved yet will be discarded.",
        );
        if (!replace) {
          dispatch({ type: 'START_FAILED' });
          return;
        }
        startRes = await postStart(startRes.data.activeRunId);
      }

      if (startRes.res.status === 401) {
        showExpired();
        return;
      }
      if (startRes.res.status === 409 && startRes.data && startRes.data.code === 'STORAGE_CHANGED') {
        dispatch({ type: 'START_FAILED' });
        if (startRes.data.storage) {
          state.storage = startRes.data.storage;
          updateHeader();
        }
        showStorageChanged(startRes.data.error || 'Your storage destination changed.');
        return;
      }
      if (!startRes.res.ok || !startRes.data) {
        dispatch({ type: 'START_FAILED' });
        showError((startRes.data && startRes.data.error) || 'Could not start batch upload.');
        return;
      }

      if (startRes.data.storage) {
        state.storage = startRes.data.storage;
        updateHeader();
      }
      dispatch({ type: 'STARTED', runId: startRes.data.runId, ctx });
    } catch (err) {
      dispatch({ type: 'START_FAILED' });
      showError(err instanceof Error ? err.message : 'Network error starting the upload.');
      return;
    } finally {
      renderRun();
    }

    await driveRun('file');
  }

  function resumeRun() {
    if (run.status !== 'paused') return;
    const stage = run.at.stage;
    clearError();
    dispatch({ type: 'RESUME' });
    renderRun();
    showRunProgress(run.ctx);
    void driveRun(stage);
  }

  // Carries the running run on from `stage` ('file' or 'flush') until it ends or pauses.
  async function driveRun(stage) {
    if (run.status !== 'running') return;
    const { runId, ctx } = run;
    try {
      if (stage === 'file') {
        const next = await uploadFiles(runId, ctx);
        if (next === 'halt') return;
      }
      if (!isCurrentRun(runId)) return;
      await finishRun(runId, ctx);
    } catch (err) {
      if (isCurrentRun(runId)) {
        resetUnstoredToQueued();
        dispatch({ type: 'FINISH' });
        showError(err instanceof Error ? err.message : 'Network error during upload.');
      }
    } finally {
      renderRun();
    }
  }

  function fileHeaders(runId, item) {
    const headers = {
      'X-CSRF-Token': state.csrfToken,
      'X-Run-Id': runId,
      'X-File-Key': item.key,
      'X-Filename': encodeURIComponent(item.file.name),
      'Content-Type': item.file.type || 'application/octet-stream',
    };
    // A video may be sent over the per-file limit: the server splits it into parts that fit.
    if (item.isVideo) headers['X-File-Kind'] = 'video';
    const trimmedName = item.customName.trim();
    if (trimmedName) {
      headers['X-Custom-Name'] = encodeURIComponent(trimmedName);
    }
    return headers;
  }

  function skipItem(item, reason, runStats) {
    item.status = 'skipped';
    item.statusDetail = reason;
    runStats.rejected.push({ filename: item.file.name, reason });
    updateRow(item);
  }

  // Uploads the run's queued files (and a file left waiting by a pause) in order. Resolves to 'flush' when the final
  // flush should follow, or 'halt' when the run has paused or ended.
  async function uploadFiles(runId, ctx) {
    const { runStats } = ctx;
    for (const item of ctx.toUpload) {
      if (item.status !== 'queued' && item.status !== 'waiting') continue;
      if (!isCurrentRun(runId)) return 'halt';
      // A waiting file is always resent: its earlier attempt may already have been saved.
      if (run.stopRequested && item.status === 'queued') {
        ctx.stoppedEarly = true;
        return 'flush';
      }

      if (item.file.size === 0 || sizeFit(item) === 'skip') {
        skipItem(
          item,
          item.file.size === 0
            ? 'file is empty'
            : item.isVideo && maxSplitBytes() > 0
              ? `${formatSize(item.file.size)}, ${overSplitLimit()}`
              : `${formatSize(item.file.size)}, over the ${formatSize(state.storage.sizeLimit)} limit`,
          runStats,
        );
        showRunProgress(ctx);
        continue;
      }

      item.status = 'uploading';
      updateRow(item);
      showRunProgress(ctx, 1);

      const fileRes = await sendWithRetry(`${base}/file`, () => ({
        method: 'POST',
        headers: fileHeaders(runId, item),
        body: item.file,
      }));
      if (!isCurrentRun(runId)) return 'halt';

      if (fileRes.kind === 'lost') {
        // The file may or may not have been saved (with earlier files, if it filled a batch). Resume resends it with
        // the same key, and the server answers with what really happened.
        item.status = 'waiting';
        updateRow(item);
        dispatch({ type: 'PAUSE', at: { stage: 'file', itemKey: item.key } });
        return 'halt';
      }
      if (fileRes.res.status === 401) {
        showExpired();
        return 'halt';
      }
      if (fileRes.res.status === 409 && fileRes.data && fileRes.data.code === 'STORAGE_CHANGED') {
        resetUnstoredToQueued();
        dispatch({ type: 'FINISH' });
        if (fileRes.data.storage) {
          state.storage = fileRes.data.storage;
          updateHeader();
        }
        showStorageChanged(fileRes.data.error || 'Your storage destination changed during upload.');
        return 'halt';
      }
      if (isRunTakenOver(fileRes)) {
        handleRunTakenOver(runStats);
        return 'halt';
      }
      if (fileRes.data && fileRes.data.code === 'BATCH_FLUSH_FAILED') {
        const reason = fileRes.data.error || `Failed to save batch (${fileRes.res.status})`;
        // Batches the same request stored before the failed one (a split video's earlier parts) were saved.
        if (Array.isArray(fileRes.data.flushedBatches)) {
          for (const batch of fileRes.data.flushedBatches) applyFlushedBatch(batch, runStats);
        }
        reconcileFailedIds(fileRes.data.failedIds, reason, runStats, item);
        showError(reason);
        showRunProgress(ctx);
        if (fileRes.res.status === 403) {
          ctx.stoppedEarly = true;
          return 'flush';
        }
        continue;
      }
      if (!fileRes.res.ok || !fileRes.data) {
        skipItem(item, (fileRes.data && fileRes.data.error) || `Upload failed (${fileRes.res.status})`, runStats);
        showRunProgress(ctx);
        continue;
      }

      const result = fileRes.data;
      switch (result.status) {
        case 'rejected':
          skipItem(item, result.reason || 'Rejected', runStats);
          break;
        case 'staged':
        case 'stored':
        case 'repeat':
          item.serverId = result.id;
          itemByServerId.set(result.id, item);
          item.status = result.status === 'staged' ? 'cleaned' : result.status;
          if (result.status === 'repeat') item.storedName = result.name;
          updateRow(item);
          break;
        case 'split':
          item.status = 'split';
          item.parts = result.parts.map((p, i) => ({
            id: p.id,
            n: i + 1,
            status: p.status,
            reason: p.reason || '',
            storedName: p.status === 'repeat' ? p.name : null,
          }));
          for (const part of item.parts) {
            if (part.status === 'rejected') {
              runStats.rejected.push({ filename: `${item.file.name} (part ${part.n})`, reason: part.reason || 'Rejected' });
            } else {
              itemByServerId.set(part.id, item);
            }
          }
          updateRow(item);
          break;
        default:
          skipItem(item, `Unexpected reply (${result.status})`, runStats);
      }
      // A rejected file can still carry a batch of earlier files that was saved just before it.
      if (Array.isArray(result.flushedBatches)) {
        for (const batch of result.flushedBatches) {
          applyFlushedBatch(batch, runStats);
        }
      }
      showRunProgress(ctx);
    }
    return 'flush';
  }

  // Saves whatever is still staged and ends the run, or pauses it if the reply is lost. The server keeps a finished
  // run's result, so resending the same runId after a lost reply returns it instead of saving twice.
  async function finishRun(runId, ctx) {
    const { runStats } = ctx;
    const flushRes = await sendWithRetry(`${base}/flush`, () => ({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': state.csrfToken,
      },
      body: JSON.stringify({ runId }),
    }));
    if (!isCurrentRun(runId)) return;

    if (flushRes.kind === 'lost') {
      dispatch({ type: 'PAUSE', at: { stage: 'flush' } });
      return;
    }
    if (flushRes.res.status === 401) {
      showExpired();
      return;
    }
    if (flushRes.res.status === 409 && flushRes.data && flushRes.data.code === 'STORAGE_CHANGED') {
      resetUnstoredToQueued();
      dispatch({ type: 'FINISH' });
      if (flushRes.data.storage) {
        state.storage = flushRes.data.storage;
        updateHeader();
      }
      showStorageChanged(flushRes.data.error || 'Your storage destination changed before saving the final batch.');
      return;
    }
    if (isRunTakenOver(flushRes)) {
      handleRunTakenOver(runStats);
      return;
    }
    if (flushRes.data && flushRes.data.code === 'BATCH_FLUSH_FAILED') {
      const reason = flushRes.data.error || 'Failed to save the final batch.';
      reconcileFailedIds(flushRes.data.failedIds, reason, runStats);
      resetUnstoredToQueued();
      dispatch({ type: 'FINISH' });
      showError(reason);
      if (runStats.stored > 0 || runStats.repeats > 0 || runStats.rejected.length > 0) {
        renderSummary(runStats, ctx.stoppedEarly);
      }
      return;
    }
    if (!flushRes.res.ok || !flushRes.data) {
      resetUnstoredToQueued();
      dispatch({ type: 'FINISH' });
      showError((flushRes.data && flushRes.data.error) || 'Failed to save the final batch.');
      if (runStats.stored > 0 || runStats.repeats > 0 || runStats.rejected.length > 0) {
        renderSummary(runStats, ctx.stoppedEarly);
      }
      return;
    }

    if (flushRes.data.flushedBatch) {
      applyFlushedBatch(flushRes.data.flushedBatch, runStats);
    }
    dispatch({ type: 'FINISH' });
    renderSummary(runStats, ctx.stoppedEarly);
  }

  async function closeLink() {
    if (!state || isLocked()) return;
    clearError();
    els.closeLinkBtn.disabled = true;
    els.summaryCloseBtn.disabled = true;
    try {
      const { res, data } = await apiJson(`${base}/close`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': state.csrfToken },
      });
      if (res.ok || res.status === 401) {
        clearQueue();
        showExpired(
          res.status === 401
            ? 'This private upload link has expired or been closed. Run /batch-upload in Discord for a fresh link.'
            : 'This batch upload link has been closed. Run /batch-upload in Discord if you need another.',
        );
        return;
      }
      showError((data && data.error) || `Could not close link (${res.status}). Please try again.`);
    } catch {
      showError('Network error while closing link. Please try again.');
    } finally {
      if (run.status !== 'ended') {
        els.summaryCloseBtn.disabled = false;
        updateControls();
      }
    }
  }

  // Event bindings
  els.dropZone.addEventListener('click', () => {
    if (!isLocked()) els.fileInput.click();
  });

  els.dropZone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !isLocked()) {
      e.preventDefault();
      els.fileInput.click();
    }
  });

  els.dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!isLocked()) els.dropZone.classList.add('drag-active');
  });

  els.dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!isLocked()) els.dropZone.classList.add('drag-active');
  });

  els.dropZone.addEventListener('dragleave', (e) => {
    if (e.target === els.dropZone) els.dropZone.classList.remove('drag-active');
  });

  els.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropZone.classList.remove('drag-active');
    if (e.dataTransfer && e.dataTransfer.files) {
      addFiles(e.dataTransfer.files);
    }
  });

  els.fileInput.addEventListener('change', () => {
    if (els.fileInput.files) {
      addFiles(els.fileInput.files);
      els.fileInput.value = '';
    }
  });

  els.addMoreBtn.addEventListener('click', () => {
    if (!isLocked()) els.fileInput.click();
  });

  els.clearQueueBtn.addEventListener('click', () => {
    if (!isLocked()) clearQueue();
  });

  els.gallerySearch.addEventListener('input', renderGalleries);

  els.captionInput.addEventListener('input', () => {
    els.captionCount.textContent = `${els.captionInput.value.length} / 500`;
  });

  els.startUploadBtn.addEventListener('click', () => {
    void runUpload();
  });

  els.stopBtn.addEventListener('click', () => {
    dispatch({ type: 'STOP' });
    renderRun();
  });

  els.resumeBtn.addEventListener('click', resumeRun);

  els.reloadStorageBtn.addEventListener('click', () => {
    void loadState(true);
  });

  els.uploadMoreBtn.addEventListener('click', () => {
    els.summaryCard.classList.add('hidden');
    clearQueue();
    els.fileInput.click();
  });

  els.closeLinkBtn.addEventListener('click', () => {
    void closeLink();
  });

  els.summaryCloseBtn.addEventListener('click', () => {
    void closeLink();
  });

  window.addEventListener('beforeunload', (e) => {
    if (isBusy()) {
      e.preventDefault();
      e.returnValue = '';
      return;
    }
    for (const item of queue) revokeItemUrl(item);
  });

  void loadState(false);
})();
