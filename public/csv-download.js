'use strict';

// Shared by every page with an export button. Tailnet mode refuses direct visits
// to /api/, so the file is fetched and saved from the page.
async function downloadCsv(url, button, status) {
  if (button.disabled) return;
  // The iOS app defines window.sovereign. It drops downloads without an error.
  if (window.sovereign) {
    status.textContent = 'The iOS app can’t save files yet. Open Family Pulse in a browser to export.';
    return;
  }
  button.disabled = true;
  status.textContent = 'Preparing export…';
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `Export failed (${response.status}). Please try again.`);
    }
    const blobUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1]
      || 'familypulse-export.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Let browsers consume the object URL before releasing its memory.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    status.textContent = window.PulsePrivacy?.isEnabled()
      ? 'Export downloaded. Privacy mode doesn’t hide amounts in the file, so store it securely.'
      : 'Export downloaded. Store it securely.';
  } catch (err) {
    status.textContent = err.message || 'Export failed. Please try again.';
  } finally {
    button.disabled = false;
  }
}
