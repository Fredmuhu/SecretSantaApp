// Platform layer: talks to the Android app (window.AndroidBridge) when running inside it,
// and falls back to normal browser APIs otherwise, so index.html can also be opened in a
// desktop browser for quick UI testing.
(function () {
  'use strict';

  const bridge = window.AndroidBridge;
  const isAndroid = !!(bridge && typeof bridge.isAndroid === 'function' && bridge.isAndroid());
  // iPadOS reports itself as a Mac, so also check for a touch screen.
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /** Where saved files end up, in words, for prompts and messages. */
  const saveLocationHint = isAndroid
    ? 'Downloads/SecretSanta on this phone'
    : isIOS
      ? 'the place you pick next (tap "Save to Files" to keep it on this iPad)'
      : "your browser's Downloads folder";

  let seq = 0;
  const pending = {};

  // Called by NativeBridge.kt.
  window.NativeCallbacks = {
    onFilePicked(id, ok, name, text, error) {
      const p = pending[id];
      if (!p) return;
      delete pending[id];
      if (ok) p.resolve({ name, text });
      else p.reject(new Error(error || 'Could not open file'));
    },
    onFileSaved(id, ok, location, shareUri, error) {
      const p = pending[id];
      if (!p) return;
      delete pending[id];
      if (ok) p.resolve({ location, shareUri });
      else p.reject(new Error(error || 'Could not save file'));
    }
  };

  function track(prefix) {
    const id = prefix + (++seq) + '-' + Date.now();
    const promise = new Promise((resolve, reject) => { pending[id] = { resolve, reject }; });
    return { id, promise };
  }

  /** Lets the user pick a file. Resolves { name, text }. Rejects with message 'cancelled' on cancel. */
  function pickFile(accept) {
    if (isAndroid) {
      const t = track('pick');
      bridge.pickFile(t.id);
      return t.promise;
    }
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      if (accept) input.accept = accept;
      // Safari is more reliable when the input is part of the page.
      input.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.appendChild(input);
      input.onchange = () => {
        input.remove();
        const file = input.files && input.files[0];
        if (!file) { reject(new Error('cancelled')); return; }
        const reader = new FileReader();
        reader.onload = () => resolve({ name: file.name, text: String(reader.result) });
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.readAsText(file);
      };
      input.click();
    });
  }

  /** Saves a text file to Downloads/SecretSanta. Resolves { location, shareUri }. */
  function saveFile(fileName, mimeType, content) {
    if (isAndroid) {
      const t = track('save');
      bridge.saveFile(t.id, fileName, mimeType, content);
      return t.promise;
    }
    // iPad/iPhone: open the share sheet with the file ("Save to Files", AirDrop, WhatsApp, Mail…).
    // Plain downloads are unreliable in a Home Screen web app on iOS.
    if (isIOS && navigator.canShare && typeof File === 'function') {
      try {
        const file = new File([content], fileName, { type: mimeType });
        if (navigator.canShare({ files: [file] })) {
          return navigator.share({ files: [file], title: fileName }).then(
            () => ({ location: 'the place you picked', shareUri: '' }),
            err => {
              if (err && err.name === 'AbortError') throw new Error('cancelled');
              return downloadFile(fileName, mimeType, content);
            });
        }
      } catch (e) { /* fall through to a normal download */ }
    }
    return downloadFile(fileName, mimeType, content);
  }

  function downloadFile(fileName, mimeType, content) {
    const blob = new Blob([content], { type: mimeType + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return Promise.resolve({ location: isIOS ? 'the Downloads folder in the Files app' : 'your Downloads folder', shareUri: '' });
  }

  function shareFile(shareUri, mimeType, title) {
    if (isAndroid && shareUri) bridge.shareFile(shareUri, mimeType, title || 'Secret Santa');
  }

  /** Opens the share sheet (WhatsApp, SMS, email...). Returns false if sharing isn't available. */
  function shareText(text, title) {
    if (isAndroid) { bridge.shareText(text, title || 'Secret Santa'); return true; }
    if (navigator.share) { navigator.share({ title, text }).catch(() => {}); return true; }
    return false;
  }

  async function copyText(text) {
    if (isAndroid) return bridge.copyText(text);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  function vibrate(ms) {
    if (isAndroid) bridge.vibrate(ms);
    else if (navigator.vibrate) navigator.vibrate(ms);
  }

  /** Durable key/value storage on the phone (null in a desktop browser). */
  const store = isAndroid && typeof bridge.storeGet === 'function' ? {
    get(key) { const v = bridge.storeGet(key); return v == null ? null : String(v); },
    set(key, value) { return bridge.storeSet(key, value); },
    remove(key) { return bridge.storeRemove(key); }
  } : null;

  window.Native = { isAndroid, isIOS, saveLocationHint, pickFile, saveFile, shareFile, shareText, copyText, vibrate, store };
})();
