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
  let nextItemId = 1;
  let selectedGalleries = new Set();
  let uploading = false;
  let stopRequested = false;
  let sessionGone = false;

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
        item.status = 'queued';
        item.serverId = null;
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
    renderQueue();
    updateControls();
  }

  function addFiles(fileList) {
    if (!fileList || !fileList.length || uploading || sessionGone) return;
    clearError();
    els.summaryCard.classList.add('hidden');

    for (const file of fileList) {
      const video = isVideoFile(file);
      const image = !video && isImageFile(file);
      const objectUrl = image ? URL.createObjectURL(file) : null;
      queue.push({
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
      });
    }
    renderQueue();
    updateControls();
  }

  function removeItem(localId) {
    if (uploading) return;
    const idx = queue.findIndex((item) => item.localId === localId);
    if (idx === -1) return;
    revokeItemUrl(queue[idx]);
    queue.splice(idx, 1);
    renderQueue();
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

  function renderQueue() {
    els.queueList.textContent = '';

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

    for (const item of queue) {
      const li = document.createElement('li');
      li.className = 'queue-item';
      const warning = itemWarning(item);
      if (item.status === 'stored') li.classList.add('is-done');
      else if (item.status === 'skipped') li.classList.add('is-error');
      else if (warning) li.classList.add('is-warning');

      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      if (item.objectUrl) {
        const img = document.createElement('img');
        img.src = item.objectUrl;
        img.alt = '';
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
      nameInput.disabled = uploading || item.status !== 'queued';
      nameInput.setAttribute('aria-label', `Name for ${item.file.name}`);
      nameInput.addEventListener('input', () => {
        item.customName = nameInput.value;
      });

      const meta = document.createElement('div');
      meta.className = 'file-meta';
      meta.textContent = `${item.file.name} · ${formatSize(item.file.size)}`;

      body.appendChild(nameInput);
      body.appendChild(meta);

      if (warning && item.status === 'queued') {
        const warnEl = document.createElement('div');
        warnEl.className = 'file-warning';
        warnEl.textContent = warning;
        body.appendChild(warnEl);
      }

      const statusRow = document.createElement('div');
      statusRow.className = 'status-row';
      const statusBadge = document.createElement('span');
      const info = badgeInfo(item);
      statusBadge.className = info.cls ? `badge ${info.cls}` : 'badge';
      statusBadge.textContent = info.text;
      statusRow.appendChild(statusBadge);
      body.appendChild(statusRow);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'remove-btn';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `Remove ${item.file.name}`);
      removeBtn.disabled = uploading;
      removeBtn.addEventListener('click', () => removeItem(item.localId));

      li.appendChild(thumb);
      li.appendChild(body);
      li.appendChild(removeBtn);
      els.queueList.appendChild(li);
    }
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
      const item = queue.find((q) => q.serverId === img.id);
      if (item) {
        item.status = 'stored';
        item.storedName = img.name;
      }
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
    renderQueue();
    els.workspace.classList.remove('hidden');
    updateControls();
    return true;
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
      const startRes = await apiJson('/batch/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': state.csrfToken,
        },
        body: JSON.stringify({
          galleryIds: [...selectedGalleries],
          caption: els.captionInput.value,
          storagePlaceKey: state.storage.placeKey,
        }),
      });

      if (startRes.res.status === 401) {
        showExpired();
        return;
      }
      if (startRes.res.status === 409 && startRes.data && startRes.data.code === 'STORAGE_CHANGED') {
        if (startRes.data.storage) {
          state.storage = startRes.data.storage;
          updateHeader();
          renderQueue();
        }
        showStorageChanged(startRes.data.error || 'Your storage destination changed.');
        return;
      }
      if (!startRes.res.ok || !startRes.data) {
        showError((startRes.data && startRes.data.error) || 'Could not start batch upload.');
        return;
      }

      const runId = startRes.data.runId;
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
          renderQueue();
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          continue;
        }

        item.status = 'uploading';
        renderQueue();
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
          renderQueue();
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
          renderQueue();
          showStorageChanged(fileRes.data.error || 'Your storage destination changed during upload.');
          return;
        }
        if (!fileRes.res.ok || !fileRes.data) {
          item.status = 'skipped';
          item.statusDetail = (fileRes.data && fileRes.data.error) || `Upload failed (${fileRes.res.status})`;
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
          processed += 1;
          renderQueue();
          updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
          continue;
        }

        const result = fileRes.data;
        if (result.status === 'rejected') {
          item.status = 'skipped';
          item.statusDetail = result.reason || 'Rejected';
          runStats.rejected.push({ filename: item.file.name, reason: item.statusDetail });
        } else {
          item.serverId = result.id;
          item.status = result.status === 'stored' ? 'stored' : 'cleaned';
          if (Array.isArray(result.flushedBatches)) {
            for (const batch of result.flushedBatches) {
              applyFlushedBatch(batch, runStats);
            }
          }
        }

        processed += 1;
        renderQueue();
        updateProgress(processed, toUpload.length, runStats.stored, runStats.batches);
      }

      const flushRes = await apiJson('/batch/flush', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': state.csrfToken,
        },
        body: JSON.stringify({ runId }),
      });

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
        renderQueue();
        showStorageChanged(flushRes.data.error || 'Your storage destination changed before saving the final batch.');
        return;
      }
      if (!flushRes.res.ok || !flushRes.data) {
        resetUnstoredToQueued();
        renderQueue();
        showError((flushRes.data && flushRes.data.error) || 'Failed to save the final batch.');
        return;
      }

      if (flushRes.data.flushedBatch) {
        applyFlushedBatch(flushRes.data.flushedBatch, runStats);
      }

      renderQueue();
      renderSummary(runStats, stoppedEarly);
    } catch (err) {
      resetUnstoredToQueued();
      showError(err instanceof Error ? err.message : 'Network error during upload.');
    } finally {
      uploading = false;
      els.progressBar.classList.add('hidden');
      renderQueue();
      updateControls();
    }
  }

  async function closeLink() {
    if (!state || uploading || sessionGone) return;
    try {
      await fetch('/batch/close', {
        method: 'POST',
        headers: { 'X-CSRF-Token': state.csrfToken },
      });
    } catch {
      // Ignore network errors when closing.
    }
    clearQueue();
    showExpired('This batch upload link has been closed. Run /batch-upload in Discord if you need another.');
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
