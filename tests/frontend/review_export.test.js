const fs = require('fs'), path = require('path'), assert = require('assert');
const read = name => fs.readFileSync(path.join(__dirname, '../../backend/static', name), 'utf8');
const vinylApp = new Function(read('flow.js') + '\n' + read('app.js') + ';return vinylApp;')();

function setup() {
    const app = vinylApp();
    app.view = 'record';
    app.flow.step = 'review';
    app.flow.fileId = 'first';
    app.recorder = {state: 'finished', id: 'first'};
    app.recordingEnabled = true;
    app.recordingDevices = [{id: 1, name: 'Test input', channels: 2}];
    app.recordingInput.device = 1;
    app.uploadedFiles = [{id: 'first', filename: 'Album.wav', status: 'uploaded'}];
    app.currentFile = app.uploadedFiles[0];
    app.currentFileId = 'first';
    app.selectedRelease = {id: 42, artist: 'Artist', title: 'Album', tracks: [
        {position: 'A1', title: 'First'}, {position: 'A2', title: 'Second'},
    ]};
    app.detectedTracks = [
        {number: 1, start: 1, end: 122, duration: 121},
        {number: 2, start: 122, end: 240, duration: 118},
    ];
    app.customMapping = [0, 1];
    app.markEdited();
    app.$nextTick = () => {}; // waveform rendering is covered separately
    app.notify = () => {};
    app.loadLibrary = async () => { app.library.albums = [{id: 'album', folder: 'Artist - Album'}]; };
    return app;
}

(async () => {
    const originalFetch = global.fetch;
    const originalInterval = global.setInterval;
    try {
        for (const completion of ['websocket', 'poll']) {
            const app = setup();
            app.flowFixSplits();
            assert.equal(app.view, 'workbench');
            let poll, submitted;
            global.setInterval = callback => { poll = callback; return 1; };
            global.fetch = async (url, options) => {
                if (url === '/api/process') {
                    submitted = JSON.parse(options.body);
                    return {ok: true, json: async () => ({job_id: 'export-first'})};
                }
                assert.equal(url, '/api/process/export-first');
                return {ok: true, json: async () => ({status: 'complete', file_id: 'first',
                    tracks: ['A1.flac', 'A2.flac'], output_path: '/output/Artist - Album'})};
            };
            await app.processFile();
            assert.equal(submitted.track_boundaries[0].end, 122, 'export uses the edited split');
            assert.equal(app.isProcessing, true);
            if (completion === 'websocket') {
                app.handleWebSocketMessage({type: 'complete', file_id: 'first',
                    tracks: ['A1.flac', 'A2.flac'], output_path: '/output/Artist - Album'});
            } else {
                await poll();
            }
            await Promise.resolve();
            assert.equal(app.isProcessing, false);
            assert.equal(app.currentFile.status, 'completed');
            assert.equal(app.flow.step, 'done', `${completion}: finishing in Fix splits must unlock the next record`);
            assert.equal(app.flow.doneAlbumId, 'album');
            assert.equal(app.view, 'workbench', 'completion must not force a tab change');
            app.flowRecordNext();
            assert.equal(app.view, 'record');
            assert.equal(app.flow.step, 'add');
            assert.equal(app.flow.fileId, null);
            assert.equal(app.currentFileId, null);

            const actions = [];
            app.recordingRequest = async action => {
                actions.push(action);
                return {id: 'second', state: action === 'start' ? 'recording' : 'monitoring'};
            };
            await app.flowGoRecord();
            await app.flowStart();
            assert.deepEqual(actions, ['monitor', 'start']);
            assert.equal(app.recordingActive, true, 'another capture can start without relaunching');
            app.destroy();
        }
    } finally {
        global.fetch = originalFetch;
        global.setInterval = originalInterval;
    }

    const app = setup();
    app.view = 'library';
    app.currentFile.status = 'completed';
    let finishLibrary;
    app.loadLibrary = () => new Promise(resolve => { finishLibrary = resolve; });
    const completion = app.onExportComplete('first', '/output/Artist - Album');
    assert.equal(app.flow.step, 'done', 'a slow library refresh must not block the next recording');
    assert.equal(app.view, 'library');
    app.flowRecordNext();
    finishLibrary();
    await completion;
    assert.equal(app.flow.step, 'add', 'late library results must not resurrect the previous flow');
    assert.equal(app.flow.donePath, '');

    app.loadLibrary = async () => {};
    app.flow.step = 'record';
    app.recorder = {id: 'second', state: 'recording'};
    await app.onExportComplete('first', '/output/Artist - Album');
    assert.equal(app.flow.step, 'record', 'another file finishing must not interrupt capture');
    app.flowRecordNext();
    assert.equal(app.flow.step, 'record', 'next-record controls must not reset an active capture');
    app.destroy();

    const failed = setup();
    failed.isProcessing = true;
    failed.handleWebSocketMessage({type: 'error', file_id: 'first', message: 'Export failed', recoverable: false});
    assert.equal(failed.flow.step, 'review', 'failed exports must remain reviewable');
    failed.destroy();
})().catch(error => { console.error(error); process.exit(1); });
