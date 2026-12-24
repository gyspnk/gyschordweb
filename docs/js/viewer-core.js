/* Auto-merged runtime source. Legacy split snapshot archived under archive/docs-js/legacy. */

/* SOURCE: 07-pdf-viewer.js */
// --- 6. PDF Viewer ---

// ── Pemulihan mandiri runtime PDF ──
// Gejala: setelah lama tak dibuka, "PDF gagal muat" terus-menerus sampai
// hard refresh / hapus data situs. Penyebab: entri rusak di Cache API untuk
// modul pdf.mjs / pdf.worker.mjs (dulu dilayani cache-first selamanya).
// Solusi: purge entri cache tsb via service worker, lalu reload satu kali.
function _postSwMessage(msg) {
  return new Promise((resolve) => {
    try {
      if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
        resolve(null);
        return;
      }
      var ch = new MessageChannel();
      var timer = setTimeout(() => resolve(null), 1500);
      ch.port1.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data);
      };
      navigator.serviceWorker.controller.postMessage(msg, [ch.port2]);
    } catch (_e) {
      resolve(null);
    }
  });
}

async function _recoverPdfStack(force) {
  // Anti-loop: batasi JUMLAH pemulihan per sesi tab + jarak minimum antar
  // percobaan. Dulu hanya 1x / 2 menit; bila cache belum benar-benar bersih,
  // pemulihan berhenti dan aplikasi terasa "mati total" sampai user menghapus
  // data situs. Sekarang sampai 3x dengan jeda pendek, plus fallback purge
  // langsung dari halaman (tak bergantung service worker).
  let attempts = 0;
  let lastAt = 0;
  try {
    attempts = parseInt(sessionStorage.getItem("gys-pdf-recover-count") || "0", 10);
    lastAt = parseInt(sessionStorage.getItem("gys-pdf-recover-at") || "0", 10);
  } catch (_e) {}
  const now = Date.now();
  const MAX_ATTEMPTS = 3;
  const MIN_GAP_MS = 4000;
  if (!force) {
    if (attempts >= MAX_ATTEMPTS) return false;
    if (lastAt && now - lastAt < MIN_GAP_MS) return false;
  }
  try {
    sessionStorage.setItem("gys-pdf-recover-count", String(attempts + 1));
    sessionStorage.setItem("gys-pdf-recover-at", String(now));
  } catch (_e2) {}

  const needles = ["pdf.mjs", "pdf.worker.mjs"];

  // 1) Purge lewat service worker (semua cache Cache API).
  await _postSwMessage({ type: "PURGE_URLS", urls: needles });

  // 2) Fallback langsung dari halaman — berfungsi walau SW tak menjawab.
  try {
    if (typeof caches !== "undefined" && caches.keys) {
      const names = await caches.keys();
      await Promise.all(
        names.map(async (name) => {
          const cache = await caches.open(name);
          const reqs = await cache.keys();
          await Promise.all(
            reqs.map((req) => {
              const u = req.url || "";
              return needles.some((n) => u.indexOf(n) !== -1)
                ? cache.delete(req)
                : Promise.resolve(false);
            }),
          );
        }),
      );
    }
  } catch (_e3) {}

  console.warn("[PDF] Cache PDF.js dibersihkan — memuat ulang otomatis...");
  return true;
}

function _pdfLibIsBroken() {
  try {
    const lib =
      (typeof gysGetPdfjsLib === "function" ? gysGetPdfjsLib() : null) ||
      (typeof window !== "undefined" ? window.pdfjsLib : null);
    if (!lib || typeof lib.getDocument !== "function") return true;
    // Setiap kali dipanggil, pastikan workerSrc benar. Ini menutup celah race
    // (pdf.mjs selesai dimuat setelah bundle) yang dulu membuat PDF gagal muat.
    if (typeof gysEnsurePdfjsWorkerSrc === "function") {
      return !gysEnsurePdfjsWorkerSrc(lib);
    }
    return false;
  } catch (_e) {
    return true;
  }
}

// Deteksi kegagalan yang berasal dari LIBRARY/runtime PDF.js (worker, versi
// API↔Worker tak cocok, modul gagal dimuat) — bukan dari file PDF tertentu.
// Hanya jenis ini yang layak memicu purge cache + reload seluruh aplikasi.
function _isPdfLibraryError(reason) {
  try {
    if (_pdfLibIsBroken()) return true;
    const name = (reason && reason.name) || "";
    if (name === "WorkerException" || name === "AbortException") return true;
    const msg = String((reason && (reason.message || reason)) || reason || "");
    return /worker|fake worker|dynamically imported module|importing a module|API version|GlobalWorkerOptions|Setting up fake worker/i.test(
      msg,
    );
  } catch (_e) {
    return false;
  }
}

// Reset penghitung pemulihan PDF setelah PDF berhasil dimuat, sehingga
// gangguan lain di masa depan tetap boleh memicu pemulihan lagi.
function _resetPdfRecovery() {
  try {
    sessionStorage.removeItem("gys-pdf-recover-count");
    sessionStorage.removeItem("gys-pdf-recover-at");
  } catch (_e) {}
}

// Lebar judul tujuan yang menunggu dianimasikan saat fade-in.
// Morfing lebar (`width`) dianimasikan di MAIN THREAD, bukan compositor.
// Kalau dimulai sebelum render, raster kanvas PDF (~0,2-0,3 s) memblokir main
// thread sehingga animasinya tak pernah terlihat (lebar langsung melompat),
// lalu dipotong oleh reset style inline. Karena itu lebar lama ditahan dulu,
// dan animasinya baru dijalankan ketika render sudah selesai.
let _pendingTitleMorph = null;
// Only a completed PDF + chord render may use the same-song fast path.
// MIDI can become ready while the previous PDF is still on screen.
let _renderedPdfHref = null;

async function openPdfViewer(songId, backgroundLoad = false) {
  // Guard against rapid prev/next navigation: each call gets a generation number.
  // After the animation delay, stale calls (superseded by a newer navigation) abort
  // before touching any shared audio/MIDI/PDF state, preventing race conditions.
  const thisOpenGeneration = ++_openPdfViewerGeneration;
  // Lebar kotak judul ditahan di ukuran lama selama layar blank, lalu dianimasikan
  // ke ukuran judul baru pada langkah fade-in (lihat komentar di sana).
  _pendingTitleMorph = null;

  currentSongIndex = parseInt(songId, 10);
  localStorage.setItem("GysLastPlayedSongIndex", currentSongIndex);
  const song = pujianItems[currentSongIndex];
  if (!song) return;

  const _wasViewerActive = document.body.classList.contains('viewer-active');
  const _isInitialOpenFromList = !_wasViewerActive && !backgroundLoad;

  // Mark body as viewer-active IMMEDIATELY so the mini player hides before
  // any async delays (avoids race with syncMiniPlayerUI's 500ms interval).
  if (!backgroundLoad) {
    document.body.classList.add('viewer-active');
    document.body.removeAttribute('data-page');
    const miniPlayer = document.getElementById('mini-player');
    if (miniPlayer) miniPlayer.classList.add('is-hidden');
  }

  // Determine early if this is the same song that is already loaded and rendered.
  let _earlyRawUrl = song.fileHref;
  if (_earlyRawUrl) {
    _earlyRawUrl = _earlyRawUrl.replace(/\/pdf\//i, "/midi/").replace(/\.pdf$/i, ".mid");
  }
  const _earlyIsSameSong = window._midiCurrentlyLoadedRawUrl === _earlyRawUrl;
  // If the same song is already decoded and the canvas is still rendered, we can
  // skip the heavy PDF re-load/render to avoid audio jank during the transition.
  const _canReuseDoc = _earlyIsSameSong && !!pdfDoc &&
    _renderedPdfHref === song.fileHref;
  if (!_canReuseDoc) {
    _renderedPdfHref = null;
    loadedChordBase = undefined;
    if (typeof setChordStatus === "function") setChordStatus("loading");
  }

  // Detect whether the target MIDI is already preloaded with the exact
  // transpose/instrument profile we are about to load. If yes, avoid blocking
  // the MIDI activation path on UI delay or PDF tempo parsing.
  let _earlyTargetIsPreloaded = false;
  if (!_earlyIsSameSong && _earlyRawUrl && typeof MidiEngine !== "undefined") {
    let _earlyInstrumentValue = -1;
    if (prefs && prefs.midiInstrument !== undefined) {
      _earlyInstrumentValue = parseInt(prefs.midiInstrument, 10);
    }
    const _earlyTranspose = _resolveLoadTranspose(song, _earlyRawUrl, _earlyInstrumentValue);
    const _earlyInstForCheck = _earlyInstrumentValue >= 0 ? _earlyInstrumentValue : -1;
    _earlyTargetIsPreloaded = MidiEngine.hasPreloaded(_earlyRawUrl, _earlyTranspose, _earlyInstForCheck);
  }

  if (!_earlyIsSameSong && _earlyRawUrl) {
    window.isMidiSwitching = true;
    window._midiCurrentlyLoadedRawUrl = "";
    window._midiKnownDuration = 0;
    window._midiLoadingRawUrl = _earlyRawUrl;
    window._midiLoadingSongTitle = song.judul;
    window._midiLastSeekValue = 0;
    resetMidiState({ keepAvailable: true, keepEngineState: true });
    syncSeekbarUI(0, 0);
    if (midiPreloadBar) midiPreloadBar.style.display = _earlyTargetIsPreloaded ? "none" : "block";
    if (midiPreloadFill) midiPreloadFill.style.width = "0%";
    if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();
    if (typeof scheduleLayoutCollisionCheck === 'function') {
      scheduleLayoutCollisionCheck();
    } else if (typeof checkLayoutCollisions === "function") {
      checkLayoutCollisions();
    }
  }

  // Start fetching PDF immediately to overlap network with transition
  // (skipped when we can reuse the existing decoded document)
  // Cache decoded doc: bila PDF ini pernah dibuka & masih di cache LRU,
  // pakai dokumen yang sudah di-decode (hemat proses berat PDF.js).
  const _cachedDoc = _canReuseDoc ? null : _takeCachedDecodedPdf(song.fileHref);
  // A first tap can race the mini player's lazy import. Only recover after
  // the import settles, never while a healthy module is still downloading.
  if (typeof gysLoadPdfjs === "function") {
    try {
      await gysLoadPdfjs();
    } catch (error) {
      console.error("PDF.js gagal dimuat", error);
    }
  }
  if (_openPdfViewerGeneration !== thisOpenGeneration) return;
  if (_pdfLibIsBroken()) {
    if (!backgroundLoad && await _recoverPdfStack() && _openPdfViewerGeneration === thisOpenGeneration) {
      window.location.reload();
    } else if (!backgroundLoad && _openPdfViewerGeneration === thisOpenGeneration) {
      showToast("PDF gagal dimuat. Coba buka kembali lagu.", "error");
    }
    return;
  }
  const pdfOptions = {
    url: song.fileHref,
    standardFontDataUrl: globalThis.PDFJS_STANDARD_FONTS_URL,
  };
  const loadingTask =
    _canReuseDoc || _cachedDoc ? null : pdfjsLib.getDocument(pdfOptions);
  if (loadingTask) {
    if (activePdfLoadingTask && activePdfLoadingTask !== loadingTask) {
      try { activePdfLoadingTask.destroy(); } catch (_err) {}
    }
    activePdfLoadingTask = loadingTask;
    activePdfLoadingGeneration = thisOpenGeneration;
  }
  function abortStaleOpen() {
    if (_openPdfViewerGeneration === thisOpenGeneration) return false;
    if (loadingTask) {
      try { loadingTask.destroy(); } catch (_err) {}
    }
    return true;
  }

  // Begin stopping MIDI audio on manual navigation — before the animation wait —
  // so audio stops cleanly. The actual load happens later in the main path.
  if (!_earlyIsSameSong && window._manualNavigation && typeof MidiEngine !== 'undefined' && MidiEngine.isPlaying()) {
    MidiEngine.stop();
  }

  // Instantly hide MIDI panel BEFORE any animation delay to prevent flickering.
  // The no-transition class suppresses CSS transitions so the panel disappears immediately.
  if (typeof midiPanel !== "undefined" && midiPanel && typeof midiToggleBtn !== "undefined" && midiToggleBtn) {
    midiPanel.classList.add('no-transition');
    midiToggleBtn.setAttribute("aria-expanded", "false");
  }

  if (!_canReuseDoc) {
    const activeCanvas = document.querySelector(".canvas-wrapper") || canvasWrapper;
    if (activeCanvas) {
      canvasWrapper = activeCanvas;
    }

    if (_isInitialOpenFromList) {
      // ── BUKA PERTAMA DARI LIST: State Blank langsung (tanpa fade-out lagu lama) ──
      songTitleWrapper.classList.add("is-navigating");
      canvasWrapper.classList.add("is-navigating");
      pdfViewerTitle.textContent = song.judul;
      pdfViewerNumber.textContent = `No. ${song.nomor}`;
      fitViewerTitle();
    } else {
      // ── NAVIGASI INTRA-VIEWER (Next/Prev/Playlist): blank seketika → fade in ──
      // Blank-nya instan (CSS mematikan transition saat `is-navigating`), jadi
      // tidak ada tunggu tetap di sini. Dulu ada dua tunggu mati:
      //   • setTimeout(260) untuk menunggu animasi fade-out lama, dan
      //   • setTimeout(280) untuk menunggu morphing lebar kotak judul,
      // total ~0,5 s layar blank. PDF sudah mulai di-fetch sejak awal fungsi,
      // jadi menghapus tunggu ini membuat render konten baru mulai jauh lebih awal.
      songTitleWrapper.classList.add("is-navigating");
      canvasWrapper.classList.add("is-navigating");

      // Abort if a newer navigation started.
      if (_openPdfViewerGeneration !== thisOpenGeneration) {
        if (loadingTask) {
          try { loadingTask.destroy(); } catch (_err) {}
        }
        return;
      }

      // 2) Morphing Resize untuk kotak judul & pergeseran tombol navigasi secara mulus
      if (songTitleWrapper && pdfViewerTitle && pdfViewerNumber) {
        const oldWidth = songTitleWrapper.getBoundingClientRect().width;

        pdfViewerTitle.textContent = song.judul;
        pdfViewerNumber.textContent = `No. ${song.nomor}`;
        fitViewerTitle();

        songTitleWrapper.style.width = 'auto';
        songTitleWrapper.style.maxWidth = 'none';
        songTitleWrapper.style.flex = '0 1 auto';
        const targetWidth = songTitleWrapper.getBoundingClientRect().width;
        // Kembalikan batas lebar alami (max-width dari CSS) supaya pill tidak
        // melebar melebihi kebiasaan selama layar blank / animasi judul.
        songTitleWrapper.style.maxWidth = '';

        if (oldWidth > 0 && targetWidth > 0 && Math.abs(oldWidth - targetWidth) >= 1) {
          // Tahan lebar lama dulu; animasi ke `targetWidth` baru dijalankan pada
          // langkah fade-in agar tidak macet di belakang raster kanvas (lihat
          // _pendingTitleMorph).
          songTitleWrapper.style.width = `${oldWidth}px`;
          void songTitleWrapper.offsetWidth; // Force reflow
          _pendingTitleMorph = { targetWidth };
        }
      }
    }
  } else {
    pdfViewerTitle.textContent = song.judul;
    pdfViewerNumber.textContent = `No. ${song.nomor}`;
    fitViewerTitle();
  }

  if (!backgroundLoad && !document.body.classList.contains("viewer-active")) {
    document.body.classList.add("viewer-active");
  }

  // Check header layout collisions once viewer is active
  if (typeof scheduleLayoutCollisionCheck === 'function') {
    scheduleLayoutCollisionCheck();
  } else if (typeof checkLayoutCollisions === "function") {
    checkLayoutCollisions();
  }

  let rawUrl = song.fileHref;
  if (rawUrl) {
    rawUrl = rawUrl.replace(/\/pdf\//i, "/midi/").replace(/\.pdf$/i, ".mid");
  }
  const isSameSong = window._midiCurrentlyLoadedRawUrl === rawUrl;

  if (!isSameSong) {
    let songTempoForLoad = _getSongTargetTempoBpm(song);
    if (!_canReuseDoc && loadingTask) {
      // Do not block the foreground MIDI load on PDF text extraction. Waiting
      // here makes the selected song appear stuck on the previous MIDI until
      // PDF parsing finishes. Warm tempo/transpose caches in the background and
      // update UI tempo only if this navigation is still current.
      _resolveSongTempoForLoad(song, loadingTask).then(function (resolvedTempo) {
        if (_openPdfViewerGeneration !== thisOpenGeneration) return;
        if (typeof setCurrentSongTempo === "function") {
          setCurrentSongTempo(resolvedTempo, {
            resetCurrent: true,
            skipApply: true,
          });
        }
      }).catch(function () {});
    }
    if (typeof setCurrentSongTempo === "function") {
      setCurrentSongTempo(songTempoForLoad, {
        resetCurrent: true,
        // The MIDI engine still owns the previous song at this point. Applying
        // tempo here would re-render the old MIDI and block the new song load.
        skipApply: true,
      });
    }

    chordConfig = createDefaultChordConfig();
    noteChordConfig = createDefaultNoteChordConfig();
    pageNotesCache = {};
    // Reset transpose saat ganti lagu
    // For new songs, use cached default transpose profile (mol/black-key -> -1)
    // if natural-chords preference is enabled; otherwise keep neutral 0.
    transposeStep = _getSongTargetTranspose(song);
    updateTransposeUI();
  } else {
    // Keep existing chordConfig and transposeStep, but make sure UI matches
    if (typeof updateTransposeUI === "function") updateTransposeUI();
  }

  // Setup MIDI Player
  if (midiToggleBtn) {
    const wasForcedNext = window._forceAutoPlayNext === true;
    const wasPlayingGlobal =
      (typeof MidiEngine !== 'undefined' && MidiEngine.isPlaying()) ||
      window._forceAutoPlayNext === true;
    window._forceAutoPlayNext = false;

    if (isSameSong) {
      if (
        wasPlayingGlobal &&
        typeof window._verifyPlaylistModeForCurrentSong === "function"
      ) {
        window._verifyPlaylistModeForCurrentSong();
      }

      midiToggleBtn.style.display = "flex";
      document.getElementById('midi-collapse').classList.add('midi-available');
      if (typeof scheduleLayoutCollisionCheck === 'function') {
        scheduleLayoutCollisionCheck();
      } else if (typeof checkLayoutCollisions === 'function') {
        checkLayoutCollisions();
      }
      if (typeof midiPanel !== "undefined" && midiPanel) {
        // Close panel instantly (no CSS transition) to prevent flicker.
        // no-transition stays on — only removed by the toggle-button click handler
        // so that programmatic navigation never triggers the CSS open/close animation.
        midiPanel.classList.add('no-transition');
        midiToggleBtn.setAttribute("aria-expanded", "false");
      }

      const playIcon = document.getElementById("custom-play-icon");
      const midiPlayerEl = document.getElementById("custom-midi-player");
      if (playIcon) {
        playIcon.textContent = (typeof MidiEngine !== 'undefined' && MidiEngine.isPlaying()) ? "pause" : "play_arrow";
      }
      if (midiPlayerEl) {
        midiPlayerEl.classList.toggle("playing", typeof MidiEngine !== 'undefined' && MidiEngine.isPlaying());
      }
    } else {
      if (
        wasPlayingGlobal &&
        typeof window._verifyPlaylistModeForCurrentSong === "function"
      ) {
        window._verifyPlaylistModeForCurrentSong();
      }

      // Stop current playback
      if (typeof MidiEngine !== 'undefined' && MidiEngine.isPlaying()) {
        MidiEngine.stop();
      }
      window._manualNavigation = false;

      if (abortStaleOpen()) return;

      if (typeof MidiEngine === 'undefined') {
        window.isMidiSwitching = false;
        window._midiLoadingRawUrl = "";
        window._midiLoadingSongTitle = "";
        if (midiPreloadBar) midiPreloadBar.style.display = "none";
        syncSeekbarUI(0, 0);
        if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();
      } else {

        // Instantly collapse MIDI panel (no CSS transition) when switching songs.
        // Keep no-transition until MIDI load completes to prevent animation slip.
        if (typeof midiPanel !== "undefined" && midiPanel && midiToggleBtn) {
          midiPanel.classList.add('no-transition');
          midiToggleBtn.setAttribute("aria-expanded", "false");
        }

        // Keep the early pending state active while the real MIDI load starts.
        window.isMidiSwitching = true;
        window._midiCurrentlyLoadedRawUrl = "";
        window._midiKnownDuration = 0;

        // Cancel any pending swapTranspose calls from the previous song by bumping
        // the generation counter — stale swaps will detect the mismatch and abort.
        window._transposeSwapGeneration = (window._transposeSwapGeneration || 0) + 1;

        // Reset MIDI state (but preserve isMidiSwitching and midi-available to prevent flicker)
        resetMidiState({ keepAvailable: true, keepEngineState: true });
        window.isMidiSwitching = true;
        syncSeekbarUI(0, 0);
        window._midiLastSeekValue = 0;

        // Increment generation to cancel any in-flight MIDI loads from previous songs
        const thisGeneration = ++_midiLoadGeneration;

        // Resolve current instrument and the best matching preload transpose.
        let instrumentValue = -1;
        if (prefs && prefs.midiInstrument !== undefined) {
          instrumentValue = parseInt(prefs.midiInstrument, 10);
        }
        const currentTranspose = _resolveLoadTranspose(song, rawUrl, instrumentValue);
        if (transposeStep !== currentTranspose) {
          transposeStep = currentTranspose;
          if (typeof updateTransposeUI === "function") updateTransposeUI();
        }

        // Show progress bar only if this song is NOT already preloaded (exact match)
        const instForCheck = instrumentValue >= 0 ? instrumentValue : -1;
        const isPreloaded = MidiEngine.hasPreloaded(rawUrl, currentTranspose, instForCheck);
        if (midiPreloadBar && !isPreloaded) {
          midiPreloadBar.style.display = "block";
          midiPreloadFill.style.width = "0%";
        } else if (midiPreloadBar) {
          midiPreloadBar.style.display = "none";
        }

        // Foreground song selection must take priority over queued neighbor
        // preloads. Otherwise the worker can spend time rendering an unrelated
        // background MIDI while the selected pujian appears stuck/loading.
        if (!isPreloaded && typeof MidiEngine.cancelPreload === 'function') {
          MidiEngine.cancelPreload();
        }

        MidiEngine.loadMidi(rawUrl, {
          autoplay: wasForcedNext,
          transpose: currentTranspose,
          instrument: instrumentValue >= 0 ? instrumentValue : undefined,
          sourceLabel: song.judul,
          onProgress: function (pct) {
            if (midiPreloadFill) midiPreloadFill.style.width = pct + '%';
          }
        }).then(function (duration) {
          // Cancel if a newer song load has started
          if (_midiLoadGeneration !== thisGeneration || _openPdfViewerGeneration !== thisOpenGeneration) {
            return;
          }

          const engineDuration = MidiEngine.getDuration();
          if (!duration || engineDuration <= 0) {
            window._midiKnownDuration = 0;
            window.isMidiSwitching = false;
            window._midiLoadingRawUrl = "";
            window._midiLoadingSongTitle = "";
            if (midiPreloadBar) midiPreloadBar.style.display = "none";
            syncSeekbarUI(0, 0);
            if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();
            return;
          }

          // Mark as loaded only after a successful decode/render.
          window._midiCurrentlyLoadedRawUrl = rawUrl;
          window._midiLoadingRawUrl = "";
          window._midiLoadingSongTitle = "";

          if (midiPreloadFill) midiPreloadFill.style.width = "100%";
          if (midiPreloadBar) midiPreloadBar.style.display = "none";

          window._midiKnownDuration = engineDuration;
          syncSeekbarUI(0, engineDuration);
          window.isMidiSwitching = false;

          // no-transition stays on — only the toggle-button click removes it

          if (wasForcedNext) {
            customPlayIcon.textContent = "pause";
            document.getElementById("custom-midi-player").classList.add("playing");
          }

          // Immediately sync mini-player so title/state reflect the new song
          if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();

          // Predetermine next shuffle song and preload it in background
          _determineNextShuffleSong();
          _preloadNextSong();
        }).catch(function (err) {

          // Ignore stale failures from superseded loads.
          if (_midiLoadGeneration !== thisGeneration || _openPdfViewerGeneration !== thisOpenGeneration) return;

          console.warn("Gagal memuat MIDI:", err);
          window.isMidiSwitching = false;
          window._midiLoadingRawUrl = "";
          window._midiLoadingSongTitle = "";
          if (midiPreloadBar) midiPreloadBar.style.display = "none";
          syncSeekbarUI(0, 0);
          if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();
          // no-transition stays on — only the toggle-button click removes it
        });
      }

      // Set UI dropdown dengan preferensi yg ada
      if (
        prefs.midiInstrument &&
        typeof customInstrumentSelect !== "undefined" &&
        customInstrumentSelect
      ) {
        customInstrumentSelect.dataset.value = prefs.midiInstrument;
        var activeSf = (prefs && prefs.midiSoundfont) || MIDI_SF2_URL;
        var titleText = (typeof getSoundfontInstrumentLabel === 'function')
          ? getSoundfontInstrumentLabel(prefs.midiInstrument, activeSf)
          : 'Pilih Alat Musik';

        document
          .querySelectorAll("#cis-icon, #mini-cis-icon")
          .forEach((el) => (el.textContent = getMidiInstrumentIcon(prefs.midiInstrument, titleText)));
        if (typeof applyInstrumentLabelPresentation === 'function') {
          applyInstrumentLabelPresentation(titleText);
        } else {
          document
            .querySelectorAll("#cis-label, #mini-cis-label")
            .forEach((el) => (el.textContent = titleText));
        }

        var options = document.querySelectorAll(
          `.instrument-selector-wrapper .cis-option[data-val="${prefs.midiInstrument}"]`,
        );
        document
          .querySelectorAll(".instrument-selector-wrapper .cis-option")
          .forEach((opt) => opt.classList.remove("selected"));
        options.forEach((opt) => opt.classList.add("selected"));
      }

      midiToggleBtn.style.display = "flex";
      document.getElementById('midi-collapse').classList.add('midi-available');
      if (typeof scheduleLayoutCollisionCheck === 'function') {
        scheduleLayoutCollisionCheck();
      } else if (typeof checkLayoutCollisions === 'function') {
        checkLayoutCollisions();
      }
      if (typeof midiPanel !== "undefined" && midiPanel) {
        // Keep panel suppressed — no-transition persists until user clicks toggle.
        midiPanel.classList.add('no-transition');
        midiToggleBtn.setAttribute("aria-expanded", "false");
      }
    } // End of track matched guard
  }

  // Pertahankan state chord editor (jangan reset chordEditorEnabled = false)
  updateChordEditorUI();

  try {
    if (_canReuseDoc) {
      // Fast path: same song, pdfDoc already decoded, canvas already rendered.
      // Just restore the viewer UI without any PDF work — keeps audio seamless.
      [pageCountElPortrait, pageCountElLandscape].forEach((el) => {
        el.textContent = pdfDoc.numPages;
      });
      updateViewerUI();
      updateHideChordButton();
      updateSongNavButtons();
      fitViewerTitle();
      // canvasWrapper.is-navigating was never added in this path, but clear it defensively
      canvasWrapper.classList.remove("is-navigating");
      songTitleWrapper.classList.remove("is-navigating");
    } else {
      let loadedPdfDoc = _cachedDoc;
      if (!loadedPdfDoc) {
        loadedPdfDoc = await loadingTask.promise;
      }
      if (_openPdfViewerGeneration !== thisOpenGeneration) {
        try { loadedPdfDoc.destroy(); } catch (_err) {}
        return;
      }
      const previousPdfDoc = pdfDoc;
      pdfDoc = loadedPdfDoc;
      if (loadingTask && activePdfLoadingTask === loadingTask) {
        activePdfLoadingTask = null;
        activePdfLoadingGeneration = 0;
      }
      // Simpan ke cache decoded (dokumen lama tetap hidup untuk next/prev cepat)
      _cacheDecodedPdf(song.fileHref, pdfDoc);
      if (previousPdfDoc && previousPdfDoc !== pdfDoc) {
        // Jangan destroy jika masih disimpan di cache decoded
        const stillCached = Array.from(_decodedPdfCache.values()).some(
          (e) => e.doc === previousPdfDoc,
        );
        if (!stillCached) {
          try { previousPdfDoc.destroy(); } catch (_err) {}
        }
      }

      // Extract PDF Key — pakai hasil yang sudah di-cache bila ada (jalur
      // prefetch tetangga sudah menghitungnya di latar), sehingga getTextContent()
      // tidak perlu dijalankan lagi saat next/prev.
      const _metaCached =
        song && song.fileHref ? _pdfMetaByHref.get(song.fileHref) : null;
      if (_metaCached) {
        originalPdfKey = _metaCached.key;
        if (!isSameSong && typeof setCurrentSongTempo === "function") {
          setCurrentSongTempo(_metaCached.tempo, {
            resetCurrent: true,
            // Avoid an unnecessary render while/after the selected MIDI is
            // loading; base/current tempo state is enough for controls.
            skipApply: true,
          });
        }
      } else {
        try {
          const meta = await _extractPdfMetaFromDoc(pdfDoc);
          if (_openPdfViewerGeneration !== thisOpenGeneration) return;

          if (song && song.fileHref) {
            _pdfMetaByHref.set(song.fileHref, meta);
            _tempoByPdfHref.set(song.fileHref, meta.tempo);
          }
          if (!isSameSong && typeof setCurrentSongTempo === "function") {
            setCurrentSongTempo(meta.tempo, {
              resetCurrent: true,
              // Avoid an unnecessary render while/after the selected MIDI is
              // loading; base/current tempo state is enough for controls.
              skipApply: true,
            });
          }
          originalPdfKey = meta.key;
        } catch (err) {
          console.warn(
            "Gagal mengekstrak teks PDF untuk mendeteksi nada dasar:",
            err,
          );
          originalPdfKey = null;
        }
      }

      [pageCountElPortrait, pageCountElLandscape].forEach((el) => {
        el.textContent = pdfDoc.numPages;
      });

      if (!_canReuseDoc) {
        // Muat konfigurasi chord sebelum render halaman agar marker chord
        // langsung terbentuk di DOM dan deteksi nada dasar akurat.
        try {
          await loadChordConfigurationForSong(song);
          if (_openPdfViewerGeneration !== thisOpenGeneration) return;
          if (typeof loadNoteChordConfiguration === "function") {
            pageNotesCache = {}; // Clear note cache for new song
            await loadNoteChordConfiguration(song);
            if (_openPdfViewerGeneration !== thisOpenGeneration) return;
            if (hasNoteAlignedChords()) {
              detectNoteAlignedFamilyChord();
            }
          }
        } catch (chordErr) {
          console.warn("Gagal memuat chord:", chordErr);
        }

        currentPageNum = 1;
        currentViewMode =
          pdfDoc.numPages > 1 && prefs.defaultTwoPage ? "double" : "single";
        currentScrollMode = prefs.defaultVerticalScroll
          ? "vertical"
          : "horizontal";
        currentScale = "page-fit";
      }

      updateViewerUI();

      // ── 3) Render halaman baru saat wrapper masih pudar (is-navigating) ──
      // renderPage menukar wrapper seketika; elemen baru mewarisi status is-navigating.
      await renderPage(currentPageNum);
      if (_openPdfViewerGeneration !== thisOpenGeneration) return;
      _renderedPdfHref = song.fileHref;

      // ── 4) Fade-IN: konten baru sudah siap sepenuhnya di DOM ──
      // Terapkan perubahan status tombol chord & transisi pergeseran box transpose saat konten baru mulai muncul
      if (typeof setChordStatus === "function") {
        setChordStatus(hasNoteAlignedChords() ? "ready" : "none");
      } else if (typeof updateHideChordButton === "function") {
        updateHideChordButton();
      }

      const pendingTitleMorph = _pendingTitleMorph;
      _pendingTitleMorph = null;
      if (songTitleWrapper && !pendingTitleMorph) {
        songTitleWrapper.style.width = '';
        songTitleWrapper.style.maxWidth = '';
        songTitleWrapper.style.flex = '';
        songTitleWrapper.style.transition = '';
      }
      void canvasWrapper.offsetWidth;
      // Commit lebar lama sebagai titik mula animasi (bila ada morfing).
      void songTitleWrapper.offsetWidth;
      if (songTitleWrapper && pendingTitleMorph) {
        // Morfing lebar dijalankan DI SINI: render sudah selesai sehingga main
        // thread bebas dan animasinya benar-benar terlihat (sebelumnya dimulai
        // sebelum render → macet di belakang raster kanvas → lebar melompat).
        songTitleWrapper.style.transition =
          'width 0.28s cubic-bezier(0.2, 0.8, 0.2, 1)';
        void songTitleWrapper.offsetWidth;
        songTitleWrapper.style.width = `${pendingTitleMorph.targetWidth}px`;

        // Lepas style inline setelah animasi selesai supaya layout alami
        // (max-width/flex CSS) berlaku kembali tanpa lompatan.
        const morphGeneration = thisOpenGeneration;
        setTimeout(() => {
          if (_openPdfViewerGeneration !== morphGeneration) return;
          if (!songTitleWrapper) return;
          songTitleWrapper.style.width = '';
          songTitleWrapper.style.maxWidth = '';
          songTitleWrapper.style.flex = '';
          songTitleWrapper.style.transition = '';
        }, 320);
      }
      await new Promise((r) => requestAnimationFrame(r));
      if (_openPdfViewerGeneration !== thisOpenGeneration) return;
      canvasWrapper.classList.remove("is-navigating");
      songTitleWrapper.classList.remove("is-navigating");

      updateSongNavButtons();
      fitViewerTitle();

      // Prefetch tetangga (dokumen PDF + payload chord) SEGERA setelah konten
      // muncul. Sebelumnya prefetch hanya jalan lewat antrean preload MIDI yang
      // baru selesai ~2 s kemudian, sehingga next/prev yang ditekan cepat masih
      // harus menanggung parse PDF.js (~0,75-0,87 s terukur di DPR HP).
      _scheduleNeighborAssetPrefetch();
    }
    // PDF berhasil dimuat sepenuhnya → reset penghitung pemulihan.
    _resetPdfRecovery();
  } catch (reason) {
    if (_openPdfViewerGeneration !== thisOpenGeneration || reason?.name === "RenderingCancelledException") {
      if (loadingTask) {
        try { loadingTask.destroy(); } catch (_err) {}
      }
      return;
    }
    viewerLoader.classList.remove("visible");
    if (typeof setChordStatus === "function") setChordStatus("none");
    songTitleWrapper.classList.remove("is-navigating");
    canvasWrapper.classList.remove("is-navigating");
    console.error(`Gagal memuat PDF: ${reason}`);

    // Bedakan jenis kegagalan supaya tidak "mematikan" seluruh aplikasi:
    //  • Kegagalan LIBRARY PDF.js (worker/versi API↔Worker/modul gagal dimuat)
    //    → purge cache + reload otomatis (self-healing). Ini penyebab klasik
    //    "PDF gagal terus, sembuh setelah hapus data situs".
    //  • Kegagalan ambil FILE PDF tertentu (jaringan/404) → JANGAN nuklir
    //    seluruh aplikasi; cukup beri pesan per-lagu.
    if (_isPdfLibraryError(reason)) {
      if (await _recoverPdfStack()) {
        window.location.reload();
        return;
      }
      alert("Gagal memuat komponen PDF. Silakan tutup lalu buka lagi aplikasi.");
    } else {
      alert("Gagal memuat PDF ini. Periksa koneksi lalu coba lagi.");
    }
    closePdfViewer();
  }
}

async function animateViewChange(renderFunction, duration = 220) {
  const activeCanvas = document.querySelector(".canvas-wrapper") || canvasWrapper;
  if (activeCanvas) {
    canvasWrapper = activeCanvas;
  }
  canvasWrapper.classList.add("is-navigating");
  await new Promise((resolve) => setTimeout(resolve, duration));
  if (renderFunction) await renderFunction();

  // Force a reflow to ensure the initial 'is-navigating' state is registered by the browser
  void canvasWrapper.offsetWidth;
  await new Promise((r) => requestAnimationFrame(r));

  canvasWrapper.classList.remove("is-navigating");
}

function updateCenteringAndOverflow() {
  if (canvasWrapper.scrollHeight > pdfViewerContent.clientHeight) {
    pdfViewerContent.classList.remove("vertically-centered");
  } else {
    pdfViewerContent.classList.add("vertically-centered");
  }

  if (canvasWrapper.scrollWidth > pdfViewerContent.clientWidth) {
    pdfViewerContent.classList.add("is-overflowing");
  } else {
    pdfViewerContent.classList.remove("is-overflowing");
  }
}

async function renderPage(num) {
  if (!pdfDoc) return;
  // Selection changes before the new PDF arrives. Resize/zoom must never
  // render the previous document with the new song's chord data/cache key.
  const songForRender = pujianItems[currentSongIndex];
  if (_getViewerPdfDocForSong(songForRender) !== pdfDoc) return;
  const requestId = ++renderRequestId;
  const renderGeneration = _openPdfViewerGeneration;
  const docForRender = pdfDoc;
  const urlForRender = _pdfDocumentUrls.get(docForRender);
  const isRenderStale = () => requestId !== renderRequestId || renderGeneration !== _openPdfViewerGeneration || docForRender !== pdfDoc;
  const oldWrapper = canvasWrapper;
  const nextWrapper = document.createElement("div");
  nextWrapper.className = oldWrapper.className
    .replace(/\s*pinch-preview/g, "")
    .replace(/\s*zoom-animating/g, "")
    .replace(/\s*zoom-staging/g, "")
    .replace(/\s*zoom-staging-overlay/g, "")
    .replace(/\s*zoom-fading-in-soft/g, "")
    .replace(/\s*zoom-old-fading-out/g, "")
    .replace(/\s*zoom-crossfade-in/g, "")
    .replace(/\s*zoom-hold-fixed/g, "");

  const renderSinglePageTask = async (pageNumToRender, scaleToUse) => {
    if (isRenderStale()) return null;
    const page = await docForRender.getPage(pageNumToRender);
    if (isRenderStale()) return null;
    const dpr = window.devicePixelRatio || 1;
    const finalRenderScale = scaleToUse * dpr;
    const viewport = page.getViewport({ scale: finalRenderScale });

    const cssWidth = viewport.width / dpr;
    const cssHeight = viewport.height / dpr;

    const pageContainer = document.createElement("div");
    pageContainer.className = "pdf-page-container";
    pageContainer.dataset.pageNum = String(pageNumToRender);
    pageContainer.style.width = `${cssWidth}px`;
    pageContainer.style.height = `${cssHeight}px`;

    const canvas = document.createElement("canvas");
    canvas.height = viewport.height;
    canvas.width = viewport.width;
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    const renderTask = page.render({ canvasContext: canvas.getContext("2d"), viewport });
    try {
      if (isRenderStale()) renderTask.cancel();
      await renderTask.promise;
    } catch (error) {
      if (error?.name === "RenderingCancelledException" || isRenderStale()) return null;
      throw error;
    }
    if (isRenderStale()) return null;

    // Extract notes for note-aligned chord editor
    if (typeof extractPageNotes === "function") {
      try {
        const noteData = await extractPageNotes(page, pageNumToRender, urlForRender);
        if (isRenderStale()) return null;
        pageNotesCache[pageNumToRender] = noteData;
      } catch (e) {
        if (isRenderStale()) return null;
        console.warn("Note extraction failed for page", pageNumToRender, e);
        pageNotesCache[pageNumToRender] = { notes: [], pageWidth: 0, pageHeight: 0 };
      }
    }

    // Use note-aligned chord layer if we have notes, otherwise fall back to grid
    const cachedNotes = pageNotesCache[pageNumToRender];
    let chordLayer;
    if (cachedNotes && cachedNotes.notes.length > 0 && typeof createNoteAlignedChordLayer === "function") {
      chordLayer = createNoteAlignedChordLayer(pageNumToRender, cachedNotes.notes);
    } else {
      chordLayer = createChordLayer(pageNumToRender);
    }
    pageContainer.appendChild(canvas);
    pageContainer.appendChild(chordLayer);

    return pageContainer;
  };

  if (currentScale === "page-fit") {
    const page1 = await docForRender.getPage(1);
    if (isRenderStale()) return;
    const viewport1 = page1.getViewport({ scale: 1 });
    const wrapperStyle = getComputedStyle(oldWrapper);
    const marginX = parseFloat(wrapperStyle.marginLeft || 0) + parseFloat(wrapperStyle.marginRight || 0);
    const marginY = parseFloat(wrapperStyle.marginTop || 0) + parseFloat(wrapperStyle.marginBottom || 0);
    const gap = parseFloat(wrapperStyle.columnGap || wrapperStyle.gap || 0) || 0;
    let containerWidth = Math.max(120, pdfViewerContent.clientWidth - marginX);
    const containerHeight = Math.max(120, pdfViewerContent.clientHeight - marginY);

    if (currentViewMode === "double" && docForRender.numPages > 1) {
      containerWidth = Math.max(120, (containerWidth - gap) / 2);
    }

    const scaleX = containerWidth / viewport1.width;
    const scaleY = containerHeight / viewport1.height;
    initialScale = Math.max(0.08, Math.min(scaleX, scaleY));
    currentScale = initialScale;
  }

  try {
    if (currentScrollMode === "vertical") {
      nextWrapper.classList.add("vertical-scroll");
      for (let i = 1; i <= docForRender.numPages; i += 1) {
        if (isRenderStale()) return;
        const pageContainer = await renderSinglePageTask(i, currentScale);
        if (!pageContainer || isRenderStale()) return;
        nextWrapper.appendChild(pageContainer);
      }
    } else {
      nextWrapper.classList.remove("vertical-scroll");

      const page1 = await renderSinglePageTask(num, currentScale);
      if (!page1 || isRenderStale()) return;
      nextWrapper.appendChild(page1);

      if (currentViewMode === "double" && num < docForRender.numPages) {
        const page2 = await renderSinglePageTask(num + 1, currentScale);
        if (!page2 || isRenderStale()) return;
        nextWrapper.appendChild(page2);
      }
    }

    if (isRenderStale()) return;

    if (zoomDeferInsert) {
      // During zoom: DON'T insert into DOM. Keep wrapper detached.
      // The caller (applyScaleAndRerender) will handle insertion.
    } else {
      oldWrapper.replaceWith(nextWrapper);
      canvasWrapper = nextWrapper;
      fitNoteChordLabels(nextWrapper);
    }

    nextWrapper.addEventListener("click", onChordLayerClick);
    // Also listen for note-aligned chord clicks
    if (typeof onNoteAlignedChordClick === "function") {
      nextWrapper.addEventListener("click", onNoteAlignedChordClick);
    }
    return nextWrapper;
  } catch (error) {
    if (error?.name === "RenderingCancelledException" || isRenderStale()) return;
    console.error("Gagal merender halaman:", error);
  } finally {
    viewerLoader.classList.remove("visible");
    updatePageIndicator(num);
    updatePageNavButtons();
    updateZoomIndicator();
    if (!zoomDeferInsert) {
      updateCenteringAndOverflow();
    }
  }
}

function onPrevPage() {
  if (currentPageNum <= 1) return;
  const step = currentViewMode === "double" ? 2 : 1;
  currentPageNum = Math.max(1, currentPageNum - step);
  animateViewChange(() => renderPage(currentPageNum));
}

function onNextPage() {
  if (currentPageNum >= pdfDoc.numPages) return;
  const step = currentViewMode === "double" ? 2 : 1;
  currentPageNum += step;
  animateViewChange(() => renderPage(currentPageNum));
}

async function onZoom(direction) {
  // Prevent zoom spam - only allow one zoom operation at a time
  if (!pdfDoc || zoomInProgress) return;

  try {
    zoomInProgress = true;

    if (currentScale === "page-fit") {
      currentScale = initialScale;
    }

    const percentStep = 25;
    const oldScale = currentScale;
    const currentPercent = (oldScale / initialScale) * 100;
    const minPercent = 100;
    const maxPercent = 800;

    let nextPercent = currentPercent;
    if (direction === "in") {
      nextPercent = Math.min(maxPercent, currentPercent + percentStep);
    } else {
      nextPercent = Math.max(minPercent, currentPercent - percentStep);
    }

    const newScale = initialScale * (nextPercent / 100);

    if (newScale === oldScale) return;

    const container = pdfViewerContent;
    const rect = container.getBoundingClientRect();
    const anchorClientX = rect.left + container.clientWidth / 2;
    const anchorClientY = rect.top + container.clientHeight / 2;

    await applyScaleAndRerender({
      oldScale,
      newScale,
      anchorClientX,
      anchorClientY,
      animatePreview: true,
    });
  } finally {
    zoomInProgress = false;
  }
}

async function resetZoomToDefault(anchorClientX, anchorClientY) {
  if (!pdfDoc || zoomInProgress) return;

  const oldScale =
    typeof currentScale === "number" ? currentScale : initialScale;
  const newScale = initialScale;
  if (!Number.isFinite(oldScale) || !Number.isFinite(newScale) || newScale <= 0)
    return;
  if (Math.abs(oldScale - newScale) < 0.005) {
    currentScale = newScale;
    updateZoomIndicator();
    return;
  }

  try {
    zoomInProgress = true;
    await applyScaleAndRerender({
      oldScale,
      newScale,
      anchorClientX,
      anchorClientY,
      animatePreview: true,
    });
    showZoomToast("Zoom direset ke 100%", "center_focus_strong");
  } finally {
    zoomInProgress = false;
  }
}

async function applyScaleAndRerender({
  oldScale,
  newScale,
  anchorClientX,
  anchorClientY,
  animatePreview = false,
}) {
  const container = pdfViewerContent;
  const containerWidth = container.clientWidth;
  const containerHeight = container.clientHeight;
  const rect = container.getBoundingClientRect();
  const localX = anchorClientX - rect.left;
  const localY = anchorClientY - rect.top;

  const zoomRatio = newScale / oldScale;
  const activeWrapper = canvasWrapper;

  // Clear any in-flight glide animation so bounding rect reads are accurate
  activeWrapper.style.transition = "";
  activeWrapper.style.transform = "";
  activeWrapper.style.transformOrigin = "";
  activeWrapper.classList.remove("pinch-preview", "wheel-preview", "zoom-animating");
  activeWrapper.getBoundingClientRect(); // force reflow

  // Compute anchor position relative to wrapper origin in document coordinates.
  const activeRect = activeWrapper.getBoundingClientRect();
  const wrapperBaseX = container.scrollLeft + (activeRect.left - rect.left);
  const wrapperBaseY = container.scrollTop + (activeRect.top - rect.top);
  const anchorWrapperX = container.scrollLeft + localX - wrapperBaseX;
  const anchorWrapperY = container.scrollTop + localY - wrapperBaseY;

  // --- Phase 1: Smooth CSS scale preview ---
  // This transform gives instant visual feedback while new content renders.
  if (animatePreview) {
    activeWrapper.classList.add("zoom-animating");
    activeWrapper.style.transformOrigin = `${anchorWrapperX}px ${anchorWrapperY}px`;
    activeWrapper.style.transform = `scale(${zoomRatio})`;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  currentScale = newScale;
  updateZoomIndicator();

  // --- Phase 2: Render new content into a DETACHED element ---
  // The old wrapper (with CSS scale transform) stays visible in the DOM.
  // The new wrapper is rendered completely off-DOM, so no layout interference.
  zoomDeferInsert = true;
  let newWrapper;
  try {
    newWrapper = await renderPage(currentPageNum);
  } finally {
    zoomDeferInsert = false;
  }

  if (newWrapper === activeWrapper || !newWrapper) {
    // Stale request — clean up preview
    activeWrapper.classList.remove("zoom-animating");
    activeWrapper.style.transform = "";
    activeWrapper.style.transformOrigin = "";
    updateCenteringAndOverflow();
    return;
  }

  // --- Phase 3: Atomic swap ---
  // All DOM mutations below are synchronous. The browser will NOT paint until
  // this synchronous block finishes, so the user sees a single-frame swap.

  // Save old visual state WITH preview transform still applied!
  // This perfectly captures the visual box the user sees on screen.
  const oldVisualRect = activeWrapper.getBoundingClientRect();

  // Remove CSS preview classes/styles from old wrapper (it's about to be replaced).
  activeWrapper.classList.remove("zoom-animating");
  activeWrapper.style.transform = "";
  activeWrapper.style.transformOrigin = "";

  // Swap: remove old, insert new.
  activeWrapper.replaceWith(newWrapper);
  canvasWrapper = newWrapper; // Update global reference
  fitNoteChordLabels(newWrapper);

  // Update centering/overflow classes BEFORE measuring (affects layout).
  updateCenteringAndOverflow();

  // Force layout so we can measure the new wrapper's position.
  const freshRect = container.getBoundingClientRect();
  const newWrapperRectBeforeScroll = newWrapper.getBoundingClientRect();
  const newBaseX =
    container.scrollLeft + (newWrapperRectBeforeScroll.left - freshRect.left);
  const newBaseY =
    container.scrollTop + (newWrapperRectBeforeScroll.top - freshRect.top);

  // Compute target scroll to keep the anchor point stable.
  const targetScrollX = newBaseX + anchorWrapperX * zoomRatio - localX;
  const targetScrollY = newBaseY + anchorWrapperY * zoomRatio - localY;

  const maxScrollX = Math.max(0, newWrapper.scrollWidth - containerWidth);
  const maxScrollY = Math.max(0, newWrapper.scrollHeight - containerHeight);
  const clampedTargetX = Math.min(Math.max(0, targetScrollX), maxScrollX);
  const clampedTargetY = Math.min(Math.max(0, targetScrollY), maxScrollY);

  container.scrollLeft = clampedTargetX;
  container.scrollTop = clampedTargetY;

  // The new scroll is set. Calculate where the new wrapper actually landed on screen.
  const newRect = newWrapper.getBoundingClientRect();

  // How much it shifted on screen compared to the visual preview
  const tx = oldVisualRect.left - newRect.left;
  const ty = oldVisualRect.top - newRect.top;

  // In theory the scale should be exactly 1, but we calculate it to ensure perfect overlap
  const scaleX = oldVisualRect.width / (newRect.width || 1);
  const scaleY = oldVisualRect.height / (newRect.height || 1);

  // If there is ANY layout shift (e.g. snapping to center, clamping), glide it!
  // We animate on both zoom-in and zoom-out to ensure layout shifts are smooth.
  if (Math.abs(tx) > 1 || Math.abs(ty) > 1 || Math.abs(scaleX - 1) > 0.01) {
    // "Invert": stretch and move the new wrapper back to exactly cover the visual preview
    newWrapper.style.transition = "none";
    newWrapper.style.transformOrigin = "0 0";
    newWrapper.style.transform = `translate(${tx}px, ${ty}px) scale(${scaleX}, ${scaleY})`;

    // Force browser to recalculate styles before starting transition
    newWrapper.getBoundingClientRect();

    // "Play": smoothly glide to its natural layout position (snapped/centered)
    newWrapper.style.transition = `transform ${ZOOM_SCROLL_SMOOTH_DURATION_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
    newWrapper.style.transform = `translate(0px, 0px) scale(1)`;

    setTimeout(() => {
      newWrapper.style.transition = "";
      newWrapper.style.transform = "";
      newWrapper.style.transformOrigin = "";
    }, ZOOM_SCROLL_SMOOTH_DURATION_MS);
  }

  // All synchronous — browser paints this as one frame. Done.
  updateCenteringAndOverflow();
}

function onZoomIndicatorTouchEnd(event) {
  if (!document.body.classList.contains("viewer-active") || !pdfDoc) return;
  event.preventDefault();
  event.stopPropagation();

  const now = Date.now();
  const currentEl = event.currentTarget;
  const isSecondTap =
    currentEl === lastIndicatorTapEl &&
    now - lastIndicatorTapAt <= INDICATOR_DOUBLE_TAP_DELAY;
  lastIndicatorTapAt = now;
  lastIndicatorTapEl = currentEl;

  if (!isSecondTap) return;

  const rect = pdfViewerContent.getBoundingClientRect();
  const anchorClientX = rect.left + pdfViewerContent.clientWidth / 2;
  const anchorClientY = rect.top + pdfViewerContent.clientHeight / 2;
  lastIndicatorTapAt = 0;
  lastIndicatorTapEl = null;
  resetZoomToDefault(anchorClientX, anchorClientY);
}

function onZoomIndicatorDoubleClick(event) {
  if (!document.body.classList.contains("viewer-active") || !pdfDoc) return;
  event.preventDefault();
  event.stopPropagation();

  const rect = pdfViewerContent.getBoundingClientRect();
  const anchorClientX = rect.left + pdfViewerContent.clientWidth / 2;
  const anchorClientY = rect.top + pdfViewerContent.clientHeight / 2;
  resetZoomToDefault(anchorClientX, anchorClientY);
}

function onToggleViewMode() {
  if (!pdfDoc || pdfDoc.numPages <= 1) return;
  currentViewMode = currentViewMode === "single" ? "double" : "single";
  currentScrollMode = "horizontal";
  currentScale = "page-fit";
  updateViewerUI();
  animateViewChange(() => renderPage(currentPageNum));
}

function onToggleScrollMode() {
  if (!pdfDoc || pdfDoc.numPages <= 1) return;
  currentScrollMode =
    currentScrollMode === "horizontal" ? "vertical" : "horizontal";
  if (currentScrollMode === "vertical") {
    currentViewMode = "single";
  }
  currentScale = "page-fit";
  updateViewerUI();
  animateViewChange(() => renderPage(currentPageNum));
}

async function onPrevSong(forceAutoplay = false, allowRewind = false) {
  if (forceAutoplay === true) {
    window._forceAutoPlayNext = true;
  }
  // Mark as manual navigation so openPdfViewer skips fade-out
  window._manualNavigation = true;

  // Seek to 0 logic
  if (
    allowRewind &&
    typeof MidiEngine !== 'undefined' &&
    MidiEngine.getCurrentMidiUrl()
  ) {
    const currTime = MidiEngine.getTime();
    if (currTime > 2) {
      try {
        MidiEngine.seek(0);
        MidiEngine.play();
        if (forceAutoplay) {
          const playIcon = document.getElementById('custom-play-icon');
          if (playIcon) playIcon.textContent = 'pause';
          const midiPlayerEl = document.getElementById('custom-midi-player');
          if (midiPlayerEl) midiPlayerEl.classList.add('playing');
        }
      } catch (e) {}
      return;
    }
  }

  let mode = _resolveEffectiveAutoNextMode({ autoFix: true, showToast: true });

  if (mode === 'shuffle-playlist') {
    const activeId = PlaylistManager.getActiveId();
    if (activeId) {
      const pl = PlaylistManager.getById(activeId);
      if (pl && pl.songs.length > 0) {
        // Previous in shuffle: go back in history if available
        if (shuffleHistory.length > 0) {
          const prev = shuffleHistory.pop();
          await openPdfViewer(prev.globalIdx, !document.body.classList.contains('viewer-active'));
          return;
        }
        // No history: fallback to random
        const nextIdx = Math.floor(Math.random() * pl.songs.length);
        if (typeof playSongFromPlaylist === 'function') {
          _pushShuffleHistory();
          await playSongFromPlaylist(nextIdx, !document.body.classList.contains('viewer-active'), activeId);
          return;
        }
      } else {
        // Empty playlist: auto-switch to global shuffle
        if (typeof setNextMode === 'function') setNextMode('shuffle-all');
        if (typeof showToast === 'function') showToast('Playlist kosong, beralih ke Shuffle Semua', 'info');
        mode = 'shuffle-all';
      }
    }
    if (mode !== 'shuffle-all') mode = 'shuffle-all';
  }

  if (mode === 'shuffle-all') {
    if (typeof pujianItems !== 'undefined' && pujianItems.length > 0) {
      // Previous in shuffle: go back in history if available
      if (shuffleHistory.length > 0) {
        const prev = shuffleHistory.pop();
        await openPdfViewer(prev.globalIdx, !document.body.classList.contains('viewer-active'));
        return;
      }
      // No history: fallback to random
      const nextIdx = Math.floor(Math.random() * pujianItems.length);
      _pushShuffleHistory();
      await openPdfViewer(nextIdx, !document.body.classList.contains('viewer-active'));
      return;
    }
  }

  if (mode === 'playlist') {
    const activeId = PlaylistManager.getActiveId();
    if (activeId) {
      const pl = PlaylistManager.getById(activeId);
      if (pl && typeof pujianItems !== 'undefined' && currentSongIndex >= 0) {
        const currentGlobalSong = pujianItems[currentSongIndex];
        let currentIdxInPl = pl.songs.findIndex((s) => s.nomor === currentGlobalSong.nomor);

        if (currentIdxInPl < 0) {
          if (typeof showToast === 'function') showToast('Lagu aktif tidak di playlist, beralih ke Sesuai Nomor', 'info');
          if (typeof setNextMode === 'function') setNextMode('number');
          mode = 'number';
        } else if (currentIdxInPl > 0) {
          if (typeof playSongFromPlaylist === 'function') {
            await playSongFromPlaylist(currentIdxInPl - 1, !document.body.classList.contains('viewer-active'), activeId);
            return;
          }
        } else if (currentIdxInPl === 0) {
          if (typeof playSongFromPlaylist === 'function' && pl.songs.length > 0) {
            await playSongFromPlaylist(pl.songs.length - 1, !document.body.classList.contains('viewer-active'), activeId);
            return;
          }
        }
      }
    }
  }

  if (mode === 'number' || mode === 'off' || mode === 'one') {
    if (currentSongIndex > 0) {
      await openPdfViewer(currentSongIndex - 1, !document.body.classList.contains('viewer-active'));
    } else if (currentSongIndex === 0) {
      if (typeof pujianItems !== 'undefined' && pujianItems.length > 0) {
        await openPdfViewer(pujianItems.length - 1, !document.body.classList.contains('viewer-active'));
      }
    }
  }
}

async function onNextSong(forceAutoplay = false) {
  if (forceAutoplay === true) {
    window._forceAutoPlayNext = true;
  }
  // Mark as manual navigation so openPdfViewer skips fade-out
  window._manualNavigation = true;

  let mode = _resolveEffectiveAutoNextMode({ autoFix: true, showToast: true });

  if (mode === 'shuffle-playlist') {
    const activeId = PlaylistManager.getActiveId();
    if (activeId) {
      const pl = PlaylistManager.getById(activeId);
      if (pl && pl.songs.length > 0) {
        // Use predetermined index; fallback to random if not set
        const nextIdx = shuffleNextPlaylistIdx >= 0 && shuffleNextPlaylistIdx < pl.songs.length
          ? shuffleNextPlaylistIdx
          : Math.floor(Math.random() * pl.songs.length);
        shuffleNextPlaylistIdx = -1; // consumed
        if (typeof playSongFromPlaylist === 'function') {
          _pushShuffleHistory();
          await playSongFromPlaylist(nextIdx, !document.body.classList.contains('viewer-active'), activeId);
          return;
        }
      } else {
        // Empty playlist: auto-switch to global shuffle
        if (typeof setNextMode === 'function') setNextMode('shuffle-all');
        if (typeof showToast === 'function') showToast('Playlist kosong, beralih ke Shuffle Semua', 'info');
        mode = 'shuffle-all';
      }
    }
    if (mode !== 'shuffle-all') mode = 'shuffle-all';
  }

  if (mode === 'shuffle-all') {
    if (typeof pujianItems !== 'undefined' && pujianItems.length > 0) {
      // Use predetermined index; fallback to random if not set
      const nextIdx = shuffleNextGlobalIdx >= 0 && shuffleNextGlobalIdx < pujianItems.length
        ? shuffleNextGlobalIdx
        : Math.floor(Math.random() * pujianItems.length);
      shuffleNextGlobalIdx = -1; // consumed
      _pushShuffleHistory();
      await openPdfViewer(nextIdx, !document.body.classList.contains('viewer-active'));
      return;
    }
  }

  if (mode === 'playlist') {
    const activeId = PlaylistManager.getActiveId();
    if (activeId) {
      const pl = PlaylistManager.getById(activeId);
      if (pl && typeof pujianItems !== 'undefined' && currentSongIndex >= 0) {
        const currentGlobalSong = pujianItems[currentSongIndex];
        let currentIdxInPl = pl.songs.findIndex((s) => s.nomor === currentGlobalSong.nomor);

        if (currentIdxInPl < 0) {
          if (typeof showToast === 'function') showToast('Lagu aktif tidak di playlist, beralih ke Sesuai Nomor', 'info');
          if (typeof setNextMode === 'function') setNextMode('number');
          mode = 'number';
        } else if (currentIdxInPl >= 0 && currentIdxInPl < pl.songs.length - 1) {
          if (typeof playSongFromPlaylist === 'function') {
            await playSongFromPlaylist(currentIdxInPl + 1, !document.body.classList.contains('viewer-active'), activeId);
            return;
          }
        } else if (currentIdxInPl === pl.songs.length - 1) {
          // Wrapped to beginning
          if (typeof playSongFromPlaylist === 'function' && pl.songs.length > 0) {
            await playSongFromPlaylist(0, !document.body.classList.contains('viewer-active'), activeId);
            return;
          }
        }
      }
    }
  }

  if (mode === 'number' || mode === 'off' || mode === 'one') {
    if (currentSongIndex < pujianItems.length - 1) {
      await openPdfViewer(currentSongIndex + 1, !document.body.classList.contains('viewer-active'));
    } else if (typeof pujianItems !== 'undefined' && currentSongIndex === pujianItems.length - 1) {
      // Wrapped to beginning
      await openPdfViewer(0, !document.body.classList.contains('viewer-active'));
    }
  }
}

function updateViewerUI() {
  const multiPage = pdfDoc && pdfDoc.numPages > 1;
  const singlePage = !pdfDoc || pdfDoc.numPages <= 1;
  const isVertical = currentScrollMode === "vertical";
  const hasPageNav = !(singlePage || isVertical);

  const viewButtons = [viewModeBtnPortrait, viewModeBtnLandscape];
  const scrollButtons = [scrollModeBtnPortrait, scrollModeBtnLandscape];

  viewButtons.forEach((btn) => {
    btn.style.display = multiPage ? "flex" : "none";
    btn.classList.toggle("active", currentViewMode === "double");
  });

  scrollButtons.forEach((btn) => {
    btn.style.display = multiPage ? "flex" : "none";
    btn.classList.toggle("active", currentScrollMode === "vertical");
  });

  pageNavigationPortrait.style.display = hasPageNav ? "flex" : "none";
  pageNavigationLandscape.style.display = hasPageNav ? "flex" : "none";
  if (pdfViewerFooter) {
    pdfViewerFooter.classList.toggle("has-page-nav", hasPageNav);
    pdfViewerFooter.classList.toggle("no-page-nav", !hasPageNav);
    pdfViewerFooter.classList.toggle("no-view-controls", !multiPage);
  }

  checkOrientation();
  updateChordEditorUI();
  updateTransposeUI();
  // Re-check layout collisions whenever button visibility changes so the
  // transpose control correctly collapses/expands in the header.
  if (typeof scheduleLayoutCollisionCheck === 'function') {
    scheduleLayoutCollisionCheck();
  } else if (typeof checkLayoutCollisions === 'function') {
    checkLayoutCollisions();
  }
}

/**
 * Transpose requests are processed with latest-wins behavior in MidiEngine.
 * Rapid repeated changes are allowed and stale renders are discarded.
 */

// ─── Shuffle Predetermination ─────────────────────────────────────────────────
/**
 * Pick the next song index for shuffle modes and store it in state so the UI
 * can show "Pujian berikutnya: ..." and the audio engine can pre-render it.
 * Called every time a new song finishes loading.
 */
function _resolveEffectiveAutoNextMode(options) {
  options = options || {};
  const mode = typeof PlaylistManager !== 'undefined' ? PlaylistManager.getAutoNextMode() : 'number';
  if (mode !== 'shuffle-playlist') return mode;

  const activeId = typeof PlaylistManager !== 'undefined' ? PlaylistManager.getActiveId() : null;
  const pl = activeId ? PlaylistManager.getById(activeId) : null;
  if (pl && pl.songs.length > 0) return mode;

  if (options.autoFix && typeof setNextMode === 'function') {
    setNextMode('shuffle-all', {
      silentToast: options.silentToast === true,
      skipShuffleRefresh: options.skipShuffleRefresh === true
    });
  } else if (options.autoFix && typeof PlaylistManager !== 'undefined') {
    PlaylistManager.setAutoNextMode('shuffle-all');
  }

  if (options.showToast && typeof showToast === 'function') {
    showToast('Playlist shuffle tidak punya antrean, beralih ke Shuffle Semua', 'info');
  }

  return 'shuffle-all';
}

function _determineNextShuffleSong() {
  const mode = _resolveEffectiveAutoNextMode({ autoFix: true, showToast: false, silentToast: true, skipShuffleRefresh: true });

  if (mode === 'shuffle-all') {
    if (typeof pujianItems !== 'undefined' && pujianItems.length > 1) {
      let next;
      do { next = Math.floor(Math.random() * pujianItems.length); }
      while (next === currentSongIndex && pujianItems.length > 1);
      shuffleNextGlobalIdx = next;
      shuffleNextPlaylistIdx = -1;
    }
  } else if (mode === 'shuffle-playlist') {
    const activeId = typeof PlaylistManager !== 'undefined' ? PlaylistManager.getActiveId() : null;
    const pl = activeId ? PlaylistManager.getById(activeId) : null;
    if (pl && pl.songs.length > 1) {
      const currentGlobalSong = pujianItems[currentSongIndex];
      let currentIdxInPl = pl.songs.findIndex(s => s.nomor === currentGlobalSong?.nomor);
      let next;
      do { next = Math.floor(Math.random() * pl.songs.length); }
      while (next === currentIdxInPl && pl.songs.length > 1);
      shuffleNextPlaylistIdx = next;
      shuffleNextGlobalIdx = -1;
    } else {
      // No active playlist or empty/1-song playlist: auto-switch to global shuffle.
      if (typeof setNextMode === 'function') setNextMode('shuffle-all', { silentToast: true, skipShuffleRefresh: true });
      _determineNextShuffleSong();
      return;
    }
  } else {
    // Non-shuffle mode: clear shuffle state
    shuffleNextGlobalIdx = -1;
    shuffleNextPlaylistIdx = -1;
  }

  // Sync UI to show the new "next song" label
  if (typeof syncMiniPlayerUI === 'function') syncMiniPlayerUI();
}

/**
 * Push current song onto shuffle history before navigating away.
 */
function _pushShuffleHistory() {
  if (typeof currentSongIndex !== 'number' || currentSongIndex < 0) return;
  shuffleHistory.push({ globalIdx: currentSongIndex });
  if (shuffleHistory.length > SHUFFLE_HISTORY_MAX) {
    shuffleHistory.shift();
  }
}

/**
 * Get the MIDI URL for a song by computing it from the fileHref.
 */
function _getMidiUrlForSong(song) {
  if (!song || !song.fileHref) return null;
  return song.fileHref.replace(/\/pdf\//i, "/midi/").replace(/\.pdf$/i, ".mid");
}

/**
 * Get neighboring songs (before and after current) for a given navigation mode.
 * Returns { before: Song[], after: Song[] }
 */
function _getNeighborSongs(count) {
  const mode = _resolveEffectiveAutoNextMode({ autoFix: false, showToast: false });
  const before = [];
  const after = [];

  function pushUnique(list, song) {
    if (!song) return;
    if (typeof currentSongIndex === 'number' && pujianItems[currentSongIndex] === song) return;
    if (list.indexOf(song) !== -1) return;
    list.push(song);
  }

  if (mode === 'shuffle-all' || mode === 'shuffle-playlist') {
    // For shuffle modes, we can only preload the predetermined next song
    // and the last song from shuffle history (if shuffle preload enabled)
    if (!prefs.preloadShuffle) return { before: before, after: after };

    if (mode === 'shuffle-all' && shuffleNextGlobalIdx >= 0) {
      const ns = pujianItems[shuffleNextGlobalIdx];
      pushUnique(after, ns);
    } else if (mode === 'shuffle-playlist' && shuffleNextPlaylistIdx >= 0) {
      const pl = typeof PlaylistManager !== 'undefined' ? PlaylistManager.getById(PlaylistManager.getActiveId()) : null;
      if (pl) {
        const ns = pujianItems.find(function(s) { return s.nomor === (pl.songs[shuffleNextPlaylistIdx] || {}).nomor; });
        pushUnique(after, ns);
      }
    }
    // Previous from shuffle history
    for (var hi = shuffleHistory.length - 1; hi >= 0 && before.length < count; hi--) {
      var ps = pujianItems[shuffleHistory[hi].globalIdx];
      pushUnique(before, ps);
    }
    return { before: before, after: after };
  }

  if (mode === 'playlist') {
    const activeId = typeof PlaylistManager !== 'undefined' ? PlaylistManager.getActiveId() : null;
    const pl = activeId ? PlaylistManager.getById(activeId) : null;
    if (pl && typeof currentSongIndex === 'number') {
      const currentGlobalSong = pujianItems[currentSongIndex];
      const idxInPl = pl.songs.findIndex(function(s) { return s.nomor === (currentGlobalSong || {}).nomor; });
      if (idxInPl >= 0) {
        for (var ai = 1; ai <= count; ai++) {
          var ni = (idxInPl + ai) % pl.songs.length;
          var ns = pujianItems.find(function(s) { return s.nomor === (pl.songs[ni] || {}).nomor; });
          pushUnique(after, ns);
        }
        for (var bi = 1; bi <= count; bi++) {
          var pi = (idxInPl - bi + pl.songs.length) % pl.songs.length;
          var ps = pujianItems.find(function(s) { return s.nomor === (pl.songs[pi] || {}).nomor; });
          pushUnique(before, ps);
        }
      }
    }
    return { before: before, after: after };
  }

  // mode === 'number' or 'off' or 'one' — circular sequential preload to match wrap-around navigation.
  if (typeof currentSongIndex === 'number' && pujianItems.length > 1) {
    for (var ai = 1; ai <= count; ai++) {
      pushUnique(after, pujianItems[(currentSongIndex + ai) % pujianItems.length]);
    }
    for (var bi = 1; bi <= count; bi++) {
      pushUnique(before, pujianItems[(currentSongIndex - bi + pujianItems.length) % pujianItems.length]);
    }
  }
  return { before: before, after: after };
}

// Cache computed default preload transpose per PDF URL.
// Value: -1 or 0, based on detected PDF key and current preference.
const _preloadTransposeByPdfHref = new Map();
const _tempoByPdfHref = new Map();
// Hasil ekstraksi teks halaman 1 (tempo + nada dasar), di-cache per fileHref
// supaya next/prev tidak perlu menjalankan getTextContent() lagi (~0,1 s).
const _pdfMetaByHref = new Map();

function _extractPdfKeyFromText(pdfText) {
  if (!pdfText) return null;
  const keyMatch = pdfText.match(
    /(?:(?:do|la)\s*={1,2}\s*|[23469]\s*[\/|]\s*[248]\s+)([A-G](?:es|is|s|#|b)?(?:m)?)\b/i,
  );
  return keyMatch ? keyMatch[1] : null;
}

function _normalizeDetectedTempoBpm(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MIDI_TEMPO_FALLBACK_BPM;
  const rounded = Math.round(parsed);
  return Math.max(MIDI_TEMPO_MIN_BPM, Math.min(MIDI_TEMPO_MAX_BPM, rounded));
}

/**
 * Ekstraksi metadata halaman 1 (tempo + nada dasar) dari dokumen PDF.
 * Dipakai bersama oleh jalur navigasi dan prefetch tetangga, jadi hasilnya
 * disimpan di `_pdfMetaByHref`.
 */
async function _extractPdfMetaFromDoc(doc) {
  const page1 = await doc.getPage(1);
  const textContent = await page1.getTextContent();
  const pdfText = textContent.items.map((item) => item.str).join(" ");
  const keyMatch = pdfText.match(
    /(?:(?:do|la)\s*={1,2}\s*|[23469]\s*[\/|]\s*[248]\s+)([A-G](?:es|is|s|#|b)?(?:m)?)\b/i,
  );
  return {
    tempo: _extractPdfTempoFromText(pdfText),
    key: keyMatch ? keyMatch[1] : null,
  };
}

function _extractPdfTempoFromText(pdfText) {
  if (!pdfText) return MIDI_TEMPO_FALLBACK_BPM;
  const normalized = String(pdfText).replace(/\s+/g, " ").trim();

  const symbolMatch = normalized.match(/(?:^|[\s(])(?:J|j|Q|q|♩|♪|𝅘𝅥|𝅘𝅥𝅮)\s*[:=]\s*(\d{2,3})(?=\D|$)/);
  if (symbolMatch) return _normalizeDetectedTempoBpm(symbolMatch[1]);

  const bpmLabelMatch = normalized.match(/(?:tempo|tempi|bpm)\s*[:=]?\s*(\d{2,3})\b/i);
  if (bpmLabelMatch) return _normalizeDetectedTempoBpm(bpmLabelMatch[1]);

  const looseTempoMatch = normalized.match(/(?:^|[^0-9A-Za-z])=\s*(\d{2,3})\b/);
  if (looseTempoMatch) return _normalizeDetectedTempoBpm(looseTempoMatch[1]);

  return MIDI_TEMPO_FALLBACK_BPM;
}

function _getSongTargetTempoBpm(song) {
  if (!song || !song.fileHref) return MIDI_TEMPO_FALLBACK_BPM;
  return _tempoByPdfHref.get(song.fileHref) || MIDI_TEMPO_FALLBACK_BPM;
}

function _detectPreloadTransposeFromPdfText(pdfText) {
  const pdfKey = _extractPdfKeyFromText(pdfText);
  if (!pdfKey || typeof parsePdfKeyToSemitone !== 'function') return 0;
  const pdfSemi = parsePdfKeyToSemitone(pdfKey);
  return (pdfSemi !== null && _isBlackKeySemitone(pdfSemi)) ? -1 : 0;
}

async function _resolveSongTempoForLoad(song, loadingTask) {
  if (!song || !song.fileHref) return MIDI_TEMPO_FALLBACK_BPM;

  const cachedTempo = _tempoByPdfHref.get(song.fileHref);
  const hasCachedTranspose = _preloadTransposeByPdfHref.has(song.fileHref);
  if (Number.isFinite(cachedTempo) && hasCachedTranspose) return cachedTempo;

  if (!loadingTask) {
    if (!hasCachedTranspose) {
      _preloadTransposeByPdfHref.set(song.fileHref, 0);
    }
    return Number.isFinite(cachedTempo) ? cachedTempo : MIDI_TEMPO_FALLBACK_BPM;
  }

  try {
    const doc = await loadingTask.promise;
    const page1 = await doc.getPage(1);
    const textContent = await page1.getTextContent();
    const pdfText = textContent.items.map(function (item) { return item.str; }).join(" ");

    const detectedTempo = _extractPdfTempoFromText(pdfText);
    const detectedTranspose = _detectPreloadTransposeFromPdfText(pdfText);

    _tempoByPdfHref.set(song.fileHref, detectedTempo);
    _preloadTransposeByPdfHref.set(song.fileHref, detectedTranspose);

    return detectedTempo;
  } catch (_err) {
    _tempoByPdfHref.set(song.fileHref, MIDI_TEMPO_FALLBACK_BPM);
    if (!_preloadTransposeByPdfHref.has(song.fileHref)) {
      _preloadTransposeByPdfHref.set(song.fileHref, 0);
    }
    return MIDI_TEMPO_FALLBACK_BPM;
  }
}

function _isBlackKeySemitone(semi) {
  return semi === 1 || semi === 3 || semi === 6 || semi === 8 || semi === 10;
}

async function _inferSongDefaultPreloadTranspose(song) {
  if (!song || !song.fileHref) return 0;

  // If natural-chord preference is disabled, always preload neutral transpose.
  if (!prefs || prefs.preferNaturalChords !== true) return 0;

  const pdfHref = song.fileHref;
  if (_preloadTransposeByPdfHref.has(pdfHref)) {
    return _preloadTransposeByPdfHref.get(pdfHref);
  }

  try {
    let _lib =
      (typeof gysGetPdfjsLib === "function" ? gysGetPdfjsLib() : null) ||
      (typeof pdfjsLib !== "undefined" ? pdfjsLib : null);
    if (!_lib || !_lib.getDocument) {
      if (typeof gysLoadPdfjs === "function") {
        try {
          _lib = await gysLoadPdfjs();
        } catch (_e) {
          _lib = null;
        }
      }
    }
    if (!_lib || !_lib.getDocument) {
      if (!_preloadTransposeByPdfHref.has(pdfHref)) {
        _preloadTransposeByPdfHref.set(pdfHref, 0);
      }
      return _preloadTransposeByPdfHref.get(pdfHref) || 0;
    }

    const loadingTask = _lib.getDocument({
      url: pdfHref,
      standardFontDataUrl: globalThis.PDFJS_STANDARD_FONTS_URL,
    });
    const doc = await loadingTask.promise;
    const page1 = await doc.getPage(1);
    const textContent = await page1.getTextContent();
    const pdfText = textContent.items.map(function (item) { return item.str; }).join(" ");

    _tempoByPdfHref.set(pdfHref, _extractPdfTempoFromText(pdfText));

    const preloadTranspose = _detectPreloadTransposeFromPdfText(pdfText);
    _preloadTransposeByPdfHref.set(pdfHref, preloadTranspose);
    return preloadTranspose;
  } catch (_err) {
    if (!_preloadTransposeByPdfHref.has(pdfHref)) {
      _preloadTransposeByPdfHref.set(pdfHref, 0);
    }
    return _preloadTransposeByPdfHref.get(pdfHref) || 0;
  }
}

function _getSongTargetTranspose(song) {
  if (!song || !song.fileHref) return 0;
  if (!prefs || prefs.preferNaturalChords !== true) return 0;
  return _preloadTransposeByPdfHref.get(song.fileHref) || 0;
}

function _resolveLoadTranspose(song, midiUrl, instrumentValue) {
  var preferred = _getSongTargetTranspose(song);
  if (!prefs || prefs.preferNaturalChords !== true) return 0;
  // Always load the song's preferred default profile; preload should match this
  // exact transpose instead of reusing alternate cached variants.
  return preferred;
}

/**
 * Tunda preload tetangga di awal boot. Membuka PDF tiap tetangga (untuk
 * inferensi transpose) memicu PDF.js worker ≈ 480 KB per dokumen + render
 * audio MIDI — sangat membebani load awal. Preload tetap berjalan begitu
 * pengguna berinteraksi (tap/scroll/ketik) atau setelah idle, sehingga
 * kemampuan "pindah lagu instan" tidak hilang, hanya ditunda sedikit.
 */
var _gysPreloadUnlocked = false;
var _gysPreloadUnlockArmed = false;
function _gysUnlockPreload() {
  if (_gysPreloadUnlocked) return;
  _gysPreloadUnlocked = true;
  _gysPreloadUnlockArmed = false;
  try {
    _preloadNextSong();
  } catch (_e) {}
}
function _gysSchedulePreloadUnlock() {
  if (_gysPreloadUnlockArmed || _gysPreloadUnlocked) return;
  _gysPreloadUnlockArmed = true;
  var events = ["pointerdown", "touchstart", "keydown", "wheel"];
  function onInteract() {
    events.forEach(function (ev) {
      window.removeEventListener(ev, onInteract, true);
    });
    _gysUnlockPreload();
  }
  events.forEach(function (ev) {
    window.addEventListener(ev, onInteract, { passive: true, capture: true });
  });
  // Fallback bila pengguna pasif: buka setelah idle agak lama.
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(function () {
      window.setTimeout(onInteract, 3500);
    }, { timeout: 6000 });
  } else {
    window.setTimeout(onInteract, 5000);
  }
}

/**
 * Preload neighboring songs' MIDI + PDF in the background to make
 * transitions instant. Called after a song finishes loading.
 * Respects prefs.preloadEnabled, prefs.preloadCount, prefs.preloadShuffle.
 */
function _preloadNextSong() {
  if (typeof MidiEngine === 'undefined') return;
  if (typeof prefs !== 'undefined' && !prefs.preloadEnabled) {
    console.log('[Preload] Preload disabled in settings');
    return;
  }

  // Jangan preload tetangga selama boot: tunggu interaksi/idle pengguna.
  if (!_gysPreloadUnlocked) {
    _gysSchedulePreloadUnlock();
    return;
  }

  const count = (typeof prefs !== 'undefined' && prefs.preloadCount) ? prefs.preloadCount : 1;
  let instrumentValue = -1;
  if (typeof prefs !== 'undefined' && prefs.midiInstrument !== undefined) {
    instrumentValue = parseInt(prefs.midiInstrument, 10);
  }

  const neighbors = _getNeighborSongs(count);
  const allSongs = neighbors.after.concat(neighbors.before);

  if (allSongs.length === 0) {
    console.log('[Preload] No neighbor songs to preload (mode=' +
      (typeof PlaylistManager !== 'undefined' ? PlaylistManager.getAutoNextMode() : '?') + ')');
    return;
  }

  console.log('[Preload] Inspecting', allSongs.length, 'neighbors for cache/queue:',
    allSongs.map(function(s) { return s ? s.judul : '?'; }).join(', '));

  function queueNeighborSong(song) {
    if (!song) return;

    if (song.fileHref) {
      _prefetchPdf(song.fileHref);
      // Decode dokumennya juga — ini yang membuat next/prev terasa instan.
      _prefetchDecodedPdf(song.fileHref);
      // Sekalian payload chord JSON-nya (fetch-nya `no-store`, jadi harus
      // dipanaskan lewat cache memori, bukan HTTP cache).
      _prefetchNoteChordConfig(song);
    }

    const midiUrl = _getMidiUrlForSong(song);
    if (!midiUrl) return;
    if (MidiEngine.getCurrentMidiUrl() === midiUrl) {
      console.log('[Preload] Skip current song neighbor:', song.judul);
      return;
    }

    const instForCheck = instrumentValue >= 0 ? instrumentValue : -1;
    const hadCachedTranspose = !!(song.fileHref && _preloadTransposeByPdfHref.has(song.fileHref));
    const initialTranspose = _getSongTargetTranspose(song);
    const naturalChordsEnabled = !!(prefs && prefs.preferNaturalChords === true);

    function queueWithTranspose(preloadTranspose, logPrefix) {
      if (MidiEngine.hasPreloaded(midiUrl, preloadTranspose, instForCheck)) {
        console.log('[Preload] Neighbor already cached (exact):', song.judul,
          'transpose=' + preloadTranspose,
          'instrument=' + instForCheck);
        return;
      }

      console.log(logPrefix, song.judul,
        'transpose=' + preloadTranspose,
        'instrument=' + instForCheck);

      MidiEngine.preload(midiUrl, {
        transpose: preloadTranspose,
        instrument: instrumentValue >= 0 ? instrumentValue : undefined,
        source: 'neighbor-preload',
        sourceLabel: song.judul
      });
    }

    // If we already know this song's transpose profile (or natural-chord mode is
    // disabled), queue immediately with the resolved target.
    if (hadCachedTranspose || !naturalChordsEnabled) {
      queueWithTranspose(initialTranspose, '[Preload] Queue neighbor');
      return;
    }

    // Unknown transpose profile: register inference first, then queue fallback
    // on the next microtask. Already-resolved inference wins with a single
    // exact queue; unresolved inference gets a fast fallback queue.
    let fallbackQueued = false;
    let settled = false;

    const inferPromise = _inferSongDefaultPreloadTranspose(song);

    inferPromise.then(function(resolvedTranspose) {
      settled = true;

      if (!fallbackQueued) {
        queueWithTranspose(resolvedTranspose, '[Preload] Queue neighbor');
        return;
      }

      if (resolvedTranspose !== initialTranspose) {
        queueWithTranspose(resolvedTranspose, '[Preload] Queue neighbor (resolved transpose)');
      }
    }).catch(function() {
      settled = true;

      if (!fallbackQueued) {
        queueWithTranspose(initialTranspose, '[Preload] Queue neighbor (fallback transpose)');
      }
    });

    Promise.resolve().then(function() {
      if (settled) return;
      fallbackQueued = true;
      queueWithTranspose(initialTranspose, '[Preload] Queue neighbor (fallback pending transpose)');
    });
  }

  // Prioritize "after" songs first so next-song navigation gets cache warmed
  // before less-likely "before" neighbors.
  for (let i = 0; i < neighbors.after.length; i += 1) {
    queueNeighborSong(neighbors.after[i]);
  }
  for (let i = 0; i < neighbors.before.length; i += 1) {
    queueNeighborSong(neighbors.before[i]);
  }
}

/**
 * Jadwalkan prefetch tetangga segera setelah lagu tampil, tanpa menunggu
 * antrean preload MIDI (yang baru selesai ~2 s). Ditunda 250ms agar tidak
 * bersaing dengan fade-in/render yang baru selesai.
 */
var _neighborAssetPrefetchTimer = 0;
function _scheduleNeighborAssetPrefetch() {
  if (typeof prefs !== 'undefined' && !prefs.preloadEnabled) return;
  if (!_gysPreloadUnlocked) {
    _gysSchedulePreloadUnlock();
    return;
  }
  if (_neighborAssetPrefetchTimer) return;
  _neighborAssetPrefetchTimer = setTimeout(function () {
    _neighborAssetPrefetchTimer = 0;
    _prefetchNeighborAssets();
  }, 420); // > durasi morfing lebar judul (0,28 s) agar animasinya tidak tersendat
}

/**
 * Decode dokumen PDF + tarik payload chord untuk lagu tetangga (before/after),
 * supaya navigasi next/prev tidak perlu menunggu pekerjaan berat itu lagi.
 */
function _prefetchNeighborAssets() {
  if (typeof pujianItems === 'undefined' || !pujianItems || !pujianItems.length) return;
  if (typeof currentSongIndex !== 'number' || currentSongIndex < 0) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

  const count =
    typeof prefs !== 'undefined' && prefs.preloadCount ? prefs.preloadCount : 1;
  let neighbors;
  try {
    neighbors = _getNeighborSongs(count);
  } catch (_e) {
    return;
  }
  if (!neighbors) return;

  const list = (neighbors.after || []).concat(neighbors.before || []);
  for (let i = 0; i < list.length; i += 1) {
    const song = list[i];
    if (!song || !song.fileHref) continue;
    if (!_prefetchedPdfs.has(song.fileHref)) {
      console.log('[Prefetch] Warm tetangga:', song.judul);
    }
    _prefetchPdf(song.fileHref);
    _prefetchDecodedPdf(song.fileHref);
    _prefetchNoteChordConfig(song);
  }
}

/**
 * Prefetch a PDF file into browser cache for instant loading.
 */
const _prefetchedPdfs = new Set();
function _prefetchPdf(url) {
  if (_prefetchedPdfs.has(url)) return;
  _prefetchedPdfs.add(url);
  // Use low-priority fetch to avoid blocking current loading
  fetch(url, { priority: 'low' }).catch(function() {
    _prefetchedPdfs.delete(url);
  });
}

/**
 * Prefetch + decode PDF tetangga dengan PDF.js.
 *
 * `_prefetchPdf` hanya menghangatkan HTTP cache; proses parse `getDocument`
 * (~0,4-0,5 s terukur) tetap terjadi saat next/prev ditekan — inilah penyebab
 * utama jeda. Dengan men-decode lebih awal, `_takeCachedDecodedPdf` tinggal
 * mengembalikan dokumen yang siap pakai sehingga jeda tinggal render halaman.
 * Memori dibatasi oleh LRU `_decodedPdfCache` (3 dokumen).
 */
const _prefetchingDocs = new Map(); // url -> Promise dokumen
function _prefetchDecodedPdf(url) {
  if (!url) return;
  if (typeof pdfjsLib === "undefined" || typeof pdfjsLib.getDocument !== "function") return;
  if (_decodedPdfCache.has(url) || _prefetchingDocs.has(url)) return;

  let prom;
  try {
    prom = pdfjsLib.getDocument({
      url: url,
      standardFontDataUrl: globalThis.PDFJS_STANDARD_FONTS_URL,
    }).promise;
  } catch (_e) {
    return;
  }
  _prefetchingDocs.set(url, prom);

  prom
    .then(function (doc) {
      _prefetchingDocs.delete(url);
      const currentUrl =
        typeof pujianItems !== "undefined" && pujianItems[currentSongIndex]
          ? pujianItems[currentSongIndex].fileHref
          : null;
      // Sudah dipakai/di-cache jalur navigasi (atau sedang dibuka) → buang.
      if (_decodedPdfCache.has(url) || url === currentUrl) {
        try { doc.destroy(); } catch (_e) {}
        return;
      }
      // Sekalian hitung not halaman 1 (untuk layer chord) supaya render halaman
      // tujuan tidak perlu getTextContent() lagi saat ditekan.
      if (!_getCachedPageNotes(url, 1) && typeof extractPageNotes === "function") {
        doc
          .getPage(1)
          .then(function (p) {
            return extractPageNotes(p, 1, url);
          })
          .catch(function () {});
      }
      // Sekalian hitung tempo + nada dasar halaman 1 supaya jalur navigasi
      // tidak perlu getTextContent() lagi.
      if (!_pdfMetaByHref.has(url)) {
        _extractPdfMetaFromDoc(doc)
          .then(function (meta) {
            if (!_pdfMetaByHref.has(url)) {
              _pdfMetaByHref.set(url, meta);
              _tempoByPdfHref.set(url, meta.tempo);
            }
          })
          .catch(function () {});
      }
      _cacheDecodedPdf(url, doc);
    })
    .catch(function () {
      _prefetchingDocs.delete(url);
    });
}

// ── Cache dokumen PDF yang sudah di-decode (LRU 3) ──
// Saat next/prev, PDF tetangga yang sudah pernah dibuka tidak perlu
// di-decode ulang oleh PDF.js (proses berat yang menyebabkan lag terasa).
const _decodedPdfCache = new Map(); // url -> { doc, generation }
const _DECODED_PDF_MAX = 3;
// Document ownership survives LRU eviction while the viewer still holds it.
const _pdfDocumentUrls = new WeakMap();

function _getViewerPdfDocForSong(song) {
  return song && pdfDoc && _pdfDocumentUrls.get(pdfDoc) === song.fileHref
    ? pdfDoc : null;
}

function _cacheDecodedPdf(url, doc) {
  if (!url || !doc) return;
  _pdfDocumentUrls.set(doc, url);
  if (_decodedPdfCache.has(url)) {
    _decodedPdfCache.delete(url);
  }
  _decodedPdfCache.set(url, { doc });
  while (_decodedPdfCache.size > _DECODED_PDF_MAX) {
    const oldestKey = _decodedPdfCache.keys().next().value;
    const entry = _decodedPdfCache.get(oldestKey);
    _decodedPdfCache.delete(oldestKey);
    if (entry && entry.doc && entry.doc !== pdfDoc) {
      try { entry.doc.destroy(); } catch (_e) {}
    }
  }
}

function _takeCachedDecodedPdf(url) {
  if (!url || !_decodedPdfCache.has(url)) return null;
  const entry = _decodedPdfCache.get(url);
  _decodedPdfCache.delete(url);
  _decodedPdfCache.set(url, entry); // touch as most-recent
  return entry.doc;
}

function _dropCachedDecodedPdf(url) {
  if (!url) return;
  const entry = _decodedPdfCache.get(url);
  if (entry) {
    _decodedPdfCache.delete(url);
    if (entry.doc && entry.doc !== pdfDoc) {
      try { entry.doc.destroy(); } catch (_e) {}
    }
  }
}

async function swapTranspose(step) {
  if (typeof MidiEngine === 'undefined' || !MidiEngine.getCurrentMidiUrl()) return;
  // Skip if a new song load has already started — reading _before_ the await
  // captures our generation so we can detect if it changed while we awaited.
  const swapGen = (window._transposeSwapGeneration || 0);

  try {
    await MidiEngine.setTranspose(step);
  } catch (err) {
    console.warn('Failed to swap transpose:', err);
    return;
  }

  // Abort if a new song navigation has superseded this swap while we were awaiting
  if ((window._transposeSwapGeneration || 0) !== swapGen) return;

  syncSeekbarUI(MidiEngine.getTime(), MidiEngine.getDuration());
  window._midiLastSeekValue = -1;
}

/**
 * Instrument change — re-render with new instrument program.
 * Uses MidiEngine's offline re-rendering + swap.
 */
async function changeInstrument() {
  if (typeof MidiEngine === 'undefined' || !MidiEngine.getCurrentMidiUrl()) return;

  // Resolve instrument
  let instrumentValue = -1;
  if (prefs && prefs.midiInstrument !== undefined) {
    instrumentValue = parseInt(prefs.midiInstrument, 10);
  } else if (customInstrumentSelect && customInstrumentSelect.dataset.value) {
    instrumentValue = parseInt(customInstrumentSelect.dataset.value, 10);
  }

  if (midiPreloadBar) {
    midiPreloadBar.style.display = "block";
    midiPreloadFill.style.width = "0%";
  }

  try {
    await MidiEngine.setInstrument(instrumentValue >= 0 ? instrumentValue : undefined);
  } catch (err) {
    console.warn("Failed to change instrument:", err);
  }

  if (midiPreloadFill) midiPreloadFill.style.width = "100%";
  setTimeout(function () {
    if (midiPreloadBar) midiPreloadBar.style.display = "none";
  }, 300);

  syncSeekbarUI(MidiEngine.getTime(), MidiEngine.getDuration());
  window.isMidiSwitching = false;

  // Instrument changes alter preload cache keys (url|transpose|instrument).
  // Refresh neighbor preloads so next/prev navigation can hit exact-key cache.
  if (typeof _preloadNextSong === 'function') {
    _preloadNextSong();
  }
}

/**
 * Force-update all seekbar UI elements to known-good values.
 * Called during transitions to prevent stale data from the interval.
 */
function syncSeekbarUI(time, duration) {
  const dur = duration || 0;
  const t = Math.max(0, time || 0);
  const pct = dur > 0 ? (t / dur) * 100 + "%" : "0%";
  const toDisplaySeconds =
    typeof toMidiDisplaySeconds === "function"
      ? toMidiDisplaySeconds
      : function (seconds) {
          return Math.max(0, Number(seconds) || 0);
        };
  const displayDur = toDisplaySeconds(dur);
  const displayTime = Math.min(displayDur || 0, toDisplaySeconds(t));

  if (typeof customSeekbar !== "undefined" && customSeekbar) {
    if (customSeekbar.max != dur) customSeekbar.max = dur;
    customSeekbar.value = t;
    const fill = document.getElementById("custom-seekbar-fill");
    if (fill) fill.style.width = pct;
  }
  if (typeof customTimeDisplay !== "undefined" && customTimeDisplay) {
    customTimeDisplay.textContent = `${formatMidiTime(displayTime)} / ${displayDur > 0 ? formatMidiTime(displayDur) : "0:00"}`;
  }

  // Mini player UI sync
  const miniSeekbar = document.getElementById("mini-seekbar");
  if (miniSeekbar) {
    if (miniSeekbar.max != dur) miniSeekbar.max = dur;
    miniSeekbar.value = t;
    const miniFill = document.getElementById("mini-seekbar-fill");
    if (miniFill) miniFill.style.width = pct;
  }
  const miniTimeDisplay = document.getElementById("mini-time-display");
  if (miniTimeDisplay) {
    miniTimeDisplay.textContent = `${formatMidiTime(displayTime)} / ${displayDur > 0 ? formatMidiTime(displayDur) : "0:00"}`;
  }
}
;

/* SOURCE: 08-chord-logic.js */
// --- 7. Chord Overlay Logic ---
const DEFAULT_CHORD_GRID = { cols: 10, rows: 16 };

function createDefaultChordConfig() {
  return {
    version: 1,
    grid: { ...DEFAULT_CHORD_GRID },
    pages: {}
  };
}

async function loadChordConfigurationForSong(song) {
  // Legacy grid-chord TXT loading is intentionally disabled. The app now uses
  // note-aligned JSON chord files (`*.chord.json`) via loadNoteChordConfiguration().
  // Keeping the old TXT fetch active caused unnecessary 404s and could make the
  // viewer wait on the obsolete loader before applying the JSON chord state.
  chordConfig = createDefaultChordConfig();
  originalFamilyChord = null;
}

function parsePdfKeyToSemitone(keyStr) {
  if (!keyStr) return null;
  let k = keyStr.toLowerCase().replace(/m$/, '');
  const map = {
    'c': 0, 'cis': 1, 'des': 1,
    'd': 2, 'dis': 3, 'es': 3, 'eb': 3,
    'e': 4,
    'f': 5, 'fis': 6, 'ges': 6,
    'g': 7, 'gis': 8, 'as': 8, 'ab': 8,
    'a': 9, 'ais': 10, 'bes': 10, 'bb': 10,
    'b': 11, 'h': 11
  };
  
  if (map[k] !== undefined) return map[k];
  
  if (k.includes('#')) {
      const base = {'c':0,'d':2,'f':5,'g':7,'a':9}[k.charAt(0)];
      if (base !== undefined) return wrapSemitone(base + 1);
  }
  if (k.includes('b')) {
      const base = {'c':0,'d':2,'e':4,'g':7,'a':9,'b':11}[k.charAt(0)];
      if (base !== undefined) return wrapSemitone(base - 1);
  }
  return null;
}

function updateTransposeVisibility() {
  const hasChords = originalFamilyChord !== null || Object.values(chordConfig.pages).some(page => page && page.length > 0);
  const hasNoteChords = typeof hasNoteAlignedChords === "function" && hasNoteAlignedChords();
  const hasMidi = typeof midiToggleBtn !== "undefined" && midiToggleBtn && midiToggleBtn.style.display !== "none";
  const showTranspose = hasChords || hasNoteChords || chordEditorEnabled || hasMidi;

  document.querySelectorAll('.transpose-collapse').forEach(el => {
    el.style.display = showTranspose ? '' : 'none';
  });

  updateTransposeUI();
}

function updateFamilyChordUI() {
    const btns = document.querySelectorAll('.family-chord-btn');
    const miniKeyInfo = document.getElementById('mini-key-info');
    const dds = document.querySelectorAll('.family-chord-dropdown');
    
    let isMinor = false;
    let fallbackLabel = '?';
    let currentKeyString = '?';
    
    if (originalFamilyChord) {
      isMinor = originalFamilyChord.endsWith('m');
      const baseLabel = formatChordForDisplay(originalFamilyChord);
      fallbackLabel = baseLabel.replace(/[^A-G#b♭♯]/g, '') + (isMinor ? 'm' : '');
      const parsed = parseChordToken(originalFamilyChord);
      if (parsed) {
        const currentSemi = wrapSemitone(parsed.semitone + transposeStep + baseTransposeOffset);
        const noteSet = accidentalMode === "flat" ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
        currentKeyString = noteSet[currentSemi] + (isMinor ? 'm' : '');
      } else {
        currentKeyString = fallbackLabel;
      }
    } else if (typeof originalPdfKey !== 'undefined' && originalPdfKey) {
      isMinor = originalPdfKey.toLowerCase().endsWith('m');
      fallbackLabel = originalPdfKey;
      const pdfSemi = parsePdfKeyToSemitone(originalPdfKey);
      if (pdfSemi !== null) {
        const currentSemi = wrapSemitone(pdfSemi + transposeStep);
        const noteSet = accidentalMode === "flat" ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
        currentKeyString = noteSet[currentSemi] + (isMinor ? 'm' : '');
      } else {
        currentKeyString = fallbackLabel;
      }
    } else {
      currentKeyString = '-';
    }

    if (miniKeyInfo) miniKeyInfo.textContent = currentKeyString;

    btns.forEach(btn => {
      btn.textContent = currentKeyString !== '-' && currentKeyString !== '?' ? currentKeyString : fallbackLabel;
    });

  const allNotes = accidentalMode === "flat" ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
  dds.forEach(dd => {
    dd.innerHTML = '';
    allNotes.forEach((note, index) => {
      if (note === '') return; // Skip empty indices if any, but array is 12 notes
      const optNote = note + (isMinor ? 'm' : '');
      const opt = document.createElement('button');
      opt.className = 'family-chord-option';
      opt.textContent = optNote;
      if (btnText(btns[0]) === optNote) {
         opt.classList.add('selected');
      }
      opt.onclick = () => {
         if (!originalFamilyChord) return;
         const parsedObj = parseChordToken(originalFamilyChord);
         if (!parsedObj) return;
         const origSemi = parsedObj.semitone;
         let targetSemi = index;
         
         // Calculate transpose step relative to base offset
         let diff = targetSemi - origSemi - baseTransposeOffset;
         
         diff = diff % 12;
         if (diff > 6) diff -= 12;
         if (diff < -5) diff += 12;
         
         transposeStep = diff;
         updateTransposeUI();
         refreshVisibleChordMarkers();
         
         dd.classList.remove('is-open');
      };
      dd.appendChild(opt);
    });
  });
}

function btnText(btn) {
  return btn ? btn.textContent : '';
}

let _noteChordAssetSet = new Set();
let _missingNoteChordAssetSet = new Set();

function createChordLayer(pageNum) {
  const layer = document.createElement("div");
  layer.className = `chord-layer ${chordEditorEnabled ? "editor-mode show-grid" : "viewer-mode"}`;
  if (chordsHidden) layer.classList.add("is-hidden");
  layer.dataset.pageNum = String(pageNum);
  layer.style.setProperty("--grid-cols", String(chordConfig.grid.cols));
  layer.style.setProperty("--grid-rows", String(chordConfig.grid.rows));

  const entries = Array.isArray(chordConfig.pages[String(pageNum)]) ? chordConfig.pages[String(pageNum)] : [];

  if (chordEditorEnabled) {
    const activeRows = new Set();
    const activeCols = new Set();
    entries.forEach((entry) => {
      if (entry.text && entry.text.trim()) {
        activeRows.add(entry.row);
        activeCols.add(entry.col);
      }
    });

    activeRows.forEach((row) => {
      const rowHighlight = document.createElement("div");
      rowHighlight.className = "chord-highlight-row";
      rowHighlight.style.setProperty("--row", String(row));
      layer.appendChild(rowHighlight);
    });

    activeCols.forEach((col) => {
      const colHighlight = document.createElement("div");
      colHighlight.className = "chord-highlight-col";
      colHighlight.style.setProperty("--col", String(col));
      layer.appendChild(colHighlight);
    });
  }

  entries.forEach((entry) => {
    layer.appendChild(createChordMarkerElement(entry));
  });

  return layer;
}

function createChordMarkerElement(entry) {
  const marker = document.createElement("span");
  marker.className = "chord-marker";
  marker.classList.add(`chord-theme-${chordUiPrefs.theme}`);
  marker.classList.add(`chord-fill-${chordUiPrefs.fill}`);
  marker.classList.add(`chord-fill-color-${chordUiPrefs.fillColor}`);
  if (chordUiPrefs.syncThemeWithAccent) {
    marker.classList.add("chord-theme-accent");
  }
  if (chordUiPrefs.syncFillWithAccent) {
    marker.classList.add("chord-fill-color-accent");
  }
  marker.dataset.row = String(entry.row);
  marker.dataset.col = String(entry.col);
  marker.dataset.raw = entry.text;
  marker.textContent = formatChordForDisplay(entry.text);
  marker.style.setProperty("--chord-font-size", `${getChordFontSizeRem()}rem`);
  marker.style.setProperty("--chord-fill-opacity", `${chordUiPrefs.fillOpacityPercent}%`);
  marker.style.setProperty("--chord-fill-padding-scale", `${chordUiPrefs.fillPaddingPercent / 100}`);

  const xPercent = ((entry.col - 0.5) / chordConfig.grid.cols) * 100;
  const yPercent = ((entry.row - 0.5) / chordConfig.grid.rows) * 100;
  marker.style.left = `${xPercent}%`;
  marker.style.top = `${yPercent}%`;

  return marker;
}

function getChordFontSizeRem() {
  // Skala dasar yang sangat adaptif. Menghitung fisik scale PDF ke dimensi CSS layar saat ini.
  // Memastikan chord ikut membesar/mengecil mengikuti teks PDF di ukuran layar berapapun (1080p, 4K, maupun HP).
  const pdfScale = (typeof currentScale === "number" && Number.isFinite(currentScale)) ? currentScale : 1;

  // Angka 0.55 adalah konstanta aproksimasi (diturunkan lebih jauh agar ukuran default 100% lebih wajar/kecil di desktop)
  const adaptiveBase = 0.55 * pdfScale;

  const size = adaptiveBase * (chordUiPrefs.fontOverridePercent / 100);
  return Math.min(20.0, Math.max(0.2, size));
}

function onChordLayerClick(event) {
  if (!chordEditorEnabled || !pdfDoc || !document.body.classList.contains("viewer-active")) return;

  // Skip if clicking within a note-aligned layer (handled by onNoteAlignedChordClick)
  const noteAlignedLayer = event.target.closest(".note-aligned-layer");
  if (noteAlignedLayer) return;

  const marker = event.target.closest(".chord-marker");
  if (marker) {
    event.preventDefault();
    event.stopPropagation();

    const layer = marker.closest(".chord-layer");
    const pageNum = Number.parseInt(layer?.dataset.pageNum || "0", 10);
    const row = Number.parseInt(marker.dataset.row, 10);
    const col = Number.parseInt(marker.dataset.col, 10);
    const existing = marker.dataset.raw || "";

    promptAndSetChord(pageNum, row, col, existing);
    return;
  }

  const layer = event.target.closest(".chord-layer.editor-mode");
  if (!layer) return;

  const pageNum = Number.parseInt(layer.dataset.pageNum || "0", 10);
  if (!pageNum) return;

  const rect = layer.getBoundingClientRect();
  const relativeX = event.clientX - rect.left;
  const relativeY = event.clientY - rect.top;

  const col = Math.max(1, Math.min(chordConfig.grid.cols, Math.floor((relativeX / rect.width) * chordConfig.grid.cols) + 1));
  const row = Math.max(1, Math.min(chordConfig.grid.rows, Math.floor((relativeY / rect.height) * chordConfig.grid.rows) + 1));

  const existing = getChordAt(pageNum, row, col);
  promptAndSetChord(pageNum, row, col, existing);
}

function promptAndSetChord(pageNum, row, col, existingText = "") {
  openChordInput(existingText, value => setChordAt(pageNum, row, col, value));
}

// Native prompts can be hidden or suppressed in a standalone browser/WebView.
function openChordInput(existingText, save) {
  if (document.getElementById("chord-input-dialog")) return;
  const generation = _openPdfViewerGeneration;
  const doc = pdfDoc;
  const dialog = document.createElement("dialog");
  dialog.id = "chord-input-dialog";
  dialog.setAttribute("aria-labelledby", "chord-input-label");
  dialog.innerHTML = `
    <form>
      <label id="chord-input-label" for="chord-input">Edit chord</label>
      <input id="chord-input" type="text" autocomplete="off" spellcheck="false"
        placeholder="C, F♯m, B♭, A/C♯" aria-describedby="chord-input-help" autofocus>
      <small id="chord-input-help" aria-live="polite">Kosongkan untuk menghapus chord.</small>
      <div><button type="button">Cancel</button><button type="submit">OK</button></div>
    </form>`;
  const input = dialog.querySelector("input");
  const help = dialog.querySelector("small");
  input.value = existingText ? formatChordForDisplay(existingText) : "";
  const viewport = window.visualViewport;
  function fitKeyboard() {
    const height = viewport?.height || window.innerHeight;
    dialog.style.maxHeight = Math.max(1, height - 12) + "px";
    dialog.style.top = ((viewport?.offsetTop || 0) + height / 2) + "px";
  }
  dialog.addEventListener("close", () => {
    viewport?.removeEventListener("resize", fitKeyboard);
    viewport?.removeEventListener("scroll", fitKeyboard);
    dialog.remove();
  }, { once: true });
  dialog.addEventListener("keydown", e => e.stopPropagation());
  dialog.querySelector("button").onclick = () => dialog.close();
  dialog.querySelector("form").onsubmit = event => {
    event.preventDefault();
    if (!dialog.open) return;
    if (generation !== _openPdfViewerGeneration || pdfDoc !== doc || !chordEditorEnabled) {
      dialog.close();
      return;
    }
    const value = encodeChordToken(input.value);
    if (value === null) {
      help.textContent = "Awali dengan A–G atau angka 1–7.";
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    dialog.close();
    save(value);
    renderPage(currentPageNum);
  };
  document.body.appendChild(dialog);
  viewport?.addEventListener("resize", fitKeyboard);
  viewport?.addEventListener("scroll", fitKeyboard);
  fitKeyboard();
  dialog.showModal();
  input.select();
}

function encodeChordToken(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  const match = raw.match(/^([A-Ga-g1-7])([#♯b♭]?)(.*)$/);
  if (!match) return null;

  const rootRaw = match[1];
  const accidentalRaw = match[2] || "";
  const fullSuffix = (match[3] || "").trim();

  const rootLetter = /[1-7]/.test(rootRaw) ? NUMBER_TO_NOTE[rootRaw] : rootRaw.toUpperCase();
  const naturalIndex = NATURAL_NOTE_INDEX[rootLetter];
  if (!Number.isInteger(naturalIndex)) return null;

  const accidental = accidentalRaw === "♭" ? "b" : accidentalRaw === "♯" ? "#" : accidentalRaw;
  let semitone = naturalIndex;
  if (accidental === "#") semitone += 1;
  if (accidental === "b") semitone -= 1;

  // REVERSE the offset so that saving to file keeps it relative to original file base instead of matching PDF visual
  semitone = semitone - transposeStep - baseTransposeOffset;

  const normalizedRoot = NOTE_NAMES_SHARP_ASCII[wrapSemitone(semitone)];

  // Reverse-transpose only transposeStep for bass (bass is stored in display-key coordinates)
  const bass = _parseSlashBass(fullSuffix);
  if (bass.bassSemitone !== null) {
    const bassSemi = bass.bassSemitone - transposeStep;
    const normalizedBass = NOTE_NAMES_SHARP_ASCII[wrapSemitone(bassSemi)];
    return `${normalizedRoot}${bass.suffixBefore}/${normalizedBass}${bass.suffixAfter}`;
  }
  return `${normalizedRoot}${fullSuffix}`;
}

function formatChordForDisplay(encodedToken) {
  const token = String(encodedToken || "").trim();
  const parsed = parseChordToken(token);
  if (!parsed) return token;

  const noteSet = accidentalMode === "flat" ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
  const transposed = wrapSemitone(parsed.semitone + transposeStep + baseTransposeOffset);
  
  // Replace 'b' with '♭' and '#' with '♯' in suffix for common chord extensions
  let displaySuffix = parsed.suffix;
  if (accidentalMode === "flat") {
    displaySuffix = displaySuffix.replace(/b(\d+)/g, "♭$1");
  } else {
    displaySuffix = displaySuffix.replace(/#(\d+)/g, "♯$1");
  }
  displaySuffix = displaySuffix.replace(/#/g, "♯");

  // Transpose the bass note after "/" — bass is stored in display-key coordinates
  // (not reverse-transposed like the root), so only apply user transposeStep
  let bassDisplay = "";
  if (parsed.bassSemitone !== null) {
    const transposedBass = wrapSemitone(parsed.bassSemitone + transposeStep);
    bassDisplay = "/" + noteSet[transposedBass] + (parsed.suffixAfter || "");
  }

  return `${noteSet[transposed]}${displaySuffix}${bassDisplay}`;
}

function _parseSlashBass(suffix) {
  // Extract bass note from suffix like "m/E", "7/G#", "/Bb"
  const slashMatch = suffix.match(/^(.*)\/([A-Ga-g])([#♯b♭]?)(.*)$/);
  if (!slashMatch) return { suffixBefore: suffix, bassSemitone: null, bassAccidental: "", suffixAfter: "" };
  const bassRoot = slashMatch[2].toUpperCase();
  const bassAccRaw = slashMatch[3] || "";
  const bassAcc = bassAccRaw === "♭" ? "b" : bassAccRaw === "♯" ? "#" : bassAccRaw;
  let bassSemi = NATURAL_NOTE_INDEX[bassRoot];
  if (!Number.isInteger(bassSemi)) return { suffixBefore: suffix, bassSemitone: null, bassAccidental: "", suffixAfter: "" };
  if (bassAcc === "#") bassSemi += 1;
  if (bassAcc === "b") bassSemi -= 1;
  return { suffixBefore: slashMatch[1], bassSemitone: wrapSemitone(bassSemi), bassAccidental: bassAcc, suffixAfter: slashMatch[4] || "" };
}

function parseChordToken(token) {
  const newFormat = token.match(/^([A-Ga-g])([#♯b♭]?)(.*)$/);
  if (newFormat) {
    const root = newFormat[1].toUpperCase();
    const accidentalRaw = newFormat[2] || "";
    const fullSuffix = newFormat[3] || "";
    
    const accidental = accidentalRaw === "♭" ? "b" : accidentalRaw === "♯" ? "#" : accidentalRaw;

    let semitone = NATURAL_NOTE_INDEX[root];
    if (!Number.isInteger(semitone)) return null;
    if (accidental === "#") semitone += 1;
    if (accidental === "b") semitone -= 1;

    const bass = _parseSlashBass(fullSuffix);
    return { semitone: wrapSemitone(semitone), suffix: bass.suffixBefore, bassSemitone: bass.bassSemitone, suffixAfter: bass.suffixAfter };
  }

  const legacyFormat = token.match(/^([1-7])([#♯b♭]?)(.*)$/);
  if (!legacyFormat) return null;

  const legacyRoot = NUMBER_TO_NOTE[legacyFormat[1]];
  let semitone = NATURAL_NOTE_INDEX[legacyRoot];
  const accidentalRaw = legacyFormat[2] || "";
  const fullSuffix = legacyFormat[3] || "";
  
  const accidental = accidentalRaw === "♭" ? "b" : accidentalRaw === "♯" ? "#" : accidentalRaw;

  if (accidental === "#") semitone += 1;
  if (accidental === "b") semitone -= 1;

  const bass = _parseSlashBass(fullSuffix);
  return { semitone: wrapSemitone(semitone), suffix: bass.suffixBefore, bassSemitone: bass.bassSemitone, suffixAfter: bass.suffixAfter };
}

function wrapSemitone(value) {
  return ((value % 12) + 12) % 12;
}

function onTranspose(step) {
  const next = transposeStep + step;
  transposeStep = next > 11 || next < -11 ? 0 : next;
  updateTransposeUI();
  refreshVisibleChordMarkers();
}

function resetTranspose() {
  if (transposeStep !== 0) {
    transposeStep = 0;
    updateTransposeUI();
    refreshVisibleChordMarkers();
  }
}

function updateTransposeUI(options = {}) {
  const { animateAccidental = false } = options;
  const sign = transposeStep > 0 ? "+" : "";
  transposeIndicators.forEach((indicator) => {
    indicator.textContent = 'Transpose ' + sign + transposeStep;
  });

  const miniTransposeVal = document.getElementById('mini-transpose-value');
  if (miniTransposeVal) {
    miniTransposeVal.textContent = sign + transposeStep;
  }

  if (typeof updateFamilyChordUI === 'function') {
    updateFamilyChordUI();
  }

  // Gapless transpose swap — single SoundFontPlayer reloads only new pitches.
  // Skip during song transitions (isMidiSwitching) to avoid racing with loadMidi().
  if (typeof swapTranspose === 'function' && !window.isMidiSwitching) {
    swapTranspose(transposeStep);
  }

  accidentalSwitchBtns.forEach((btn) => {
    btn.classList.toggle("active", accidentalMode === "flat");
    const label = btn.querySelector(".accidental-label");
    if (label) {
      const newText = accidentalMode === "flat" ? "♭" : "♯";
      if (animateAccidental && label.textContent !== newText) {
        label.style.animation = "none";
        void label.offsetWidth; // Trigger reflow
        label.style.animation = "flipAccidental 0.3s ease-in-out forwards";
        if (label.dataset.flipTimer) clearTimeout(Number(label.dataset.flipTimer));
        label.dataset.flipTimer = setTimeout(() => {
          label.textContent = newText;
        }, 150);
      } else {
        label.textContent = newText;
      }
    }
    btn.setAttribute("aria-label", `Switcher accidental (${accidentalMode === "flat" ? "flat" : "sharp"})`);
  });
}

function onToggleAccidentalMode() {
  accidentalMode = accidentalMode === "sharp" ? "flat" : "sharp";
  localStorage.setItem(CHORD_ACCIDENTAL_STORAGE_KEY, accidentalMode);
  updateTransposeUI({ animateAccidental: true });
  refreshVisibleChordMarkers();
}

function refreshVisibleChordMarkers() {
  document.querySelectorAll(".chord-marker:not(.note-chord-marker)").forEach((marker) => {
    const existingTimer = chordDissolveTimers.get(marker);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    marker.classList.remove("is-dissolving", "is-dissolving-out", "is-dissolving-in");
    void marker.offsetWidth;
    marker.classList.add("is-dissolving-out");

    const timeoutId = setTimeout(() => {
      marker.textContent = formatChordForDisplay(marker.dataset.raw || "");
      marker.classList.remove("is-dissolving-out");
      marker.classList.add("is-dissolving-in");

      const cleanupId = setTimeout(() => {
        marker.classList.remove("is-dissolving-in");
        chordDissolveTimers.delete(marker);
      }, TRANSPOSE_DISSOLVE_IN_MS);

      chordDissolveTimers.set(marker, cleanupId);
    }, TRANSPOSE_DISSOLVE_OUT_MS);

    chordDissolveTimers.set(marker, timeoutId);
  });

  // Also refresh note-aligned chord markers on transpose
  if (typeof refreshNoteChordMarkers === "function") {
    refreshNoteChordMarkers();
  }
}

function getChordAt(pageNum, row, col) {
  const pageKey = String(pageNum);
  const entries = chordConfig.pages[pageKey];
  if (!Array.isArray(entries)) return "";

  const found = entries.find((entry) => entry.row === row && entry.col === col);
  return found ? found.text : "";
}

function setChordAt(pageNum, row, col, encodedText) {
  const pageKey = String(pageNum);
  const entries = Array.isArray(chordConfig.pages[pageKey]) ? chordConfig.pages[pageKey] : [];
  const idx = entries.findIndex((entry) => entry.row === row && entry.col === col);

  if (!encodedText) {
    if (idx >= 0) entries.splice(idx, 1);
    if (entries.length === 0) {
      delete chordConfig.pages[pageKey];
    } else {
      chordConfig.pages[pageKey] = entries;
    }
    return;
  }

  if (idx >= 0) {
    entries[idx].text = encodedText;
  } else {
    entries.push({ row, col, text: encodedText });
  }

  entries.sort((a, b) => (a.row - b.row) || (a.col - b.col));
  chordConfig.pages[pageKey] = entries;
}

function handleTitleActivatorTap() {
  if (!document.body.classList.contains("viewer-active")) return;

  titleTapCount += 1;
  if (titleTapTimer) clearTimeout(titleTapTimer);
  titleTapTimer = setTimeout(() => {
    titleTapCount = 0;
  }, 1800);

  const required = chordEditorEnabled ? EDITOR_OFF_TAPS : EDITOR_ON_TAPS;
  if (titleTapCount < required) return;

  titleTapCount = 0;
  chordEditorEnabled = !chordEditorEnabled;
  if (chordEditorEnabled && chordsHidden) onToggleChordsHidden();
  localStorage.setItem(EDITOR_STORAGE_KEY, chordEditorEnabled ? "1" : "0");
  updateChordEditorUI();
  renderPage(currentPageNum);

  showToast(chordEditorEnabled ? "Mode edit chord aktif" : "Mode edit chord nonaktif", chordEditorEnabled ? "edit" : "visibility");
}

function updateChordEditorUI() {
  chordEditorToolbar.hidden = !chordEditorEnabled;
  chordSaveBtn.hidden = !chordEditorEnabled;
  document.body.classList.toggle("chord-editor-enabled", chordEditorEnabled);
  if (chordEditorToolbar) {
    chordEditorToolbar.classList.toggle("is-collapsed", chordEditorCollapsed);
  }
  updateTransposeVisibility();
}

function onToggleChordEditorCollapse(event) {
  if (event) event.stopPropagation();
  chordEditorCollapsed = !chordEditorCollapsed;
  localStorage.setItem(CHORD_COLLAPSE_STORAGE_KEY, chordEditorCollapsed ? "1" : "0");
  updateChordEditorUI();
}
;

/* SOURCE: 14-note-chord-editor.js */
// --- 14. Note-Aligned Chord Editor ---
// Detects number notation (1-7, dots, rests) from PDF text content
// and allows chord placement above detected notes.

/**
 * Extract music notation notes from a PDF page using pdf.js text content.
 * Returns an array of note objects with their positions.
 */
// Cache hasil ekstraksi not per PDF+halaman. `pageNotesCache` direset setiap
// ganti lagu, jadi tanpa cache ini setiap next/prev harus menjalankan
// getTextContent() + pengelompokan not lagi (~0,05-0,11 s di DPR HP). Prefetch
// tetangga mengisi cache ini sehingga jalur navigasi bebas biaya tersebut.
// Objeknya dipakai read-only oleh konsumen (createNoteAlignedChordLayer hanya
// membaca), sehingga aman dibagikan antar kunjungan.
const _notesByPdfPage = new Map();
const _NOTES_BY_PAGE_CACHE_MAX = 12;

function _notesCacheKey(url, pageNum) {
  return url && pageNum ? `${url}#${pageNum}` : null;
}

function _getCachedPageNotes(url, pageNum) {
  const key = _notesCacheKey(url, pageNum);
  if (!key) return null;
  return _notesByPdfPage.get(key) || null;
}

function _setCachedPageNotes(url, pageNum, notes) {
  const key = _notesCacheKey(url, pageNum);
  if (!key || !notes) return;
  if (_notesByPdfPage.has(key)) _notesByPdfPage.delete(key);
  _notesByPdfPage.set(key, notes);
  while (_notesByPdfPage.size > _NOTES_BY_PAGE_CACHE_MAX) {
    _notesByPdfPage.delete(_notesByPdfPage.keys().next().value);
  }
}

/** URL PDF lagu yang sedang aktif (untuk kunci cache per lagu). */
function _currentSongPdfUrl() {
  if (typeof pujianItems === "undefined" || !pujianItems) return null;
  const song = pujianItems[currentSongIndex];
  return song && song.fileHref ? song.fileHref : null;
}

/**
 * Ekstraksi not satu halaman dengan cache per PDF+halaman.
 * `url` opsional (dipakai prefetch tetangga); default = lagu yang aktif.
 */
async function extractPageNotes(page, pageNum, url) {
  const num = pageNum || 1;
  const keyUrl = url || _currentSongPdfUrl();
  const cached = _getCachedPageNotes(keyUrl, num);
  if (cached) return cached;
  const result = await _computePageNotes(page);
  _setCachedPageNotes(keyUrl, num, result);
  return result;
}

// The hymn PDFs print an entire voice in one Tj operation. PDF.js may
// collapse its spaces in getTextContent(). Recover actual glyph advances
// only for plain horizontal runs matching a complete detected row.
async function alignPrintedNoteRows(page, rows) {
  const ops = typeof pdfjsLib !== "undefined" && pdfjsLib.OPS;
  if (!ops || !page.getOperatorList || !rows.length) return;
  const { fnArray, argsArray } = await page.getOperatorList();
  let size = 0, origin = null, fresh = false;
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i], args = argsArray[i];
    if (op === ops.setFont) { size = args[1]; continue; }
    if (op === ops.beginText) { fresh = true; origin = null; continue; }
    if (op === ops.endText) { fresh = false; origin = null; continue; }
    if (fresh && (op === ops.setLeadingMoveText || op === ops.moveText)) {
      origin = args;
      fresh = false;
      continue;
    }
    // Skip adjusted spacing, transforms, extra moves and split text runs.
    if (op !== ops.showText || !origin || !(size > 0)) {
      fresh = false;
      origin = null;
      continue;
    }
    const [x, y] = origin;
    origin = null;
    const row = rows.find(r => Math.abs(r.y - y) < 0.1);
    if (!row || Math.abs(row.items[0].fontSize - size) > 0.1) continue;
    let cursor = x;
    const glyphs = [];
    for (const glyph of args[0]) {
      if (!Number.isFinite(glyph?.width) || !/^[0-7. ]$/.test(glyph.unicode)) {
        glyphs.length = 0;
        break;
      }
      const w = glyph.width * size / 1000;
      if (glyph.unicode !== " ") glyphs.push({ str: glyph.unicode, x: cursor, w });
      cursor += w;
    }
    if (glyphs.length !== row.items.length) continue;
    const items = [...row.items].sort((a, b) => a.x - b.x);
    if (glyphs.some((g, j) => items[j].str !== g.str)) continue;
    glyphs.forEach((g, j) => { items[j].x = g.x; items[j].w = g.w; });
  }
}

async function _computePageNotes(page) {
  const textContent = await page.getTextContent();
  const viewport = page.getViewport({ scale: 1 });
  const pageWidth = viewport.width;
  const pageHeight = viewport.height;

  const items = textContent.items
    .map(item => ({
      str: item.str.trim(),
      x: item.transform[4],
      y: item.transform[5],
      w: item.width,
      fontSize: Math.abs(item.transform[3])
    }))
    .filter(item => item.str.length > 0);

  // Find items containing note characters (1-7, 0, .) to determine dominant font size.
  // Some PDFs return multi-char items like "1 . . 1" instead of individual chars.
  const noteCharPattern = /^[0-7.\s]+$/;
  const candidateItems = items.filter(item =>
    noteCharPattern.test(item.str) && /[1-7]/.test(item.str)
  );
  if (candidateItems.length === 0) return { notes: [], pageWidth, pageHeight };

  // Find the most common fontSize among candidate items
  const fontSizeCounts = {};
  candidateItems.forEach(item => {
    const key = Math.round(item.fontSize * 10) / 10;
    fontSizeCounts[key] = (fontSizeCounts[key] || 0) + 1;
  });
  const dominantFontSize = parseFloat(
    Object.entries(fontSizeCounts).sort((a, b) => b[1] - a[1])[0][0]
  );
  const fontSizeTolerance = 1.5;

  // Filter note-like items at the dominant font size
  const singleNotePattern = /^[0-7.]$/;
  const multiNotePattern = /^[0-7.\s]+$/;
  const rawNoteItems = items.filter(item =>
    multiNotePattern.test(item.str) &&
    Math.abs(item.fontSize - dominantFontSize) < fontSizeTolerance
  );

  // Split multi-char items into individual note characters with interpolated positions.
  // Single-char items pass through unchanged.
  const noteItems = [];
  for (const item of rawNoteItems) {
    if (singleNotePattern.test(item.str)) {
      noteItems.push(item);
    } else {
      // Multi-char item like "1 . . 1" — extract individual note chars
      const chars = item.str.split('');
      const totalChars = chars.length;
      if (totalChars <= 1) { noteItems.push(item); continue; }
      // Calculate width per character slot (including spaces)
      const slotWidth = item.w / totalChars;
      for (let i = 0; i < totalChars; i++) {
        const ch = chars[i];
        if (/[0-7.]/.test(ch)) {
          const charX = item.x + i * slotWidth;
          const charW = slotWidth;
          noteItems.push({
            str: ch,
            x: charX,
            y: item.y,
            w: charW,
            fontSize: item.fontSize
          });
        }
      }
    }
  }

  // Group by y-coordinate (items at the same vertical position form a "note row")
  const yTolerance = 2.0; // PDF units
  const rows = [];
  // Sort by y descending (higher y = higher on page in PDF coords)
  const sorted = [...noteItems].sort((a, b) => b.y - a.y);

  for (const item of sorted) {
    const existingRow = rows.find(r => Math.abs(r.y - item.y) < yTolerance);
    if (existingRow) {
      existingRow.items.push(item);
    } else {
      rows.push({ y: item.y, items: [item] });
    }
  }

  // Filter rows that have at least 2 digit items (to avoid picking up stray numbers)
  const musicRows = rows.filter(row => {
    const digits = row.items.filter(i => /^[1-7]$/.test(i.str));
    return digits.length >= 2;
  });

  if (rawNoteItems.some(item => item.str.length > 1)) {
    try {
      await alignPrintedNoteRows(page, musicRows);
    } catch (error) {
      console.warn("Using PDF text positions for notes", error);
    }
  }

  // Create flat array of notes with sequential indices, preserving row grouping
  const notes = [];
  const noteRows = []; // Exposed for per-row sentinel creation
  for (let ri = 0; ri < musicRows.length; ri++) {
    const row = musicRows[ri];
    const sortedItems = [...row.items].sort((a, b) => a.x - b.x);
    const rowNoteIndices = [];
    for (const item of sortedItems) {
      const idx = notes.length;
      rowNoteIndices.push(idx);
      notes.push({
        idx,
        str: item.str,
        x: item.x,
        y: item.y,
        w: item.w,
        xPct: ((item.x + item.w / 2) / pageWidth) * 100,
        yPct: ((1 - item.y / pageHeight) * 100),
        // Text coordinates are baselines. Center editor hit areas on the ink.
        targetYPct: (1 - (item.y + item.fontSize * (item.str === "." ? 0.06 : 0.33)) / pageHeight) * 100,
        rowY: row.y,
        rowIndex: ri,
        isNote: /^[1-7]$/.test(item.str),
        isDot: item.str === '.',
        isRest: item.str === '0'
      });
    }
    noteRows.push({
      rowIndex: ri,
      y: row.y,
      firstIdx: rowNoteIndices[0],
      lastIdx: rowNoteIndices[rowNoteIndices.length - 1]
    });
  }

  return { notes, pageWidth, pageHeight, noteRows };
}

/**
 * Create default note-aligned chord config.
 */
function createDefaultNoteChordConfig() {
  return {
    version: 2,
    type: "note-aligned",
    pages: {}
  };
}

/**
 * Sanitize a loaded note-aligned chord config.
 */
function sanitizeNoteChordConfig(rawConfig) {
  const safe = createDefaultNoteChordConfig();
  if (!rawConfig || typeof rawConfig !== "object") return safe;
  if (rawConfig.version !== 2 || rawConfig.type !== "note-aligned") return safe;

  if (rawConfig.pages && typeof rawConfig.pages === "object") {
    Object.entries(rawConfig.pages).forEach(([pageKey, entries]) => {
      if (!Array.isArray(entries)) return;
      const validEntries = entries
        .map(entry => ({
          noteIdx: Number.isFinite(entry.noteIdx) ? Math.round(entry.noteIdx) : null,
          chord: typeof entry.chord === "string" ? entry.chord.trim() : ""
        }))
        .filter(entry => entry.noteIdx !== null && entry.chord.length > 0);

      if (validEntries.length > 0) {
        // A repeated edit replaces the old value at the same note.
        safe.pages[pageKey] = [...new Map(validEntries.map(e => [e.noteIdx, e])).values()];
      }
    });
  }
  return safe;
}

/**
 * Get chord-v2 URL for a song.
 */
function getNoteChordUrl(song) {
  let url = song.fileHref;
  url = url.replace(/\/pdf\//i, '/chord/');
  url = url.replace(/\.pdf$/i, ".chord.json");
  return url;
}

/**
 * Get chord-v2 filename for download.
 */
function getNoteChordFilename(song) {
  return decodeURIComponent(song.fileHref.split("/").pop() || "chord.json")
    .replace(/\.pdf$/i, ".chord.json");
}

// Keep the original separate from mutable editor state. A failed load must
// never be mistaken for a confirmed missing file when publishing.
let loadedChordBase;
const publishedChords = new Map();

// Cache payload chord JSON (sudah di-parse) per nama file. Fetch di bawah
// memakai `cache: "no-store"` sehingga selalu menembus HTTP cache — tanpa cache
// memori, setiap next/prev harus fetch + JSON.parse ulang (~0,15 s terukur pada
// lagu padat chord). Jumlahnya dibatasi agar pemakaian memori tetap wajar.
const _noteChordPayloadCache = new Map();
const _NOTE_CHORD_PAYLOAD_CACHE_MAX = 12;

/**
 * Simpan payload chord JSON yang sudah di-parse. Yang disimpan adalah payload
 * mentah (BUKAN hasil `sanitizeNoteChordConfig`) supaya tidak ada objek yang
 * dipakai bersama antar lagu dan termutasi oleh editor chord.
 */
function _cacheNoteChordPayload(filename, parsed) {
  if (!filename || !parsed) return;
  if (_noteChordPayloadCache.has(filename)) _noteChordPayloadCache.delete(filename);
  _noteChordPayloadCache.set(filename, parsed);
  while (_noteChordPayloadCache.size > _NOTE_CHORD_PAYLOAD_CACHE_MAX) {
    _noteChordPayloadCache.delete(_noteChordPayloadCache.keys().next().value);
  }
}

/**
 * Load note-aligned chord configuration for the current song.
 */
async function loadNoteChordConfiguration(song) {
  const generation = _openPdfViewerGeneration;
  loadedChordBase = undefined;
  noteChordConfig = createDefaultNoteChordConfig();
  const url = getNoteChordUrl(song);
  const filename = getNoteChordFilename(song);

  try {
    const noteChordAssets = _noteChordAssetSet;

    if (!publishedChords.has(filename) && _missingNoteChordAssetSet.has(filename)) {
      if (generation === _openPdfViewerGeneration) loadedChordBase = { filename, data: null };
      return;
    }

    let parsed = _noteChordPayloadCache.get(filename);
    parsed = publishedChords.get(filename) ?? parsed;
    if (parsed === undefined) {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) {
        if (response.status === 404) {
          if (generation === _openPdfViewerGeneration) loadedChordBase = { filename, data: null };
          noteChordAssets.delete(filename);
          _missingNoteChordAssetSet.add(filename);
        }
        return;
      }
      parsed = JSON.parse(await response.text());
      _cacheNoteChordPayload(filename, parsed);
    }

    noteChordAssets.add(filename);
    _missingNoteChordAssetSet.delete(filename);

    if (parsed.version === 2 && parsed.type === "note-aligned") {
      if (generation !== _openPdfViewerGeneration) return;
      loadedChordBase = { filename, data: parsed };
      noteChordConfig = sanitizeNoteChordConfig(parsed);
    }
  } catch {
    if (generation !== _openPdfViewerGeneration) return;
    noteChordConfig = createDefaultNoteChordConfig();
  }
}

/**
 * Prefetch + parse payload chord JSON tetangga saat idle, supaya next/prev tidak
 * perlu menunggu fetch `no-store` + JSON.parse di jalur kritis navigasi.
 */
async function _prefetchNoteChordConfig(song) {
  if (!song || !song.fileHref) return;
  const filename = getNoteChordFilename(song);
  if (!filename) return;
  if (_noteChordPayloadCache.has(filename)) return;
  if (_missingNoteChordAssetSet.has(filename)) return;

  const url = getNoteChordUrl(song);
  if (!url) return;

  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      // Tandai permanen agar tidak 404 berulang (perilaku sama dengan loader).
      if (response.status === 404) _missingNoteChordAssetSet.add(filename);
      return;
    }
    const parsed = JSON.parse(await response.text());
    _cacheNoteChordPayload(filename, parsed);
  } catch (_e) {
    /* prefetch bersifat best-effort */
  }
}

/**
 * Create the note-aligned chord overlay layer for a page.
 */
function createNoteAlignedChordLayer(pageNum, notes) {
  const layer = document.createElement("div");
  layer.className = `chord-layer note-aligned-layer ${chordEditorEnabled ? "editor-mode" : "viewer-mode"}`;
  if (chordsHidden) layer.classList.add("is-hidden");
  layer.dataset.pageNum = String(pageNum);

  const pageKey = String(pageNum);
  const chordEntries = noteChordConfig?.pages?.[pageKey] || [];

  // Chord vertical offset above note (percentage of page height)
  const chordYOffset = NOTE_CHORD_Y_OFFSET_PCT;

  // Build row groups from notes that have rowIndex
  const noteRows = [];
  const rowMap = new Map();
  notes.forEach(note => {
    if (note.rowIndex === undefined) return;
    if (!rowMap.has(note.rowIndex)) {
      rowMap.set(note.rowIndex, { rowIndex: note.rowIndex, notes: [] });
      noteRows.push(rowMap.get(note.rowIndex));
    }
    rowMap.get(note.rowIndex).notes.push(note);
  });

  if (chordEditorEnabled) {
    // Create note target indicators for clicking
    // First: "before first note" sentinel (intro)
    if (notes.length > 0) {
      const first = notes[0];
      const introX = Math.max(0.5, first.xPct - 5);
      const introTarget = createNoteTarget(NOTE_IDX_BEFORE, introX, first.yPct, "▸", "Intro / sebelum lagu");
      layer.appendChild(introTarget);
    }

    // Per-row start sentinels
    noteRows.forEach(row => {
      if (row.notes.length > 0) {
        const first = row.notes[0];
        const rowStartX = Math.max(1, first.xPct - 2.5);
        const rowStartIdx = noteIdxForRowStart(row.rowIndex);
        const target = createNoteTarget(rowStartIdx, rowStartX, first.yPct, "▸", `Row ${row.rowIndex + 1} start`);
        layer.appendChild(target);
      }
    });

    // Note targets
    notes.forEach(note => {
      const label = note.isNote ? note.str : (note.isDot ? "·" : note.str);
      const target = createNoteTarget(note.idx, note.xPct, note.targetYPct ?? note.yPct, label);
      // A fixed 16px circle covers the next digit at phone page-fit zoom.
      const prev = notes[note.idx - 1], next = notes[note.idx + 1];
      const gap = Math.min(
        prev?.rowIndex === note.rowIndex ? note.xPct - prev.xPct : Infinity,
        next?.rowIndex === note.rowIndex ? next.xPct - note.xPct : Infinity
      );
      if (gap > 0 && Number.isFinite(gap)) target.style.maxWidth = (gap * 0.95) + "%";
      layer.appendChild(target);
    });

    // Per-row end sentinels
    noteRows.forEach(row => {
      if (row.notes.length > 0) {
        const last = row.notes[row.notes.length - 1];
        const rowEndX = Math.min(99, last.xPct + 2.5);
        const rowEndIdx = noteIdxForRowEnd(row.rowIndex);
        const target = createNoteTarget(rowEndIdx, rowEndX, last.yPct, "◂", `Row ${row.rowIndex + 1} end`);
        layer.appendChild(target);
      }
    });

    // Last: "after last note" sentinel (outro)
    if (notes.length > 0) {
      const last = notes[notes.length - 1];
      const outroX = Math.min(99.5, last.xPct + 5);
      const outroTarget = createNoteTarget(NOTE_IDX_AFTER, outroX, last.yPct, "◂", "Outro / setelah lagu");
      layer.appendChild(outroTarget);
    }
  }

  // Build position lookup for chord markers: noteIdx -> {xPct, yPct}
  const effectivePositions = {};

  // Regular notes
  notes.forEach(note => {
    effectivePositions[note.idx] = { xPct: note.xPct, yPct: note.yPct };
  });

  // Intro sentinel
  if (notes.length > 0) {
    effectivePositions[NOTE_IDX_BEFORE] = {
      xPct: Math.max(0.5, notes[0].xPct - 5),
      yPct: notes[0].yPct
    };
  }

  // Per-row sentinels
  noteRows.forEach(row => {
    if (row.notes.length > 0) {
      effectivePositions[noteIdxForRowStart(row.rowIndex)] = {
        xPct: Math.max(1, row.notes[0].xPct - 2.5),
        yPct: row.notes[0].yPct
      };
      effectivePositions[noteIdxForRowEnd(row.rowIndex)] = {
        xPct: Math.min(99, row.notes[row.notes.length - 1].xPct + 2.5),
        yPct: row.notes[row.notes.length - 1].yPct
      };
    }
  });

  // Outro sentinel
  if (notes.length > 0) {
    effectivePositions[NOTE_IDX_AFTER] = {
      xPct: Math.min(99.5, notes[notes.length - 1].xPct + 5),
      yPct: notes[notes.length - 1].yPct
    };
  }

  // Place chord markers above notes
  chordEntries.forEach(entry => {
    // Only the explicit outro sentinel belongs at the end of the song.
    const pos = effectivePositions[entry.noteIdx];
    if (pos) {
      const marker = createNoteChordMarker(entry, pos, chordYOffset);
      layer.appendChild(marker);
    }
  });

  return layer;
}

// Keep labels centered over the selected glyph, even for adjacent notes.
// Use untransformed CSS widths so a pinch preview cannot change the fit.
function fitNoteChordLabels(wrapper) {
  if (!wrapper?.querySelectorAll) return;
  for (const layer of wrapper.querySelectorAll(".note-aligned-layer")) {
    const width = layer.clientWidth;
    if (!width) continue;
    const rows = new Map();
    for (const el of layer.querySelectorAll(".note-chord-marker")) {
      const key = el.style.top;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push({
        el, x: parseFloat(el.style.left) * width / 100, w: el.offsetWidth, scale: 1
      });
    }
    for (const row of rows.values()) {
      row.sort((a, b) => a.x - b.x);
      for (let i = 1; i < row.length; i++) {
        const a = row[i - 1], b = row[i];
        const space = Math.max(1, b.x - a.x - 2);
        const ratio = 2 * space / (a.w + b.w);
        a.scale = Math.min(a.scale, ratio);
        b.scale = Math.min(b.scale, ratio);
      }
      for (const { el, scale } of row) el.style.setProperty("--note-fit", String(scale));
    }
  }
}

let chordFitFrame = null;
function queueChordFit() {
  if (chordFitFrame !== null) return;
  chordFitFrame = requestAnimationFrame(() => {
    chordFitFrame = null;
    fitNoteChordLabels(canvasWrapper);
  });
}

/**
 * Create a clickable note target element for the editor.
 */
function createNoteTarget(noteIdx, xPct, yPct, label, title) {
  const el = document.createElement("div");
  el.className = "note-target";
  if (noteIdx === NOTE_IDX_BEFORE || noteIdx === NOTE_IDX_AFTER || isPerRowSentinel(noteIdx)) {
    el.classList.add("note-target-sentinel");
  }
  el.dataset.noteIdx = String(noteIdx);
  el.style.left = `${xPct}%`;
  el.style.top = `${yPct}%`;
  el.textContent = label;
  if (title) el.title = title;

  // Check if this note already has a chord
  const layer = el.closest?.(".chord-layer");
  const pageNum = layer?.dataset?.pageNum;
  // Highlight will be done after appending to layer

  return el;
}

/**
 * Create a chord marker element positioned above a note.
 */
function createNoteChordMarker(entry, pos, yOffset) {
  const marker = document.createElement("span");
  marker.className = "chord-marker note-chord-marker";
  marker.classList.add(`chord-theme-${chordUiPrefs.theme}`);
  marker.classList.add(`chord-fill-${chordUiPrefs.fill}`);
  marker.classList.add(`chord-fill-color-${chordUiPrefs.fillColor}`);
  if (chordUiPrefs.syncThemeWithAccent) {
    marker.classList.add("chord-theme-accent");
  }
  if (chordUiPrefs.syncFillWithAccent) {
    marker.classList.add("chord-fill-color-accent");
  }
  marker.dataset.noteIdx = String(entry.noteIdx);
  marker.dataset.raw = entry.chord;
  marker.textContent = formatChordForDisplay(entry.chord);
  marker.style.setProperty("--chord-font-size", `${getChordFontSizeRem()}rem`);
  marker.style.setProperty("--chord-fill-opacity", `${chordUiPrefs.fillOpacityPercent}%`);
  marker.style.setProperty("--chord-fill-padding-scale", `${chordUiPrefs.fillPaddingPercent / 100}`);

  // Position: x same as note, y above the note
  marker.style.left = `${pos.xPct}%`;
  marker.style.top = `${pos.yPct - yOffset}%`;

  return marker;
}

/**
 * Handle click on the note-aligned chord layer.
 */
function onNoteAlignedChordClick(event) {
  if (!chordEditorEnabled || !pdfDoc || !document.body.classList.contains("viewer-active")) return;

  // Check if clicking on an existing chord marker
  const marker = event.target.closest(".note-chord-marker");
  if (marker) {
    event.preventDefault();
    event.stopPropagation();

    const layer = marker.closest(".chord-layer");
    const pageNum = parseInt(layer?.dataset.pageNum || "0", 10);
    const noteIdx = parseInt(marker.dataset.noteIdx, 10);
    const existing = marker.dataset.raw || "";
    promptAndSetNoteChord(pageNum, noteIdx, existing);
    return;
  }

  // Check if clicking on a note target
  const target = event.target.closest(".note-target");
  if (target) {
    event.preventDefault();
    event.stopPropagation();

    const layer = target.closest(".chord-layer");
    const pageNum = parseInt(layer?.dataset.pageNum || "0", 10);
    const noteIdx = parseInt(target.dataset.noteIdx, 10);
    const existing = getNoteChordAt(pageNum, noteIdx);
    promptAndSetNoteChord(pageNum, noteIdx, existing);
    return;
  }
}

/**
 * Prompt user for chord input and set it.
 */
function promptAndSetNoteChord(pageNum, noteIdx, existingText) {
  openChordInput(existingText, value => setNoteChordAt(pageNum, noteIdx, value));
}

/**
 * Get chord text at a specific note index on a page.
 */
function getNoteChordAt(pageNum, noteIdx) {
  const pageKey = String(pageNum);
  const entries = noteChordConfig?.pages?.[pageKey];
  if (!Array.isArray(entries)) return "";
  const found = entries.find(e => e.noteIdx === noteIdx);
  return found ? found.chord : "";
}

/**
 * Set chord text at a specific note index on a page.
 */
function setNoteChordAt(pageNum, noteIdx, chordText) {
  const pageKey = String(pageNum);
  const entries = Array.isArray(noteChordConfig.pages[pageKey])
    ? noteChordConfig.pages[pageKey]
    : [];

  const idx = entries.findIndex(e => e.noteIdx === noteIdx);

  if (!chordText) {
    if (idx >= 0) entries.splice(idx, 1);
    if (entries.length === 0) {
      delete noteChordConfig.pages[pageKey];
    } else {
      noteChordConfig.pages[pageKey] = entries;
    }
    return;
  }

  if (idx >= 0) {
    entries[idx].chord = chordText;
  } else {
    entries.push({ noteIdx, chord: chordText });
  }

  entries.sort((a, b) => a.noteIdx - b.noteIdx);
  noteChordConfig.pages[pageKey] = entries;
}

/**
 * Capture one song before opening the modal. Navigation or a delayed file
 * import must not send the wrong data, even while GitHub is responding.
 */
async function openChordPublisher() {
  const song = pujianItems[currentSongIndex];
  const generation = _openPdfViewerGeneration;
  const filename = song && getNoteChordFilename(song);
  const base = loadedChordBase;
  const config = structuredClone(noteChordConfig);
  const isCurrent = () => chordEditorEnabled && document.body.classList.contains("viewer-active")
    && generation === _openPdfViewerGeneration && _renderedPdfHref === song.fileHref
    && pujianItems[currentSongIndex]?.fileHref === song.fileHref && _getViewerPdfDocForSong(song)
    && loadedChordBase === base && JSON.stringify(config) === JSON.stringify(noteChordConfig);
  if (!song || !base || base.filename !== filename || !config || !isCurrent()) {
    showToast("File asal belum siap. Coba buka ulang pujian.", "error");
    return;
  }
  try {
    const { openPublisher } = await import(new URL("./js/chord-publish.mjs?v=1", document.baseURI).href);
    if (!isCurrent()) return;
    openPublisher({
      filename, base: base.data, config, isCurrent,
      saved() {
        if (isCurrent()) loadedChordBase = { filename, data: config };
        // Pages and the generated manifest may still serve the previous revision.
        publishedChords.set(filename, config);
        _cacheNoteChordPayload(filename, config);
        _missingNoteChordAssetSet.delete(filename);
        _noteChordAssetSet.add(filename);
        chordAvailableSet.add(song.fileBase.toLowerCase());
        const badge = document.querySelector('.pujian-item[data-id="' + song.id + '"] .chord-indicator');
        if (badge) {
          badge.classList.replace("no-chord", "has-chord");
          badge.title = "Chord tersedia";
          badge.querySelector("span").textContent = "check_circle";
        }
        window.dispatchEvent(new CustomEvent("gys-chord-published", { detail: song.fileHref }));
      },
    });
  } catch {
    showToast("Buka situs langsung lewat HTTPS dan periksa koneksi.", "error");
  }
}

/**
 * Save (download) the note-aligned chord configuration.
 */
function saveNoteChordConfigurationFile() {
  if (currentSongIndex < 0 || !pujianItems[currentSongIndex]) return;

  const song = pujianItems[currentSongIndex];
  const filename = getNoteChordFilename(song);
  const dataText = JSON.stringify(noteChordConfig, null, 2);

  const blob = new Blob([dataText], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();

  URL.revokeObjectURL(url);
  showToast(`Chord tersimpan: ${filename}`, "download");
}

/**
 * Load a chord file from user's file system into the editor.
 */
function loadNoteChordFromFile() {
  const generation = _openPdfViewerGeneration;
  const input = document.createElement("input");
  input.type = "file";
  input.addEventListener("cancel", () => input.remove(), { once: true });
  input.accept = ".json,.chord.json";
  input.style.display = "none";

  input.addEventListener("change", () => {
    const file = input.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      if (generation !== _openPdfViewerGeneration || !chordEditorEnabled) return;
      try {
        const parsed = JSON.parse(reader.result);
        if (parsed.version === 2 && parsed.type === "note-aligned") {
          noteChordConfig = sanitizeNoteChordConfig(parsed);
          if (chordsHidden) onToggleChordsHidden();
          detectNoteAlignedFamilyChord();
          renderPage(currentPageNum);
          showToast(`Chord dimuat: ${file.name}`, "upload_file");
        } else if (parsed.version === 1) {
          // Legacy grid format - notify user
          showToast("Format chord lama (grid). Gunakan format note-aligned (v2).", "warning");
        } else {
          showToast("Format file tidak dikenali.", "error");
        }
      } catch {
        showToast("Gagal membaca file chord.", "error");
      }
    };
    reader.readAsText(file);
    input.remove();
  });

  document.body.appendChild(input);
  input.click();
}

/**
 * Refresh note-chord markers after transpose/accidental changes.
 * Reuses the dissolve animation from the grid chord system.
 */
function refreshNoteChordMarkers() {
  document.querySelectorAll(".note-chord-marker").forEach(marker => {
    const existingTimer = chordDissolveTimers.get(marker);
    if (existingTimer) clearTimeout(existingTimer);

    marker.classList.remove("is-dissolving", "is-dissolving-out", "is-dissolving-in");
    void marker.offsetWidth;
    marker.classList.add("is-dissolving-out");

    const timeoutId = setTimeout(() => {
      marker.textContent = formatChordForDisplay(marker.dataset.raw || "");
      queueChordFit();
      marker.classList.remove("is-dissolving-out");
      marker.classList.add("is-dissolving-in");

      const cleanupId = setTimeout(() => {
        marker.classList.remove("is-dissolving-in");
        chordDissolveTimers.delete(marker);
      }, TRANSPOSE_DISSOLVE_IN_MS);

      chordDissolveTimers.set(marker, cleanupId);
    }, TRANSPOSE_DISSOLVE_OUT_MS);

    chordDissolveTimers.set(marker, timeoutId);
  });
}

/**
 * Detect family chord from note-aligned chord config.
 * Works the same as the grid version but reads from noteChordConfig.
 */
function detectNoteAlignedFamilyChord() {
  if (!noteChordConfig || !noteChordConfig.pages) return;
  let allChords = [];
  const pageKeys = Object.keys(noteChordConfig.pages).sort((a, b) => parseInt(a) - parseInt(b));

  pageKeys.forEach(key => {
    const entries = noteChordConfig.pages[key] || [];
    const sorted = [...entries].sort((a, b) => a.noteIdx - b.noteIdx);
    sorted.forEach(entry => {
      if (entry.chord && entry.chord.trim()) {
        allChords.push(entry.chord.trim());
      }
    });
  });

  if (allChords.length === 0) return;

  const getRoot = (chordText) => {
    const match = chordText.match(/^([A-Ga-g1-7])([#♯b♭]?)(min|m(?!aj))?/);
    if (!match) return null;
    let r = match[1].toUpperCase();
    let acc = match[2];
    let isMinor = !!match[3];
    if (acc === '♭') acc = 'b';
    if (acc === '♯') acc = '#';
    if (/[1-7]/.test(r)) {
      r = NUMBER_TO_NOTE[r] || 'C';
    }
    return r + acc + (isMinor ? 'm' : '');
  };

  const roots = allChords.map(getRoot).filter(Boolean);
  if (roots.length === 0) return;

  const firstRoot = roots[0];
  const lastRoot = roots[roots.length - 1];

  let detectedRoot = firstRoot;
  if (firstRoot !== lastRoot) {
    const counts = {};
    let max = 0;
    let mostFreq = firstRoot;
    roots.forEach(r => {
      counts[r] = (counts[r] || 0) + 1;
      if (counts[r] > max) {
        max = counts[r];
        mostFreq = r;
      }
    });
    detectedRoot = counts[lastRoot] > 1 ? lastRoot : mostFreq;
  }

  originalFamilyChord = detectedRoot;
  baseTransposeOffset = 0;

  if (originalPdfKey && originalFamilyChord) {
    const pdfSemi = parsePdfKeyToSemitone(originalPdfKey);
    const txtParsed = parseChordToken(originalFamilyChord);
    if (pdfSemi !== null && txtParsed !== null) {
      let diff = pdfSemi - txtParsed.semitone;
      diff = diff % 12;
      if (diff > 6) diff -= 12;
      if (diff < -5) diff += 12;
      baseTransposeOffset = diff;
    }
  }

  if (prefs.preferNaturalChords && originalFamilyChord) {
    const txtParsed = parseChordToken(originalFamilyChord);
    if (txtParsed !== null) {
      const finalBaseSemi = wrapSemitone(txtParsed.semitone + baseTransposeOffset);
      const isBlackKey = [1, 3, 6, 8, 10].includes(finalBaseSemi);
      if (isBlackKey) {
        transposeStep = -1;
      }
    }
  }
}

/**
 * Check if note-aligned chord config has any chords.
 */
function hasNoteAlignedChords() {
  if (!noteChordConfig || !noteChordConfig.pages) return false;
  return Object.values(noteChordConfig.pages).some(page => page && page.length > 0);
}

