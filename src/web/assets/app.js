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

  let state = null;
  let queue = [];
  const rowRefs = new Map();
  const itemByServerId = new Map();
  let nextItemId = 1;
  let selectedGalleries = new Set();
  let uploading = false;
  let stopRequested = false;
  let sessionGone = false;
  // The runId this tab last started, sent as replaceRunId so a new run can take over this tab's own unfinished one.
  let lastRunId = null;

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
      if (item.status === 'cleaned' || item.status === 'uploading') {
        if (item.serverId) {
          itemByServerId.delete(item.serverId);
        }
        item.status = 'queued';
        item.serverId = null;
        updateRow(item);
      }
    }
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
    sessionGone = true;
    uploading = false;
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
      cb.disabled = uploading || sessionGone;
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
    if (!fileList || !fileList.length || uploading || sessionGone) return;
    clearError();
    els.summaryCard.classList.add('hidden');

    const frag = document.createDocumentFragment();
    for (const file of fileList) {
      const video = isVideoFile(file);
      const image = !video && isImageFile(file);
      const objectUrl = image ? URL.createObjectURL(file) : null;
      const item = {
        localId: nextItemId++,
        file,
        isVideo: video,
        isImage: image,
        objectUrl,
        customName: '',
        status: 'queued',
        statusDetail: '',
        serverId: null,
        storedName: null,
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
    if (uploading) return;
    const idx = queue.findIndex((item) => item.localId === localId);
    if (idx === -1) return;
    const [removed] = queue.splice(idx, 1);
    revokeItemUrl(removed);
    if (removed.serverId) {
      itemByServerId.delete(removed.serverId);
    }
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
    if (item.file.size > state.storage.sizeLimit) {
      return `Over the ${formatSize(state.storage.sizeLimit)} per-file limit (${formatSize(item.file.size)}) — will be skipped.`;
    }
    if (!item.isImage && !item.isVideo) {
      return 'Unsupported file type — may be skipped.';
    }
    return null;
  }

  function badgeInfo(item) {
    switch (item.status) {
      case 'uploading':
        return { text: 'Uploading…', cls: 'badge-uploading' };
      case 'cleaned':
        return { text: 'Cleaned', cls: 'badge-cleaned' };
      case 'stored':
        return { text: item.storedName ? `Stored as ${item.storedName}` : 'Stored', cls: 'badge-stored' };
      case 'skipped':
        return { text: `Skipped: ${item.statusDetail}`, cls: 'badge-skipped' };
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
    const overCount = state ? queue.filter((i) => i.file.size > state.storage.sizeLimit).length : 0;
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

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'remove-btn';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', `Remove ${item.file.name}`);
    removeBtn.addEventListener('click', () => removeItem(item.localId));

    li.appendChild(thumb);
    li.appendChild(body);
    li.appendChild(removeBtn);

    const refs = { li, nameInput, warnEl, statusBadge, removeBtn };
    rowRefs.set(item.localId, refs);
    updateRow(item);
    return refs;
  }

  function updateRow(item) {
    const refs = rowRefs.get(item.localId);
    if (!refs) return;

    const warning = itemWarning(item);
    refs.li.classList.toggle('is-done', item.status === 'stored');
    refs.li.classList.toggle('is-error', item.status === 'skipped');
    refs.li.classList.toggle('is-warning', item.status !== 'stored' && item.status !== 'skipped' && Boolean(warning));

    refs.nameInput.disabled = uploading || item.status !== 'queued';
    refs.removeBtn.disabled = uploading;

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
  }

  function updateAllRows() {
    for (const item of queue) {
      updateRow(item);
    }
    updateQueueSummary();
  }

  function updateControls() {
    const queuedCount = queue.filter((i) => i.status === 'queued').length;
    els.startUploadBtn.disabled = uploading || sessionGone || queuedCount === 0;
    els.addMoreBtn.disabled = uploading || sessionGone;
    els.clearQueueBtn.disabled = uploading || sessionGone || queue.length === 0;
    els.captionInput.disabled = uploading || sessionGone;
    els.gallerySearch.disabled = uploading || sessionGone;
    els.closeLinkBtn.disabled = uploading || sessionGone;
    const checkboxes = els.galleryList.querySelectorAll('input[type="checkbox"]');
    for (const cb of checkboxes) cb.disabled = uploading || sessionGone;
  }

  function updateProgress(current, total, stored, batches) {
    const batchWord = batches === 1 ? 'batch' : 'batches';
    els.progressText.textContent = `Uploading ${current} of ${total} · ${stored} stored in ${batches} ${batchWord}`;
    els.progressMeter.max = Math.max(1, total);
    els.progressMeter.value = current;
  }

  function applyFlushedBatch(batch, runStats) {
    if (!batch) return;
    runStats.batches += 1;
    runStats.stored += batch.images.length;
    for (const g of batch.galleries) runStats.galleries.add(g);
    for (const s of batch.skipped) runStats.skippedGalleries.add(s);
    for (const d of batch.differs) {
      const img = batch.images[d.image];
      const base = img ? img.name : `file ${d.image + 1}`;
      runStats.differs.push(`In ${d.gallery}, "${base}" was stored as "${d.name}" (name taken).`);
    }
    for (const img of batch.images) {
      const item = itemByServerId.get(img.id) || queue.find((q) => q.serverId === img.id);
      if (item) {
        item.status = 'stored';
        item.storedName = img.name;
        updateRow(item);
      }
    }
  }

  function reconcileFailedIds(failedIds, reason, runStats, currentItem = null) {
    const idSet = new Set(Array.isArray(failedIds) ? failedIds : []);
    for (const id of idSet) {
      const item = itemByServerId.get(id) || queue.find((q) => q.serverId === id);
      if (item && item.status !== 'skipped' && item.status !== 'stored') {
        item.status = 'skipped';
        item.statusDetail = reason;
        runStats.rejected.push({ filename: item.file.name, reason });
        updateRow(item);
      }
    }
    if (currentItem && currentItem.status !== 'skipped' && currentItem.status !== 'stored') {
      currentItem.status = 'skipped';
      currentItem.statusDetail = reason;
      runStats.rejected.push({ filename: currentItem.file.name, reason });
      updateRow(currentItem);
    }
  }

  function renderSummary(runStats, stoppedEarly) {
    const batchWord = runStats.batches === 1 ? 'batch' : 'batches';
    const fileWord = runStats.stored === 1 ? 'file' : 'files';
    els.summaryHeadline.textContent = stoppedEarly
      ? `Stopped early · ${runStats.stored} ${fileWord} stored in ${runStats.batches} ${batchWord}`
      : `${runStats.stored} ${fileWord} stored in ${runStats.batches} ${batchWord}`;

    const targetNames = ['My uploads', ...runStats.galleries];
    els.summaryGalleries.textContent = `Saved to: ${targetNames.join(', ')}`;

    els.summaryNotes.textContent = '';
    const notes = [...runStats.differs];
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
    const { res, data } = await apiJson('/batch/state', { method: 'GET' });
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

  const FLUSH_RETRY_DELAYS_MS = [1000, 2000, 4000];

  // Retries the final flush on network errors, unreadable 2xx bodies (a truncated response), and 5xx responses other
  // than BATCH_FLUSH_FAILED. The server keeps the run's saved result, so a retry after a lost response returns it
  // instead of saving twice.
  async function postFinalFlush(runId) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const out = await apiJson('/batch/flush', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': state.csrfToken,
          },
          body: JSON.stringify({ runId }),
        });
        const retryable =
          (out.res.ok && !out.data) || (out.res.status >= 500 && !(out.data && out.data.code === 'BATCH_FLUSH_FAILED'));
        if (!retryable || attempt >= FLUSH_RETRY_DELAYS_MS.length) return out;
      } catch (err) {
        if (attempt >= FLUSH_RETRY_DELAYS_MS.length) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, FLUSH_RETRY_DELAYS_MS[attempt]));
    }
  }

  function postStart(replaceRunId) {
    return apiJson('/batch/start', {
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
    lastRunId = null;
    showError("This upload was stopped because it was started again from another tab. Files that weren't saved are back in the queue.");
    if (runStats.stored > 0 || runStats.rejected.length > 0) {
      renderSummary(runStats, true);
    }
  }

  async function runUpload() {
    if (!state || uploading || sessionGone) return;
    const toUpload = queue.filter((item) => item.status === 'queued');
    if (!toUpload.length) return;

    clearError();
    clearStorageChanged();
    els.summaryCard.classList.add('hidden');

    uploading = true;
    stopRequested = false;
    els.stopBtn.disabled = false;
    els.stopBtn.textContent = 'Stop after current file';
    els.progressBar.classList.remove('hidden');
    updateAllRows();
    updateControls();

    const runStats = {
      stored: 0,
      batches: 0,
      galleries: new Set(),
      skippedGalleries: new Set(),
      differs: [],
      rejected: [],
    };

    updateProgress(0, toUpload.length, 0, 0);

    try {
      let startRes = await postStart(lastRunId);
      if (startRes.res.status === 409 && startRes.data && startRes.data.code === 'RUN_IN_PROGRESS') {
        const replace = window.confirm(
          "Another upload from this link is still running, maybe in another tab. Stop it and start here? Files it hasn't saved yet will be discarded.",
        );
        if (!replace) return;
        startRes = await postStart(startRes.data.activeRunId);
      }

      if (startRes.res.status === 401) {
        showExpired();
        return;
      }
      if (startRes.res.status === 409 && startRes.data && startRes.data.code === 'STORAGE_CHANGED') {
        if (startRes.data.storage) {
          state.storage = startRes.data.storage;
          updateHeader();
          updateAllRows();
        }
        showStorageChanged(startRes.data.error || 'Your storage destination changed.');
        return;
      }
      if (!startRes.res.ok || !startRes.data) {
        showError((startRes.data && startRes.data.error) || 'Could not start batch upload.');
        return;
      }

      if (startRes.data.storage) {
        state.storage = startRes.data.storage;
        updateHeader();
        updateAllRows();
      }

      const runId = startRes.data.runId;
      lastRunId = runId;
      let processed = 0;
      let stoppedEarly = false;

      for (const item of toUpload) {
        if (stopRequested) {
          stoppedEarly = true;
          break;
        }

        if (item.file.size === 0 || item.file.size > state.storage.sizeLimit) {
          item.status = 'skipped';
          item.statusDetail =
            item.file.size === 0
              ? 'file is empty'
              : `${formatSize(item.file.size)}, over the ${formatSize(state.storage.sizeLimit)} limit`;
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
          processed += 1;
          updateRow(item);
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          continue;
        }

        item.status = 'uploading';
        updateRow(item);
        updateProgress(processed + 1, toUpload.length, runStats.stored, runStats.batches);

        const headers = {
          'X-CSRF-Token': state.csrfToken,
          'X-Run-Id': runId,
          'X-Filename': encodeURIComponent(item.file.name),
          'Content-Type': item.file.type || 'application/octet-stream',
        };
        const trimmedName = item.customName.trim();
        if (trimmedName) {
          headers['X-Custom-Name'] = encodeURIComponent(trimmedName);
        }

        let fileRes;
        try {
          fileRes = await apiJson('/batch/file', {
            method: 'POST',
            headers,
            body: item.file,
          });
        } catch {
          item.status = 'skipped';
          item.statusDetail = 'Network error uploading this file';
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
          processed += 1;
          updateRow(item);
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          continue;
        }

        if (fileRes.res.status === 401) {
          showExpired();
          return;
        }
        if (fileRes.res.status === 409 && fileRes.data && fileRes.data.code === 'STORAGE_CHANGED') {
          resetUnstoredToQueued();
          if (fileRes.data.storage) {
            state.storage = fileRes.data.storage;
            updateHeader();
          }
          updateAllRows();
          showStorageChanged(fileRes.data.error || 'Your storage destination changed during upload.');
          return;
        }
        if (isRunTakenOver(fileRes)) {
          handleRunTakenOver(runStats);
          return;
        }
        if (fileRes.data && fileRes.data.code === 'BATCH_FLUSH_FAILED') {
          const reason = fileRes.data.error || `Failed to save batch (${fileRes.res.status})`;
          reconcileFailedIds(fileRes.data.failedIds, reason, runStats, item);
          showError(reason);
          processed += 1;
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          if (fileRes.res.status === 403) {
            stoppedEarly = true;
            break;
          }
          continue;
        }
        if (!fileRes.res.ok || !fileRes.data) {
          item.status = 'skipped';
          item.statusDetail = (fileRes.data && fileRes.data.error) || `Upload failed (${fileRes.res.status})`;
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
          processed += 1;
          updateRow(item);
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          continue;
        }

        const result = fileRes.data;
        if (result.status === 'rejected') {
          item.status = 'skipped';
          item.statusDetail = result.reason || 'Rejected';
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
          updateRow(item);
        } else {
          item.serverId = result.id;
          itemByServerId.set(result.id, item);
          item.status = result.status === 'stored' ? 'stored' : 'cleaned';
          updateRow(item);
        }
        // A rejected file can still carry a batch of earlier files that was saved just before it.
        if (Array.isArray(result.flushedBatches)) {
          for (const batch of result.flushedBatches) {
            applyFlushedBatch(batch, runStats);
          }
        }

        processed += 1;
        updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
      }

      const flushRes = await postFinalFlush(runId);

      if (flushRes.res.status === 401) {
        showExpired();
        return;
      }
      if (flushRes.res.status === 409 && flushRes.data && flushRes.data.code === 'STORAGE_CHANGED') {
        resetUnstoredToQueued();
        if (flushRes.data.storage) {
          state.storage = flushRes.data.storage;
          updateHeader();
        }
        updateAllRows();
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
        showError(reason);
        if (runStats.stored > 0 || runStats.rejected.length > 0) {
          renderSummary(runStats, stoppedEarly);
        }
        return;
      }
      if (!flushRes.res.ok || !flushRes.data) {
        resetUnstoredToQueued();
        showError((flushRes.data && flushRes.data.error) || 'Failed to save the final batch.');
        if (runStats.stored > 0 || runStats.rejected.length > 0) {
          renderSummary(runStats, stoppedEarly);
        }
        return;
      }

      if (flushRes.data.flushedBatch) {
        applyFlushedBatch(flushRes.data.flushedBatch, runStats);
      }

      renderSummary(runStats, stoppedEarly);
    } catch (err) {
      resetUnstoredToQueued();
      showError(err instanceof Error ? err.message : 'Network error during upload.');
    } finally {
      uploading = false;
      els.progressBar.classList.add('hidden');
      updateAllRows();
      updateControls();
    }
  }

  async function closeLink() {
    if (!state || uploading || sessionGone) return;
    clearError();
    els.closeLinkBtn.disabled = true;
    els.summaryCloseBtn.disabled = true;
    try {
      const { res, data } = await apiJson('/batch/close', {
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
      if (!sessionGone) {
        els.summaryCloseBtn.disabled = false;
        updateControls();
      }
    }
  }

  // Event bindings
  els.dropZone.addEventListener('click', () => {
    if (!uploading && !sessionGone) els.fileInput.click();
  });

  els.dropZone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !uploading && !sessionGone) {
      e.preventDefault();
      els.fileInput.click();
    }
  });

  els.dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!uploading && !sessionGone) els.dropZone.classList.add('drag-active');
  });

  els.dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!uploading && !sessionGone) els.dropZone.classList.add('drag-active');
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
    if (!uploading && !sessionGone) els.fileInput.click();
  });

  els.clearQueueBtn.addEventListener('click', () => {
    if (!uploading) clearQueue();
  });

  els.gallerySearch.addEventListener('input', renderGalleries);

  els.captionInput.addEventListener('input', () => {
    els.captionCount.textContent = `${els.captionInput.value.length} / 500`;
  });

  els.startUploadBtn.addEventListener('click', () => {
    void runUpload();
  });

  els.stopBtn.addEventListener('click', () => {
    stopRequested = true;
    els.stopBtn.disabled = true;
    els.stopBtn.textContent = 'Stopping after current file…';
  });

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
    if (uploading) {
      e.preventDefault();
      e.returnValue = '';
      return;
    }
    for (const item of queue) revokeItemUrl(item);
  });

  void loadState(false);
})();
