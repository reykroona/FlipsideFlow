/**
 * FlipsideFlow — the guided Record flow (Add → Record → Flip → Export), the Library and the
 * one bottom player.  Mixed into vinylApp() (see the end of app.js), so `this` is the same
 * Alpine component: the flow drives the recorder, detection and export code in app.js and
 * the old full editor stays available as the "Workbench" view ("Fix splits").
 */
function vinylFlowMixin() {
    const freshFlow = () => ({
        step: 'add',            // add | record | review | done
        query: '',
        results: [],
        searching: false,
        notice: '',
        release: null,          // manual pick or likely album recognized during capture
        releaseOrigin: null,   // manual | recognition
        captureId: null,
        loadingId: null,
        autoFlip: true,
        showInput: false,
        fileId: null,
        donePath: '',
        doneAlbumId: null,
    });

    return {
        autoExportRecordings: true,
        finishJobs: [],
        finishQueueError: '',
        silenceLearningError: '',
        _finishQueueTimer: null,
        view: 'workbench',      // record | library | workbench
        flow: freshFlow(),
        _flowSeq: 0,
        library: { albums: [], root: '', error: null, loading: false, selectedId: null, filter: '', loaded: false },
        bar: { queue: [], index: -1, playing: false, time: 0, duration: 0, triedMp3: false },

        async initFlow() {
            this.view = this.recordingEnabled ? 'record' : 'library';
            await this.loadLibrary();
            if (this.recordingEnabled) this.pollFinishQueue();
            if (!this.recordingEnabled && !this.library.albums.length) this.view = 'workbench';
            // A recording still running in the backend (window reloaded): go straight to it.
            if (this.recordingActive) {
                this.view = 'record';
                this.flow.step = 'record';
                this.onRecognitionUpdated(this.songRecognition);
            }
            window.addEventListener('keydown', (e) => this.flowKey(e));
        },

        setView(view) {
            if (this.view === view) return;
            this.view = view;
            if (view === 'library') this.loadLibrary();
            if (view === 'workbench' && this.detectedTracks.length) {
                // The waveform was laid out while hidden (zero width): draw it again now it shows.
                this.$nextTick(() => {
                    if (this.analyzing) return;
                    this.destroyWaveform();
                    this.initWaveform();
                });
            }
        },

        /** Space starts / flips / resumes in the Record view and plays / pauses in the Library. */
        flowKey(e) {
            if (e.code !== 'Space' || e.metaKey || e.ctrlKey || e.altKey) return;
            const tag = (e.target?.tagName || '').toLowerCase();
            if (['input', 'textarea', 'select', 'button', 'a', 'audio'].includes(tag) || e.target?.isContentEditable) return;
            if (this.showSettings || this.setupRequired) return;
            if (this.view === 'record' && this.flow.step === 'record') {
                e.preventDefault();
                this.flowPrimary();
            } else if (this.view === 'library' && this.bar.queue.length) {
                e.preventDefault();
                this.toggleBar();
            }
        },

        // ---------------------------------------------------------------- Add

        async flowSearch() {
            const query = this.flow.query.trim();
            if (!query) return;
            if (!this.discogsConfigured) {
                this.flow.notice = 'Add your Discogs token in Settings to look records up. You can also record now and type the names after.';
                return;
            }
            const seq = ++this._flowSeq;
            this.flow.searching = true;
            this.flow.notice = '';
            try {
                const response = await fetch('/api/search', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query, max_results: 12 })
                });
                const data = await response.json();
                if (seq !== this._flowSeq) return;
                if (!response.ok) throw new Error(data.detail || 'Discogs search failed');
                this.flow.results = data.results || [];
                if (!this.flow.results.length) this.flow.notice = 'Nothing found. Try the artist and the album name, or record now and name it after.';
            } catch (error) {
                if (seq === this._flowSeq) this.flow.notice = `${error.message}. Check the connection, or record now and name it after.`;
            } finally {
                if (seq === this._flowSeq) this.flow.searching = false;
            }
        },

        /** Load the full tracklist of a search result (one request, cached by the backend). */
        async fetchRelease(result) {
            this.flow.loadingId = result.id;
            try {
                const response = await fetch(`/api/release/${result.id}`);
                const data = await response.json();
                if (!response.ok) throw new Error(data.detail || 'Could not load this release');
                if (!Array.isArray(data.tracks) || !data.tracks.length) throw new Error('This release has no tracklist on Discogs');
                return data;
            } catch (error) {
                this.notify(`${error.message}. Pick another, or name it yourself.`, { type: 'warning', timeout: 6000 });
                return null;
            } finally {
                this.flow.loadingId = null;
            }
        },

        async flowPick(result) {
            if (this.flow.loadingId) return;
            const seq = ++this._flowSeq;
            const release = await this.fetchRelease(result);
            if (!release || seq !== this._flowSeq) return;
            this.flow.release = release;
            this.flow.releaseOrigin = 'manual';
            this.flowGoRecord();
        },

        flowSkipLookup() {
            this._flowSeq++;
            this.flow.searching = false;
            this.flow.release = null;
            this.flow.releaseOrigin = null;
            this.flow.captureId = null;
            this.flowGoRecord();
        },

        flowBackToAdd() {
            if (this.recordingActive) return;
            this.flow.step = 'add';
        },

        // ---------------------------------------------------------------- Record

        openRecognitionSettings() {
            this.showSettings = true;
            this.$nextTick(() => document.getElementById('recognition-settings')?.scrollIntoView({ block: 'center' }));
        },

        get flowRecognition() {
            const data = this.songRecognition;
            return data.recording_id && data.recording_id === this.recorder.id
                && (this.flow.captureId === data.recording_id || this.flow.fileId === data.recording_id)
                ? data : null;
        },

        get flowRecognitionMessage() {
            const data = this.flowRecognition;
            if (this.flow.release && this.flow.releaseOrigin !== 'recognition') return 'Using the album you selected. Automatic identification is not needed.';
            if (!(data ? data.enabled : this.identifyAlbum) && !data?.song) return 'Automatic identification is off. You can still record and search manually.';
            if (!this.songRecognition.configured && !data?.song) return 'Add your AudD token in Settings to identify the record while recording.';
            if (data?.state === 'waiting' && data.enabled) return `Listening while recording · first check in ${this.formatDuration(Math.max(0, 120 - (this.recorder.seconds || 0)))}`;
            return data?.message || 'Start recording. After 2 recorded minutes, a short WAV excerpt identifies the song and loads its likely album here.';
        },

        /** Live metadata only: never register or analyze the WAV while it is growing. */
        onRecognitionUpdated(data) {
            if (!data?.recording_id || data.recording_id !== this.recorder.id || this.flow.step !== 'record') return;
            if (!this.recordingActive && this.flow.captureId !== data.recording_id) return;
            this.flow.captureId = data.recording_id;
            if (this.flow.release && this.flow.releaseOrigin !== 'recognition') return;
            if (data.selected_release?.tracks?.length) {
                this.flow.release = data.selected_release;
                this.flow.releaseOrigin = 'recognition';
            } else if (data.selection === 'manual' && this.flow.releaseOrigin === 'recognition') {
                this.flow.release = null;
                this.flow.releaseOrigin = null;
            }
        },

        get flowSides() {
            return this.flow.release ? this.releaseSides(this.flow.release) : [];
        },

        get flowTitle() {
            const release = this.flow.release;
            if (release) return `${release.artist} — ${release.title}`;
            return this.recordingTitle.trim() || 'New record';
        },

        get flowSideIndex() {
            const letter = this.recorder.side || 'A';
            return Math.max(0, letter.charCodeAt(0) - 65);
        },

        /** Side chips: done / live / waiting, from the release's sides (or just the count so far). */
        get flowSideChips() {
            const index = this.recordingActive || this.recorder.state === 'finished' ? this.flowSideIndex : -1;
            const live = this.recorder.state === 'recording';
            const sides = this.flowSides.length
                ? this.flowSides.map(g => ({ label: g.side || 'A', seconds: g.totalSeconds, tracks: g.tracks.length }))
                : Array.from({ length: Math.max(1, index + 1) }, (_, i) => ({ label: String.fromCharCode(65 + i), seconds: null, tracks: null }));
            return sides.map((side, i) => ({
                ...side,
                state: i < index ? 'done' : i === index ? (live ? 'live' : this.recordingActive ? 'paused' : 'done') : 'next'
            }));
        },

        get flowExpectedSide() {
            return this.flowSides[this.flowSideIndex] || null;
        },

        /** The current side's tracks laid out by length, filling in as the side plays. */
        get flowRuler() {
            const side = this.flowExpectedSide;
            if (!side) return [];
            const played = this.recordingActive ? (this.recorder.side_seconds || 0) : 0;
            let at = 0;
            return side.tracks.map(track => {
                const length = this.parseTrackDuration(track.duration) || 180;
                const start = at;
                at += length;
                const fill = Math.max(0, Math.min(1, (played - start) / length));
                return { position: track.position, title: track.title, length, fill, now: fill > 0 && fill < 1 };
            });
        },

        get flowNowPlaying() {
            return this.flowRuler.find(t => t.now) || null;
        },

        /** LED segments for one channel: 30 segments over -60..0 dBFS, amber from -12, red from -3. */
        ledSegments(db) {
            const lit = Math.round(Math.max(0, Math.min(1, ((db ?? -120) + 60) / 60)) * 30);
            return Array.from({ length: 30 }, (_, i) => {
                if (i >= lit) return '';
                const level = -60 + (i + 1) * 2;
                return level > -3 ? 'r' : level > -12 ? 'y' : 'g';
            });
        },

        get flowInputLabel() {
            const input = this.recordingInput;
            if (!input.device_name) return 'No input selected';
            return `${input.device_name} · inputs ${input.left}–${input.right} · ${input.rate / 1000} kHz`;
        },

        async flowGoRecord() {
            this.flow.step = 'record';
            if (this.flow.release) this.recordingTitle = `${this.flow.release.artist} — ${this.flow.release.title}`.slice(0, 120);
            if (!this.recordingDevices.length) await this.refreshRecordingDevices();
            if (this.recordingInput.device === '') {
                this.flow.showInput = true;
                return;
            }
            // Live meters right away, so the level can be checked before the needle drops.
            if (!this.recordingActive && this.recorder.state !== 'monitoring') {
                await this.recordingAction('monitor', this.recordingInput);
            }
        },

        async flowStart() {
            if (this.recordingBusy) return;
            if (this.recorder.state !== 'monitoring') {
                await this.recordingAction('monitor', this.recordingInput);
                if (this.recorder.state !== 'monitoring') return;
            }
            await this.recordingAction('start', {
                title: this.recordingTitle,
                // A release picked up front needs no song recognition.
                identify_album: this.flow.releaseOrigin !== 'manual' && this.identifyAlbum,
                auto_flip: this.flow.autoFlip,
                side_lengths: this.flowSides.map(g => g.totalSeconds || 0),
            });
        },

        async flowFlip() {
            await this.recordingAction('pause', { side_flip: true });
        },

        async flowResume() {
            await this.recordingAction('resume');
        },

        /** The one big button: start, flip, or resume. */
        flowPrimary() {
            if (this.recordingBusy) return;
            if (this.recorder.state === 'recording') return this.flowFlip();
            if (this.recorder.state === 'paused') return this.flowResume();
            return this.flowStart();
        },

        async flowFinish() {
            if (!this.recordingActive || this.recordingBusy) return;
            const result = await this.recordingAction('stop', {
                // Without AudD or a picked album the job could only fail: go to the Export step instead.
                auto_export: this.autoExportRecordings && this.autoExportReady,
                release_id: this.flow.releaseOrigin === 'manual' ? this.flow.release?.id : null,
                output_format: this.outputFormat, restoration_level: this.restorationLevel
            });
            if (result?.queued_job) {
                if (this.recordingInput.device !== '') await this.recordingAction('monitor', this.recordingInput);
                return;
            }
            if (this.flow.step === 'record' && !this.recordingActive && this.recorder.state !== 'recording') {
                // stop() handed the file to onRecordedFileAccepted; without one, nothing was saved.
                if (!this.flow.fileId) this.notify(this.recordingError || 'Nothing was recorded.', { type: 'warning' });
            }
        },

        async flowChangeInput() {
            if (this.recordingActive) return;
            if (this.recorder.state === 'monitoring') await this.recordingAction('stop');
            this.flow.showInput = true;
        },

        async flowApplyInput() {
            this.flow.showInput = false;
            await this.recordingAction('monitor', this.recordingInput);
        },

        /** app.js hook: a recording was stopped and opened.  Returns true when the flow handled it. */
        onRecordedFileAccepted(file) {
            if (this.view !== 'record') return false;
            this.flow.fileId = file.id;
            this.flow.step = 'review';
            const release = this.flow.release;
            if (release) {
                const flips = (file.recording_side_markers || []).length;
                const sides = this.releaseSides(release).slice(0, flips + 1).map(g => g.side);
                this.searchSeq++;              // the file-name search selectFile started is not needed
                this.searchLoading = false;
                // selectFile may already have applied saved recognition and started detection.
                if (this.selectedRelease?.id !== release.id) {
                    this.selectRelease(release, { sides, automatic: this.flow.releaseOrigin === 'recognition' });
                }
            } else {
                this.flow.query = this.recordingTitle.replace(/\s+[-–—]\s+/, ' ').trim();
                this.flow.results = [];
                if (!this.applyRecognitionToCurrentFile() && this.flow.query && this.discogsConfigured) this.flowSearch();
            }
            this.notify('Recording saved.', { type: 'success' });
            return true;
        },

        onRecordingQueued(data) {
            this._flowSeq++;
            const autoFlip = this.flow.autoFlip;
            this.flow = { ...freshFlow(), step: 'record', autoFlip };
            this.recordingTitle = '';
            this.finishJobs = [{ ...data.queued_job, title: data.file.filename, message: 'Queued for processing.' },
                ...this.finishJobs.filter(j => j.id !== data.queued_job.id)];
            this.notify('Saved and queued. Ready for the next record.', { type: 'success' });
        },

        /** Automatic export can only identify the album with AudD or a Discogs pick made before recording. */
        get autoExportReady() {
            return !!this.songRecognition.configured || (this.flow.releaseOrigin === 'manual' && !!this.flow.release);
        },

        get pendingFinishJobs() { return this.finishJobs.filter(j => j.state !== 'complete'); },
        get reviewFinishJobs() { return this.finishJobs.filter(j => j.state === 'needs_review'); },
        get activeFinishJobs() { return this.finishJobs.filter(j => !['complete', 'needs_review'].includes(j.state)); },

        async pollFinishQueue() {
            try {
                const data = await this.recordingRequest('finish-queue');
                if (this._recordingDisposed) return;
                const completed = (data.jobs || []).some(j => j.state === 'complete' && this.finishJobs.some(old => old.id === j.id && old.state !== 'complete'));
                this.finishJobs = data.jobs || [];
                this.finishQueueError = '';
                if (completed) await this.loadLibrary();
            } catch (error) { this.finishQueueError = 'Background status unavailable. Originals remain saved; reconnect to check progress.'; }
            finally {
                if (!this._recordingDisposed) {
                    clearTimeout(this._finishQueueTimer);
                    this._finishQueueTimer = setTimeout(() => this.pollFinishQueue(), 3000);
                }
            }
        },

        async openFinishReview(job) {
            if (this.analyzing || this.isProcessing) {
                this.notify('Wait for the current edit or export to finish before opening another recording.', { type: 'warning' });
                return;
            }
            // The Record view shows one step at a time: while a record is being made, review in the Workbench.
            const inWorkbench = this.recordingActive;
            if (this.currentFileId === job.id) {
                if (inWorkbench) this.setView('workbench');
                else this.showFlowReview(job.id);
                return;
            }
            try {
                const data = await this.recordingRequest(`finish-queue/${job.id}/open`, {});
                const file = { ...data.file, recognition: data.file.recognition || {}, importRecognitionDismissed: true };
                this.uploadedFiles = [...this.uploadedFiles.filter(f => f.id !== file.id), file];
                this.selectFile(file.id);
                this.searchSeq++;
                this.searchLoading = false;
                this.selectedRelease = data.release;
                this.selectedSides = data.sides || [];
                if (data.release && !this.selectedSides.length) this.selectedSides = this.releaseSides(data.release).map(g => g.side);
                this.detectedTracks = (data.tracks || []).map(t => ({ ...t, ignored: false }));
                if (this.detectedTracks.length) this.markEdited();
                this.resetMappingToTargets();
                if (inWorkbench) {
                    this.setView('workbench');
                } else {
                    this.showFlowReview(file.id);
                    // An album but no splits yet (the job stopped early): place them now.
                    if (data.release && !this.detectedTracks.length) this.redetectForTargets();
                }
            } catch (error) { this.notify(error.message, { type: 'warning' }); }
        },

        /** The simple Export step (track list, play, Export; Fix splits opens the Workbench). */
        showFlowReview(fileId) {
            this._flowSeq++;
            const autoFlip = this.flow.autoFlip;
            this.flow = { ...freshFlow(), step: 'review', fileId, autoFlip };
            const song = this.currentFile?.recognition?.song;
            this.flow.query = song ? `${song.artist} ${song.album || ''}`.trim() : this.cleanFilename(this.currentFile?.filename || '');
            this.view = 'record';
            window.scrollTo(0, 0);
        },

        async learnSilence(action = 'start') {
            this.silenceLearningError = '';
            try {
                const data = await this.recordingRequest(`silence/${action}`, {});
                this.recorder.calibration = data.calibration;
                if (data.config) this.config = { ...this.config, ...data.config };
            } catch (error) { this.silenceLearningError = error.message; }
        },

        // ---------------------------------------------------------------- Review & export

        get flowFile() {
            return this.uploadedFiles.find(f => f.id === this.flow.fileId) || null;
        },

        /** Detected tracks with their names and a length check against Discogs. */
        get flowTracks() {
            const release = this.selectedRelease;
            const manual = release?.manual ? this.manualPositions(this.detectedTracks) : null;
            return this.detectedTracks.map((track, idx) => {
                const rt = release?.tracks?.[this.customMapping[idx]];
                const expected = rt && !release.manual ? this.parseTrackDuration(rt.duration) : null;
                const diff = expected ? Math.abs(track.duration - expected) : null;
                return {
                    idx, track, position: manual ? manual[idx] : (rt?.position || `${idx + 1}`),
                    title: rt?.title || `Track ${track.number}`, expected,
                    check: diff === null ? 'none' : diff <= 4 ? 'ok' : 'check',
                };
            });
        },

        get flowChecksOk() {
            const rows = this.flowTracks.filter(r => !r.track.ignored);
            return rows.length > 0 && rows.every(r => r.check !== 'check') && !this.showTrackCountMismatch;
        },

        async flowPickForFile(result) {
            if (this.flow.loadingId || this.analyzing) return;
            const release = await this.fetchRelease(result);
            if (!release) return;
            const flips = (this.currentFile?.recording_side_markers || []).length;
            const sides = flips ? this.releaseSides(release).slice(0, flips + 1).map(g => g.side) : null;
            this.selectRelease(release, { sides });
        },

        flowFixSplits() {
            this.setView('workbench');
            this.$nextTick(() => document.getElementById('release-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
        },

        async flowExport() {
            if (this.isProcessing || this.analyzing) return;
            await this.processFile();
        },

        /** app.js hook: an export finished. */
        async onExportComplete(fileId, outputPath) {
            // Fix splits exports in the Workbench. Finish the matching recording flow
            // regardless of the visible tab, before the library's disk scan returns.
            const flow = this.flow;
            if (fileId === flow.fileId && ['review', 'done'].includes(flow.step) && !this.recordingActive) {
                flow.donePath = outputPath || '';
                flow.step = 'done';
            }
            await this.loadLibrary();
            // The user may already have started the next record during the refresh.
            if (this.flow !== flow || fileId !== flow.fileId || flow.step !== 'done') return;
            const folderName = (outputPath || '').split(/[\\/]/).pop();
            const album = this.library.albums.find(a => a.folder === folderName || a.folder.endsWith('/' + folderName));
            flow.doneAlbumId = album?.id || null;
        },

        flowOpenInLibrary() {
            if (this.flow.doneAlbumId) this.library.selectedId = this.flow.doneAlbumId;
            this.setView('library');
        },

        flowRecordNext() {
            if (this.recordingActive || this.recordingBusy || this.isProcessing || this.analyzing) return;
            this._flowSeq++;
            this.resetForNextFile();
            this.flow = freshFlow();
            this.recordingTitle = '';
            this.setView('record');
        },

        // ---------------------------------------------------------------- Library

        async loadLibrary() {
            this.library.loading = true;
            try {
                const response = await fetch('/api/library');
                const data = await response.json();
                if (!response.ok) throw new Error(data.detail || 'Could not read the library');
                this.library.albums = data.albums || [];
                this.library.root = data.root || '';
                this.library.error = data.error || null;
                if (this.library.selectedId && !this.library.albums.some(a => a.id === this.library.selectedId)) {
                    this.library.selectedId = null;
                }
            } catch (error) {
                this.library.error = error.message;
            } finally {
                this.library.loading = false;
                this.library.loaded = true;
            }
            if (this.recordingEnabled) this.loadSavedRecordings();
        },

        get libraryAlbums() {
            const q = this.library.filter.trim().toLowerCase();
            if (!q) return this.library.albums;
            return this.library.albums.filter(a =>
                `${a.artist} ${a.title} ${a.year} ${a.tracks.map(t => t.title).join(' ')}`.toLowerCase().includes(q));
        },

        get libraryAlbum() {
            return this.library.albums.find(a => a.id === this.library.selectedId) || null;
        },

        get libraryTrackCount() {
            return this.library.albums.reduce((n, a) => n + a.tracks.length, 0);
        },

        /** Saved recordings never exported: the library's "needs review" row. */
        get unfinishedRecordings() {
            const exported = new Set(this.library.albums.flatMap(a => (a.sources || []).map(s => s.session_id)));
            return this.savedRecordings.filter(r => !exported.has(r.id) && !this.finishJobs.some(j => j.id === r.id));
        },

        selectAlbum(album) {
            this.library.selectedId = this.library.selectedId === album.id ? null : album.id;
        },

        coverUrl(album) {
            return album?.has_cover ? `/api/library/cover/${album.id}?v=${Math.round(album.added)}` : '';
        },

        initials(text) {
            return (text || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
        },

        async revealInFinder(id) {
            try {
                const response = await fetch(`/api/library/reveal/${id}`, { method: 'POST' });
                if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || 'Could not open Finder');
            } catch (error) {
                this.notify(error.message, { type: 'error' });
            }
        },

        /** Reopen the recording an album came from in the Workbench, to split it again. */
        async resplitAlbum(album) {
            const source = [...(album.sources || [])].reverse().find(s => s.available);
            const saved = source && this.savedRecordings.find(r => r.id === source.session_id);
            if (!saved) {
                this.notify('The original recording for this album is not in Saved recordings any more.', { type: 'warning' });
                return;
            }
            this.setView('workbench');
            await this.openRecordedFile(saved.id);
        },

        async continueRecording(item) {
            this.flow = freshFlow();
            this.view = 'record';
            this.flow.step = 'review';
            await this.openRecordedFile(item.id);
        },

        // ---------------------------------------------------------------- Bottom player

        get barItem() {
            return this.bar.queue[this.bar.index] || null;
        },

        albumQueue(album) {
            return album.tracks.map(t => ({
                src: `/api/library/audio/${t.id}`, mp3: `/api/library/audio/${t.id}?mp3=1`,
                title: t.title, subtitle: `${album.artist} — ${album.title}`, cover: this.coverUrl(album),
                trackId: t.id, albumId: album.id, position: t.position, start: 0, end: null,
            }));
        },

        playAlbum(album, index = 0) {
            this.bar.queue = this.albumQueue(album);
            this.playBarIndex(index);
        },

        /** Review a detected track in full: the whole recording, limited to the track's range. */
        playReviewTrack(row) {
            const file = this.currentFile;
            if (!file) return;
            const { track } = row;
            const queue = this.flowTracks.filter(r => !r.track.ignored).map(r => ({
                src: `/api/audio/${file.id}#t=${r.track.start.toFixed(2)},${r.track.end.toFixed(2)}`, mp3: null,
                title: r.title, subtitle: this.selectedRelease ? `${this.selectedRelease.artist} — ${this.selectedRelease.title}` : file.filename,
                cover: this.selectedRelease?.cover_url || '', trackId: `rev-${r.idx}`, position: r.position,
                start: r.track.start, end: r.track.end,
            }));
            this.bar.queue = queue;
            this.playBarIndex(Math.max(0, queue.findIndex(q => q.trackId === `rev-${row.idx}`)));
            void track;
        },

        playBarIndex(index) {
            const el = this.$refs.barPlayer;
            const item = this.bar.queue[index];
            if (!el || !item) return;
            this.stopWaveform();
            if (this.currentPlayingTrack) this.stopPreview();
            this.bar.index = index;
            this.bar.triedMp3 = false;
            this.bar.time = 0;
            this.bar.duration = item.end !== null ? item.end - item.start : 0;
            el.src = item.src;
            el.volume = this.playbackVolume;
            el.play().catch(err => { if (err.name !== 'AbortError') this.onBarError(); });
        },

        toggleBar() {
            const el = this.$refs.barPlayer;
            if (!el || !this.barItem) return;
            if (el.paused) {
                this.stopWaveform();
                if (this.currentPlayingTrack) this.stopPreview();
                el.play().catch(() => {});
            } else {
                el.pause();
            }
        },

        pauseBar() {
            const el = this.$refs.barPlayer;
            if (el && !el.paused) el.pause();
        },

        barNext() {
            if (this.bar.index + 1 < this.bar.queue.length) this.playBarIndex(this.bar.index + 1);
            else this.pauseBar();
        },

        barPrev() {
            const el = this.$refs.barPlayer;
            if (el && this.bar.time > 3) { el.currentTime = this.barItem?.start || 0; return; }
            if (this.bar.index > 0) this.playBarIndex(this.bar.index - 1);
        },

        onBarTime() {
            const el = this.$refs.barPlayer;
            const item = this.barItem;
            if (!el || !item) return;
            this.bar.time = Math.max(0, el.currentTime - item.start);
            if (item.end === null) this.bar.duration = Number.isFinite(el.duration) ? el.duration : 0;
            else if (el.currentTime >= item.end - 0.05) this.barNext();
        },

        seekBar(value) {
            const el = this.$refs.barPlayer;
            const item = this.barItem;
            if (!el || !item) return;
            el.currentTime = (item.start || 0) + Number(value);
        },

        /** The original can't play here (AIFF in some browsers): fall back to an MP3 copy once. */
        onBarError() {
            const el = this.$refs.barPlayer;
            const item = this.barItem;
            if (!el || !item) return;
            if (item.mp3 && !this.bar.triedMp3) {
                this.bar.triedMp3 = true;
                el.src = item.mp3;
                el.play().catch(() => {});
                return;
            }
            this.bar.playing = false;
            this.notify(`Could not play "${item.title}".`, { type: 'error' });
        },

        isBarTrack(trackId) {
            return this.barItem?.trackId === trackId;
        },
    };
}
