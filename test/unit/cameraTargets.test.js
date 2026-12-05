const assert = require('node:assert/strict');

// Plain TypeScript without imports at runtime: Node.js >= 22.18 strips the types itself
const {
    actionOf,
    cameraOfNumber,
    cameraTarget,
    numbersOf,
    pictureState,
} = require('../../src-shared/src/cameraTargets.ts');

const DOOR = { number: '**11', numberLabel: 'Haustür', actionLabel: 'Tür öffnen' };

describe('Station at a camera', () => {
    it('the first camera has the number and the action of the phone', () => {
        assert.deepEqual(cameraTarget({ ...DOOR, camera2Number: '**12' }, 0), { slot: 0, numbers: ['**11'], ...DOOR });
    });

    it('the second camera has its own number and action', () => {
        const settings = { ...DOOR, camera2Number: ' **12 ', camera2NumberLabel: 'Tor', camera2ActionLabel: 'Tor auf' };
        assert.deepEqual(cameraTarget(settings, 1), {
            slot: 1,
            number: '**12',
            numbers: ['**12'],
            numberLabel: 'Tor',
            actionLabel: 'Tor auf',
        });
    });

    it('the second camera without its own settings has those of the phone', () => {
        assert.deepEqual(cameraTarget(DOOR, 1), { slot: 1, numbers: ['**11'], ...DOOR });
    });

    it('a station has several numbers, e.g. one per bell button: the call button calls the first one', () => {
        assert.deepEqual(numbersOf(' **6221, **6222;**6223  100 '), ['**6221', '**6222', '**6223', '100']);
        assert.deepEqual(numbersOf(''), []);
        assert.deepEqual(numbersOf(undefined), []);
        const target = cameraTarget({ number: '**6231,**6232', camera2Number: '**6221, **6222' }, 1);
        assert.equal(target.number, '**6221');
        assert.deepEqual(target.numbers, ['**6221', '**6222']);
        assert.equal(cameraTarget({ number: '**6231,**6232' }, 0).number, '**6231');
    });

    it('an own number does not take the text of the other number', () => {
        assert.equal(cameraTarget({ ...DOOR, camera2Number: '**12' }, 1).numberLabel, '');
    });

    it('finds the camera of a number', () => {
        const cameras = [{ numbers: ['**11'] }, { numbers: ['**6221', '**6222'] }];
        assert.equal(cameraOfNumber(cameras, '**6222'), 1);
        assert.equal(cameraOfNumber(cameras, '**6221'), 1);
        assert.equal(cameraOfNumber(cameras, '**11'), 0);
        assert.equal(cameraOfNumber(cameras, '100'), -1);
        // no number never matches a camera without one
        assert.equal(cameraOfNumber([{ numbers: [] }], ''), -1);
    });
});

describe('Action of a camera', () => {
    const settings = {
        actionDtmf: '#9',
        actionOid: 'door.open',
        actionReset: 2,
        camera2ActionLabel: 'Tor auf',
        camera2ActionDtmf: '#8',
        camera2ActionOid: 'gate.open',
        camera2ActionReset: '5',
    };

    it('the second camera does its own action', () => {
        assert.deepEqual(actionOf(settings, 1), { dtmf: '#8', oid: 'gate.open', reset: '5' });
    });

    it('the first camera and the phone do the action of the phone', () => {
        assert.deepEqual(actionOf(settings, 0), { dtmf: '#9', oid: 'door.open', reset: 2 });
    });

    it('the second camera without its own button does the action of the phone', () => {
        assert.deepEqual(actionOf({ ...settings, camera2ActionLabel: '' }, 1), {
            dtmf: '#9',
            oid: 'door.open',
            reset: 2,
        });
    });
});

describe('Picture of the phone', () => {
    const cameras = [{ numbers: ['**11'] }, { numbers: ['**12', '**13'] }];
    const base = { cameras, call: 'none', remoteVideo: false, cameraAlways: true, peerNumber: '', chosen: null };

    it('without a call and without "camera always" no picture: the number of the phone', () => {
        assert.deepEqual(pictureState({ ...base, cameraAlways: false }), { sources: [], source: null, camera: -1 });
    });

    it('without a call the buttons follow the picture chosen', () => {
        assert.deepEqual(pictureState(base), { sources: ['camera0', 'camera1'], source: 'camera0', camera: 0 });
        assert.equal(pictureState({ ...base, chosen: 'camera1' }).camera, 1);
    });

    it('a call of a number of a camera starts with its picture', () => {
        for (const call of ['incoming', 'calling', 'incall']) {
            for (const peerNumber of ['**12', '**13']) {
                const state = pictureState({ ...base, cameraAlways: false, call, peerNumber });
                assert.equal(state.source, 'camera1', `${call} ${peerNumber}`);
                assert.equal(state.camera, 1, `${call} ${peerNumber}`);
            }
        }
    });

    it('any other call starts with the first picture and the number of the phone', () => {
        const state = pictureState({ ...base, call: 'incoming', peerNumber: '100' });
        assert.equal(state.source, 'camera0');
        assert.equal(state.camera, 0);
    });

    it('the video of the other party wins; the buttons stay with the camera of the call', () => {
        const state = pictureState({ ...base, call: 'incall', remoteVideo: true, peerNumber: '**12' });
        assert.deepEqual(state, { sources: ['remote', 'camera0', 'camera1'], source: 'remote', camera: 1 });
        assert.equal(pictureState({ ...base, call: 'incall', remoteVideo: true, peerNumber: '100' }).camera, -1);
    });

    it('a picture chosen during a call takes the buttons with it', () => {
        const state = pictureState({ ...base, call: 'incall', peerNumber: '**11', chosen: 'camera1' });
        assert.equal(state.source, 'camera1');
        assert.equal(state.camera, 1);
    });

    it('a choice that is not available any more falls back', () => {
        // the video of the other party ended
        const state = pictureState({ ...base, call: 'incall', peerNumber: '**12', chosen: 'remote' });
        assert.equal(state.source, 'camera1');
    });
});
