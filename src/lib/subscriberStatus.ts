import type { AmiMessage } from './ami';

export type SubscriberState = 'idle' | 'ringing' | 'inuse' | 'unavailable';

export interface SubscriberSummary {
    registered: boolean;
    contacts: number;
    userAgent: string;
}

interface ContactInfo {
    status: string;
    userAgent: string;
}

/**
 * Map an Asterisk device state - the constant of `DeviceStateChange` (`NOT_INUSE`) as well as the
 * text of `PJSIPShowEndpoints` (`Not in use`) - to the state of the subscriber.
 */
export function mapDeviceState(state: string): SubscriberState {
    const s = String(state || '')
        .toUpperCase()
        .replace(/\s+/g, '_');
    switch (s) {
        case 'NOT_INUSE':
        case 'NOT_IN_USE':
            return 'idle';
        case 'RINGING':
        case 'RINGINUSE':
        case 'RING_IN_USE':
            return 'ringing';
        case 'INUSE':
        case 'IN_USE':
        case 'BUSY':
        case 'ONHOLD':
        case 'ON_HOLD':
            return 'inuse';
        default:
            return 'unavailable';
    }
}

/** Extension of a device name like `PJSIP/101`, or null for other technologies */
export function extensionOfDevice(device: string): string | null {
    const m = /^PJSIP\/([0-9]{2,6})$/i.exec(String(device || ''));
    return m ? m[1] : null;
}

/**
 * The lines that still ring a subscriber, from the events of `CoreShowChannels`. `Dial` calls every registered
 * device of the subscriber on an outgoing line of its own (application `AppDial`); answered ones are `Up`.
 *
 * @param channels events `CoreShowChannel`
 * @param extension the subscriber
 */
export function ringingChannels(channels: AmiMessage[], extension: string): string[] {
    const prefix = `PJSIP/${extension}-`;
    return channels
        .filter(
            c =>
                String(c.Channel || '').startsWith(prefix) &&
                c.Application === 'AppDial' &&
                c.ChannelState !== '6' &&
                c.ChannelStateDesc !== 'Up',
        )
        .map(c => c.Channel);
}

/** Keeps the contacts of all AORs, fed by `PJSIPShowContacts` and the `ContactStatus` events */
export class ContactTracker {
    readonly #aors = new Map<string, Map<string, ContactInfo>>();

    clear(): void {
        this.#aors.clear();
    }

    /**
     * Replace everything by the events of `PJSIPShowContacts` (`ContactList`)
     *
     * @param events events of the list action
     */
    setFromList(events: AmiMessage[]): void {
        this.#aors.clear();
        for (const ev of events) {
            if (ev.Event !== 'ContactList') {
                continue;
            }
            const aor = ev.Aor || ev.AOR || (ev.ObjectName || '').split(';@')[0];
            const uri = ev.Uri || ev.URI || ev.ObjectName || '';
            if (!aor || !uri) {
                continue;
            }
            this.#set(aor, uri, { status: ev.Status || 'Unknown', userAgent: ev.UserAgent || '' });
        }
    }

    /**
     * Apply a `ContactStatus` event
     *
     * @param ev the event
     * @returns the affected AOR or null
     */
    applyContactStatus(ev: AmiMessage): string | null {
        const aor = ev.AOR || ev.Aor;
        const uri = ev.URI || ev.Uri;
        if (!aor || !uri) {
            return null;
        }
        const status = ev.ContactStatus || 'Unknown';
        if (status === 'Removed') {
            this.#aors.get(aor)?.delete(uri);
        } else {
            const old = this.#aors.get(aor)?.get(uri);
            this.#set(aor, uri, {
                // "Updated" and "Created" do not tell anything about the reachability
                status: status === 'Updated' && old ? old.status : status,
                userAgent: ev.UserAgent || old?.userAgent || '',
            });
        }
        return aor;
    }

    summary(aor: string): SubscriberSummary {
        const contacts = [...(this.#aors.get(aor)?.values() || [])];
        const reachable = contacts.filter(c => c.status !== 'Unreachable');
        return {
            registered: reachable.length > 0,
            contacts: contacts.length,
            userAgent: (reachable[0] || contacts[0])?.userAgent || '',
        };
    }

    #set(aor: string, uri: string, info: ContactInfo): void {
        let contacts = this.#aors.get(aor);
        if (!contacts) {
            contacts = new Map();
            this.#aors.set(aor, contacts);
        }
        contacts.set(uri, info);
    }
}

/** What the table of the subscribers in the admin shows (`textSendTo`) */
export interface StatusText {
    text: string;
    style: Record<string, string>;
    icon: string;
}

const STATUS_WORDS: Record<'en' | 'de', Record<'connected' | 'disconnected' | 'unknown' | SubscriberState, string>> = {
    en: {
        connected: 'connected',
        disconnected: 'not connected',
        unknown: 'not saved yet',
        idle: '',
        ringing: 'ringing',
        inuse: 'in a call',
        unavailable: '',
    },
    de: {
        connected: 'verbunden',
        disconnected: 'nicht verbunden',
        unknown: 'noch nicht gespeichert',
        idle: '',
        ringing: 'klingelt',
        inuse: 'im Gespräch',
        unavailable: '',
    },
};

const FRITZBOX_WORDS = {
    en: {
        inactive: 'not active (or not saved yet)',
        registered: 'registered',
        rejected: 'rejected: check the user name and the password of the IP phone',
        unregistered: 'not registered',
    },
    de: {
        inactive: 'nicht aktiv (oder noch nicht gespeichert)',
        registered: 'angemeldet',
        rejected: 'abgelehnt: Benutzername und Kennwort des IP-Telefons prüfen',
        unregistered: 'nicht angemeldet',
    },
};

/**
 * The registration at the FRITZ!Box as one line for the settings
 *
 * @param status `Status` of Asterisk (Registered, Unregistered, Rejected), null if the registration is not active
 * @param language of the system
 */
export function describeFritzbox(status: string | null, language: string): StatusText {
    const words = FRITZBOX_WORDS[language === 'de' ? 'de' : 'en'];
    if (status === null) {
        return { text: words.inactive, style: { color: 'grey' }, icon: 'no-connection' };
    }
    if (status === 'Registered') {
        return { text: words.registered, style: { color: '#2e7d32' }, icon: 'connection' };
    }
    return {
        text: status === 'Rejected' ? words.rejected : words.unregistered,
        style: { color: '#d32f2f' },
        icon: 'no-connection',
    };
}

/**
 * The status of a subscriber as one line: "connected (2) · ringing · DoorBird D2101V"
 *
 * @param summary contacts of the subscriber, null if the adapter does not know it (new row, disabled)
 * @param state device state from Asterisk
 * @param language of the system
 */
export function describeSubscriber(
    summary: SubscriberSummary | null,
    state: SubscriberState | undefined,
    language: string,
): StatusText {
    const words = STATUS_WORDS[language === 'de' ? 'de' : 'en'];
    if (!summary) {
        return { text: words.unknown, style: { color: 'grey' }, icon: 'no-connection' };
    }
    if (!summary.registered) {
        return { text: words.disconnected, style: { color: '#d32f2f' }, icon: 'no-connection' };
    }
    const parts = [summary.contacts > 1 ? `${words.connected} (${summary.contacts})` : words.connected];
    if (state && words[state]) {
        parts.push(words[state]);
    }
    if (summary.userAgent) {
        parts.push(summary.userAgent.length > 40 ? `${summary.userAgent.substring(0, 39)}…` : summary.userAgent);
    }
    return { text: parts.join(' · '), style: { color: '#2e7d32' }, icon: 'connection' };
}
