const batchPath = document.querySelector('meta[name="batch-path"]')?.getAttribute('content');
if (batchPath) window.location.replace(batchPath);
