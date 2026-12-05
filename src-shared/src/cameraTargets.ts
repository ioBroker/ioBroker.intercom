/**
 * The station at a camera. While the picture of the second camera is shown, the call button calls its number and the
 * action button does its action - e.g. the gate at the camera of the driveway, while the phone calls the front door
 * otherwise. A call of that number, in or out, starts with its picture. A station may have several numbers, e.g. one
 * per bell button: the call button calls the first one, a call of any of them shows the picture.
 *
 * Plain TypeScript without imports at runtime, so that the unit tests can load it.
 */

/** The settings of the call and the action, as vis-2, the devices app and the web component save them */
export interface CameraTargetSettings {
    number?: string;
    numberLabel?: string;
    actionLabel?: string;
    actionDtmf?: string;
    actionOid?: string;
    actionReset?: number | string;
    /** Numbers of the station at the second camera, separated by commas; empty: `number` */
    camera2Number?: string;
    camera2NumberLabel?: string;
    /** Action button while the second picture is shown; empty: the action button of the phone */
    camera2ActionLabel?: string;
    camera2ActionDtmf?: string;
    camera2ActionOid?: string;
    camera2ActionReset?: number | string;
}

/** What the call button and the action button do while the picture of a camera is shown */
export interface CameraTarget {
    /** 0: the first camera of the settings, 1: the second one */
    slot: number;
    /** Number called by the call button */
    number: string;
    /** All numbers of the station, `number` first: a call of one of them starts with this picture */
    numbers: string[];
    /** Text of the call button, empty: "Call" */
    numberLabel: string;
    /** Text of the action button, empty: no action button */
    actionLabel: string;
}

/**
 * The station at a camera. The first camera belongs to the number and the action of the phone; the second one has
 * them, too, unless it has its own
 *
 * @param settings - of the phone
 * @param slot - 0: the first camera of the settings, 1: the second one
 */
export function cameraTarget(settings: CameraTargetSettings, slot: number): CameraTarget {
    const numbers = numbersOf(settings.number);
    const numberLabel = String(settings.numberLabel || '');
    const actionLabel = String(settings.actionLabel || '');
    if (slot !== 1) {
        return { slot, number: numbers[0] || '', numbers, numberLabel, actionLabel };
    }
    const own = numbersOf(settings.camera2Number);
    return {
        slot,
        number: (own.length ? own : numbers)[0] || '',
        numbers: own.length ? own : numbers,
        // the text of the other number would name the wrong station
        numberLabel: String(settings.camera2NumberLabel || '') || (own.length ? '' : numberLabel),
        actionLabel: String(settings.camera2ActionLabel || '') || actionLabel,
    };
}

/**
 * The numbers of a setting: several are separated by commas (or semicolons, spaces), e.g. `**6221, **6222`
 *
 * @param value - the setting
 */
export function numbersOf(value: unknown): string[] {
    // a text field; digits only may also arrive as a number
    const text = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    return text.split(/[\s,;]+/).filter(number => !!number);
}

/**
 * What the action button does while the picture of this camera is shown: the action of the second camera if it has
 * its own button, otherwise the one of the phone
 *
 * @param settings - of the phone
 * @param slot - 0: the first camera of the settings (or none), 1: the second one
 */
export function actionOf(settings: CameraTargetSettings, slot: number): { dtmf: string; oid: unknown; reset: unknown } {
    if (slot === 1 && settings.camera2ActionLabel) {
        return {
            dtmf: String(settings.camera2ActionDtmf || ''),
            oid: settings.camera2ActionOid,
            reset: settings.camera2ActionReset,
        };
    }
    return { dtmf: String(settings.actionDtmf || ''), oid: settings.actionOid, reset: settings.actionReset };
}

/**
 * The camera whose station has this number
 *
 * @param cameras - the configured cameras
 * @param number - e.g. of the other party
 * @returns its index, -1: none
 */
export function cameraOfNumber(cameras: { numbers: string[] }[], number: string): number {
    const wanted = String(number || '').trim();
    return wanted ? cameras.findIndex(camera => camera.numbers.includes(wanted)) : -1;
}

/** What the picture area shows: the video of the other party or one of the cameras (`camera0`, `camera1`) */
export type PictureSource = 'remote' | `camera${number}`;

export interface PictureInput {
    /** The configured cameras */
    cameras: { numbers: string[] }[];
    call: 'none' | 'incoming' | 'calling' | 'incall';
    /** The other party sends pictures */
    remoteVideo: boolean;
    /** Show the cameras also without a call */
    cameraAlways: boolean;
    /** Number of the other party, during a call */
    peerNumber: string;
    /** Chosen with the button in the picture; `null`: automatically */
    chosen: PictureSource | null;
}

export interface PictureState {
    /** What the button in the picture switches through */
    sources: PictureSource[];
    /** Shown now, `null`: no picture */
    source: PictureSource | null;
    /** The camera whose station the call and the action button address (index in `cameras`), -1: the phone's */
    camera: number;
}

/**
 * What the picture area shows and whose number and action the buttons have. Without a choice by hand the video of
 * the other party wins; otherwise a call of the number of a camera shows its picture, any other the first one. With
 * the video of the other party the buttons belong to the camera of the call.
 *
 * @param input - the phone and its settings
 */
export function pictureState(input: PictureInput): PictureState {
    const sources: PictureSource[] = [];
    if (input.remoteVideo && input.call !== 'none') {
        sources.push('remote');
    }
    if (input.call !== 'none' || input.cameraAlways) {
        input.cameras.forEach((_camera, i) => sources.push(`camera${i}`));
    }
    const callCamera = input.call !== 'none' ? cameraOfNumber(input.cameras, input.peerNumber) : -1;

    let source: PictureSource | null = sources[0] || null;
    if (input.chosen && sources.includes(input.chosen)) {
        source = input.chosen;
    } else if (source !== 'remote' && callCamera >= 0) {
        source = `camera${callCamera}`;
    }
    const shown = source && source !== 'remote' ? Number(source.substring('camera'.length)) : -1;
    return { sources, source, camera: shown >= 0 ? shown : callCamera };
}
