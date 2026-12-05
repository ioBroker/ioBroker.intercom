"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.IntercomAdapter = void 0;
const node_crypto_1 = require("node:crypto");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const utils = __importStar(require("@iobroker/adapter-core"));
const ami_1 = require("./lib/ami");
const calls_1 = require("./lib/calls");
const cameras_1 = require("./lib/cameras");
const certificate_1 = require("./lib/certificate");
const configGenerator_1 = require("./lib/configGenerator");
const configWriter_1 = require("./lib/configWriter");
const help_1 = require("./lib/help");
const logTail_1 = require("./lib/logTail");
const subscriberStatus_1 = require("./lib/subscriberStatus");
const snapshot_1 = require("./lib/snapshot");
const testPage_1 = require("./lib/testPage");
/** Commands that make Asterisk read all generated files again */
const RELOAD_ALL = (0, configGenerator_1.getReloadCommands)(['pjsip.conf', 'extensions.conf', 'http.conf', 'rtp.conf', 'logger.conf']);
const STATUS_REFRESH_INTERVAL = 5 * 60_000;
/** Passwords of the subscribers that io-package.json creates on installation */
const DEFAULT_PASSWORDS = { 100: '0100', 101: '0101' };
function randomSecret(length) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = (0, node_crypto_1.randomBytes)(length);
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars[bytes[i] % chars.length];
    }
    return result;
}
/** Encryption used by the jsonConfig table for `encryptedAttributes` */
function legacyEncrypt(secret, value) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
        result += String.fromCharCode(secret[i % secret.length].charCodeAt(0) ^ value.charCodeAt(i));
    }
    return result;
}
function toNumber(value, def) {
    const n = parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : def;
}
/**
 * Options of a select in the admin from rows `[extension, name]` of the form: valid numbers only, each once
 *
 * @param rows `[extension, name]` of subscribers and groups
 */
function numberOptions(rows) {
    const options = [];
    for (const row of rows) {
        const [extension, name] = Array.isArray(row) ? row.map(v => (typeof v === 'string' ? v.trim() : '')) : [];
        if (extension && (0, configGenerator_1.isValidExtension)(extension) && !options.some(o => o.value === extension)) {
            options.push({ value: extension, label: name ? `${extension} – ${name}` : extension });
        }
    }
    return options;
}
/** A text field of a message; an extension may come as a number, too */
function textOf(value) {
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}
class IntercomAdapter extends utils.Adapter {
    ami = null;
    contacts = new subscriberStatus_1.ContactTracker();
    subscribers = [];
    ringGroups = [];
    configHash = '';
    configDir = '';
    statusTimer;
    logTail = null;
    /** Counts the aborted TLS handshakes per client */
    tlsFailures = new logTail_1.TlsFailureMonitor();
    reloading = null;
    cameraPoller = null;
    /** Device state of every subscriber, to know whether a call is going on */
    deviceStates = new Map();
    /** The registration at the FRITZ!Box, if active */
    fritzbox = null;
    /** `Status` of the registration at the FRITZ!Box: Registered, Unregistered, Rejected; '' if unknown */
    fritzboxStatus = '';
    constructor(options = {}) {
        super({
            ...options,
            name: 'intercom',
            ready: () => this.main(),
            unload: callback => this.onUnload(callback),
            message: obj => this.onMessage(obj),
            stateChange: (id, state) => this.onStateChange(id, state),
        });
    }
    async main() {
        await this.setStateAsync('info.connection', false, true);
        // Fill everything that has to be generated once. Writing the instance object restarts the adapter.
        if (await this.initNativeOnce()) {
            return;
        }
        this.configDir = this.config.configDir;
        const certificate = await this.getActiveCertificate();
        const fingerprint = certificate ? this.safeFingerprint(certificate.cert) : '';
        await this.setStateAsync('info.certFingerprint', fingerprint, true);
        const wssHost = (certificate && this.safeSan(certificate.cert)[0]) || (this.config.certHosts || [])[0] || 'localhost';
        await this.setStateAsync('info.wssUrl', `wss://${wssHost}:${toNumber(this.config.wssPort, 8089)}/ws`, true);
        if (certificate && this.config.certSource !== 'iobroker') {
            const uncovered = (0, certificate_1.getUncoveredHosts)(certificate.cert, (0, certificate_1.getHostAddresses)().filter(h => /^\d+\.\d+\.\d+\.\d+$/.test(h)));
            if (uncovered.length) {
                this.log.warn(`The certificate does not contain the address(es) ${uncovered.join(', ')} of this host. ` +
                    'Clients using these addresses will fail. Regenerate the certificate in the settings if required ' +
                    '(all apps have to accept the new fingerprint afterwards).');
            }
        }
        const result = await this.writeConfiguration(certificate);
        await this.syncObjects(result?.subscribers || []);
        await this.syncFritzboxObjects();
        this.warnDefaultPasswords();
        this.startLogTail();
        await this.startCameras();
        this.startAmi();
    }
    /**
     * Generate secrets, the configuration directory and the certificate if they do not exist yet.
     *
     * @returns true if the instance object was changed and the adapter will restart
     */
    async initNativeOnce() {
        const native = {};
        if (!this.config.configDir) {
            native.configDir = (0, node_path_1.join)(utils.getAbsoluteInstanceDataDir(this), 'asterisk');
        }
        if (!this.config.amiSecret) {
            native.amiSecret = this.encrypt(randomSecret(32));
        }
        if (this.config.certSource !== 'iobroker' && !this.config.certPublic) {
            const hosts = this.config.certHosts?.length ? this.config.certHosts : (0, certificate_1.getHostAddresses)();
            this.log.info(`Generating a self-signed certificate for ${hosts.join(', ')}`);
            try {
                const cert = (0, certificate_1.generateCertificate)(hosts);
                native.certHosts = hosts;
                native.certPublic = cert.certPublic;
                native.certPrivate = this.encrypt(cert.certPrivate);
                native.certFingerprint = cert.certFingerprint;
            }
            catch (e) {
                this.log.error(`Cannot generate certificate: ${e.message}`);
            }
        }
        // The subscribers of io-package.json come with clear text passwords (the secret of the system is
        // unknown there). They and the passwords left empty in the table are stored the way the table
        // encrypts them.
        const subscribers = this.config.subscribers || [];
        const plain = !!this.config.subscribersPlain;
        if (plain || subscribers.some(s => s && !s.password)) {
            const systemConfig = await this.getForeignObjectAsync('system.config');
            const secret = systemConfig?.native?.secret || 'Zgfr56gFe87jJOM';
            native.subscribers = subscribers.map(s => {
                if (!s) {
                    return s;
                }
                if (!s.password) {
                    this.log.info(`Generated a password for subscriber ${s.extension}`);
                    return { ...s, password: legacyEncrypt(secret, randomSecret(12)) };
                }
                return plain ? { ...s, password: legacyEncrypt(secret, s.password) } : s;
            });
            if (plain) {
                native.subscribersPlain = false;
            }
        }
        if (!Object.keys(native).length) {
            return false;
        }
        this.log.info('Storing generated settings. The instance will restart.');
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native });
        return true;
    }
    /** The certificate that Asterisk uses: the own one or one of `system.certificates` */
    async getActiveCertificate() {
        if (this.config.certSource === 'iobroker') {
            if (!this.config.certIobPublic || !this.config.certIobPrivate) {
                this.log.error('No certificate of ioBroker selected');
                return null;
            }
            try {
                const [certs] = await this.getCertificatesAsync(this.config.certIobPublic, this.config.certIobPrivate, this.config.certIobChained || undefined);
                if (!certs?.cert || !certs?.key) {
                    this.log.error('Selected ioBroker certificate not found');
                    return null;
                }
                const ca = certs.ca ? (Array.isArray(certs.ca) ? certs.ca.join('\n') : String(certs.ca)) : '';
                return {
                    cert: ca ? `${String(certs.cert).trim()}\n${ca.trim()}\n` : String(certs.cert),
                    key: String(certs.key),
                };
            }
            catch (e) {
                this.log.error(`Cannot read ioBroker certificates: ${e.message}`);
                return null;
            }
        }
        if (!this.config.certPublic || !this.config.certPrivate) {
            return null;
        }
        return { cert: this.config.certPublic, key: this.config.certPrivate };
    }
    safeFingerprint(pem) {
        try {
            return (0, certificate_1.getFingerprint)(pem);
        }
        catch (e) {
            this.log.error(`Invalid certificate: ${e.message}`);
            return '';
        }
    }
    safeSan(pem) {
        try {
            return (0, certificate_1.getSubjectAltNames)(pem);
        }
        catch {
            return [];
        }
    }
    getGeneratorConfig() {
        const codecs = (Array.isArray(this.config.codecs) ? this.config.codecs : []).filter((c) => configGenerator_1.ALL_CODECS.includes(c));
        return {
            amiPort: toNumber(this.config.amiPort, 5038),
            wssPort: toNumber(this.config.wssPort, 8089),
            rtpStart: toNumber(this.config.rtpStart, 10000),
            rtpEnd: toNumber(this.config.rtpEnd, 20000),
            stunServer: this.config.stunServer || '',
            externalAddress: this.config.externalAddress || '',
            iceDenylist: this.config.iceDenylist || '',
            logLevel: this.getLogLevel(),
            codecs: codecs.length ? codecs : ['ulaw', 'alaw'],
            // missing in instances created before video support: enable it like a new installation
            videoCodecs: Array.isArray(this.config.videoCodecs) ? this.config.videoCodecs : ['vp8', 'h264'],
            echoTest: this.config.echoTest !== false,
            testPage: this.config.testPage !== false,
            subscribers: (this.config.subscribers || []).map(s => ({
                extension: String(s?.extension ?? '').trim(),
                name: s?.name || '',
                kind: s?.kind === 'sip' ? 'sip' : 'webrtc',
                enabled: !!s?.enabled,
                maxContacts: s?.maxContacts,
            })),
            groups: (Array.isArray(this.config.groups) ? this.config.groups : []).map(g => ({
                extension: String(g?.extension ?? '').trim(),
                name: g?.name || '',
                members: (Array.isArray(g?.members) ? g.members : String(g?.members ?? '').split(/[\s,;]+/))
                    .map(m => String(m).trim())
                    .filter(Boolean),
                ringTime: toNumber(g?.ringTime, 30),
                enabled: !!g?.enabled,
            })),
            fritzbox: {
                enabled: !!this.config.fritzboxEnabled,
                host: this.config.fritzboxHost || '',
                user: this.config.fritzboxUser || '',
                target: String(this.config.fritzboxTarget ?? '').trim(),
                dial: this.config.fritzboxDial !== false,
            },
        };
    }
    /** The subscribers of a new installation have well-known passwords */
    warnDefaultPasswords() {
        const passwords = this.getPasswords();
        const defaults = Object.entries(DEFAULT_PASSWORDS).filter(([ext, pw]) => passwords[ext] === pw);
        if (defaults.length) {
            this.log.warn(`Subscriber(s) ${defaults.map(([ext]) => ext).join(', ')} still use the default password of the installation. ` +
                'Change it in the settings, at the latest before Asterisk is reachable from outside the LAN.');
        }
    }
    getPasswords() {
        const passwords = {};
        for (const s of this.config.subscribers || []) {
            const ext = String(s?.extension ?? '').trim();
            if (ext && s.password && passwords[ext] === undefined) {
                passwords[ext] = this.decrypt(s.password);
            }
        }
        return passwords;
    }
    /** Phone bundle (React + MUI + JsSIP) for the test page, built into `build/static` by `npm run build:www` */
    async readPhoneBundle() {
        if (this.config.testPage === false) {
            return undefined;
        }
        const file = (0, node_path_1.join)(__dirname, 'static', testPage_1.PHONE_FILE);
        try {
            return await (0, promises_1.readFile)(file, 'utf8');
        }
        catch (e) {
            this.log.warn(`Cannot read ${file}: ${e.message}. The test page will not work`);
            return undefined;
        }
    }
    /**
     * Generate and write all files, then hand the container over to the docker plugin.
     *
     * @param certificate the certificate for the WSS listener
     */
    async writeConfiguration(certificate) {
        let result;
        try {
            result = (0, configGenerator_1.generateConfig)(this.getGeneratorConfig(), {
                amiSecret: this.config.amiSecret,
                passwords: this.getPasswords(),
                // encryptedNative: decrypted by js-controller
                fritzboxPassword: this.config.fritzboxPassword || '',
                certPublic: certificate?.cert || '',
                certPrivate: certificate?.key || '',
            }, { phone: await this.readPhoneBundle() });
        }
        catch (e) {
            this.log.error(`Cannot generate the Asterisk configuration: ${e.message}`);
            return null;
        }
        result.warnings.forEach(w => this.log.warn(w));
        this.ringGroups = result.groups;
        this.fritzbox = result.fritzbox;
        if (!certificate) {
            this.log.warn('No certificate available: WSS (WebRTC) will not work');
        }
        let restartRequired = false;
        try {
            const written = await (0, configWriter_1.writeConfigFiles)(this.configDir, result.files);
            this.configHash = written.hash;
            if (written.changed.length) {
                this.log.info(`Asterisk configuration written to ${this.configDir}: ${written.changed.join(', ')}`);
            }
            restartRequired = written.changed.some(f => configGenerator_1.RESTART_FILES.includes(f));
        }
        catch (e) {
            this.log.error(`Cannot write the Asterisk configuration to ${this.configDir}: ${e.message}`);
            return result;
        }
        if (this.config.dockerEnabled) {
            const plugin = this.getPluginInstance('docker');
            if (plugin) {
                // the files exist now: the container may be created or (if required) restarted
                plugin
                    .instanceIsReady(restartRequired)
                    .catch(e => this.log.error(`Cannot start the Asterisk container: ${e.message}`));
            }
            else {
                this.log.error('Docker plugin is not available. Is js-controller 7 or newer installed?');
            }
        }
        else if (restartRequired) {
            this.log.warn('start.sh, modules.conf or manager.conf changed: please restart Asterisk');
        }
        return result;
    }
    async syncObjects(subscribers) {
        this.subscribers = subscribers;
        const wanted = new Set(subscribers.map(s => s.extension));
        for (const sub of subscribers) {
            const id = `subscribers.${sub.extension}`;
            await this.extendObjectAsync(id, {
                type: 'channel',
                common: { name: sub.name },
                native: { kind: sub.kind },
            });
            await this.setObjectNotExistsAsync(`${id}.registered`, {
                type: 'state',
                common: {
                    name: 'Registered',
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false,
                    def: false,
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${id}.contacts`, {
                type: 'state',
                common: { name: 'Contacts', type: 'number', role: 'value', read: true, write: false, def: 0 },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${id}.userAgent`, {
                type: 'state',
                common: { name: 'User agent', type: 'string', role: 'text', read: true, write: false, def: '' },
                native: {},
            });
            await this.setObjectNotExistsAsync(`${id}.state`, {
                type: 'state',
                common: {
                    name: 'State',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                    def: 'unavailable',
                    states: {
                        idle: 'idle',
                        ringing: 'ringing',
                        inuse: 'in use',
                        unavailable: 'unavailable',
                    },
                },
                native: {},
            });
        }
        const channels = await this.getChannelsOfAsync('subscribers').catch(() => []);
        for (const channel of channels || []) {
            const ext = channel._id.split('.').pop() || '';
            if (!wanted.has(ext)) {
                this.log.info(`Deleting objects of removed subscriber ${ext}`);
                await this.delObjectAsync(`subscribers.${ext}`, { recursive: true });
            }
        }
        await this.setSubscribersOffline();
    }
    async setSubscribersOffline() {
        this.deviceStates.clear();
        this.cameraPoller?.setActive(false);
        for (const sub of this.subscribers) {
            await this.setStateChangedAsync(`subscribers.${sub.extension}.registered`, false, true);
            await this.setStateChangedAsync(`subscribers.${sub.extension}.contacts`, 0, true);
            await this.setStateChangedAsync(`subscribers.${sub.extension}.state`, 'unavailable', true);
        }
    }
    /** The states of the registration at the FRITZ!Box: only while it is active */
    async syncFritzboxObjects() {
        if (!this.fritzbox) {
            this.fritzboxStatus = '';
            if (await this.getObjectAsync(configGenerator_1.FRITZBOX)) {
                this.log.info('Deleting the objects of the registration at the FRITZ!Box');
                await this.delObjectAsync(configGenerator_1.FRITZBOX, { recursive: true });
            }
            return;
        }
        await this.extendObjectAsync(configGenerator_1.FRITZBOX, {
            type: 'channel',
            common: { name: 'FRITZ!Box' },
            native: {},
        });
        await this.setObjectNotExistsAsync(`${configGenerator_1.FRITZBOX}.registered`, {
            type: 'state',
            common: {
                name: 'Registered at the FRITZ!Box',
                type: 'boolean',
                role: 'indicator.reachable',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`${configGenerator_1.FRITZBOX}.status`, {
            type: 'state',
            common: {
                name: 'Registration status',
                desc: 'Registered, Unregistered or Rejected (wrong user name or password)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        if (!this.ami?.connected) {
            // not known yet: refreshStatus fills it after the connection to Asterisk
            this.fritzboxStatus = '';
            await this.setStateChangedAsync(`${configGenerator_1.FRITZBOX}.registered`, false, true);
            await this.setStateChangedAsync(`${configGenerator_1.FRITZBOX}.status`, '', true);
        }
    }
    /**
     * Status of the registration at the FRITZ!Box: into the states, and into the log when it changes
     *
     * @param status `Status` of Asterisk, '' if unknown (no connection to Asterisk)
     */
    async setFritzboxStatus(status) {
        if (!this.fritzbox) {
            return;
        }
        const previous = this.fritzboxStatus;
        this.fritzboxStatus = status;
        if (status !== previous) {
            const who = `${this.fritzbox.user}@${this.fritzbox.host}`;
            if (status === 'Registered') {
                this.log.info(`Registered at the FRITZ!Box as IP phone ${who}`);
            }
            else if (status === 'Rejected') {
                this.log.warn(`The FRITZ!Box rejected the registration of ${who}: check the user name and the password of the IP ` +
                    'phone in the FRITZ!Box (Telephony > Telephony Devices) and in the settings of the adapter');
            }
            else if (previous === 'Registered' && status) {
                // '' = no connection to Asterisk, which is logged by itself
                this.log.warn(`Registration at the FRITZ!Box lost (${status})`);
            }
        }
        await this.setStateChangedAsync(`${configGenerator_1.FRITZBOX}.registered`, status === 'Registered', true);
        await this.setStateChangedAsync(`${configGenerator_1.FRITZBOX}.status`, status, true);
    }
    /** Ask Asterisk for the registration at the FRITZ!Box */
    async refreshFritzboxStatus() {
        if (!this.fritzbox || !this.ami?.connected) {
            return;
        }
        const { events } = await this.ami.action({ Action: 'PJSIPShowRegistrationsOutbound' });
        const detail = events.find(e => e.Event === 'OutboundRegistrationDetail' && e.ObjectName === configGenerator_1.FRITZBOX);
        await this.setFritzboxStatus(detail?.Status || 'Unregistered');
    }
    startAmi() {
        this.ami = new ami_1.AmiClient({
            host: this.config.amiHost || '127.0.0.1',
            port: toNumber(this.config.amiPort, 5038),
            username: configGenerator_1.AMI_USER,
            secret: this.config.amiSecret,
            log: this.log,
        });
        this.ami.on('connected', () => void this.onAmiConnected());
        this.ami.on('disconnected', () => void this.onAmiDisconnected());
        this.ami.on('event', (ev) => void this.onAmiEvent(ev));
        this.log.info(`Waiting for Asterisk AMI on ${this.config.amiHost || '127.0.0.1'}:${toNumber(this.config.amiPort, 5038)}`);
        this.ami.start();
    }
    async onAmiConnected() {
        this.log.info('Connected to Asterisk AMI');
        await this.setStateAsync('info.connection', true, true);
        try {
            const { response } = await this.ami.action({ Action: 'CoreSettings' });
            if (response.AsteriskVersion) {
                await this.setStateAsync('info.asteriskVersion', response.AsteriskVersion, true);
            }
        }
        catch (e) {
            this.log.debug(`Cannot read Asterisk version: ${e.message}`);
        }
        const applied = await this.getStateAsync('info.configHash');
        if (applied?.val !== this.configHash) {
            await this.reloadAsterisk(RELOAD_ALL);
        }
        await this.applyLogSettings();
        await this.refreshStatus();
        if (this.statusTimer) {
            this.clearInterval(this.statusTimer);
        }
        this.statusTimer = this.setInterval(() => void this.refreshStatus(), STATUS_REFRESH_INTERVAL);
    }
    async onAmiDisconnected() {
        if (this.statusTimer) {
            this.clearInterval(this.statusTimer);
            this.statusTimer = undefined;
        }
        this.contacts.clear();
        await this.setStateAsync('info.connection', false, true);
        await this.setSubscribersOffline();
        await this.setFritzboxStatus('');
    }
    /**
     * Execute the reload commands. Concurrent calls are serialized.
     *
     * @param commands CLI commands
     */
    reloadAsterisk(commands) {
        const run = async () => {
            if (!this.ami?.connected) {
                throw new Error('Asterisk is not connected');
            }
            for (const command of commands) {
                this.log.debug(`Asterisk: ${command}`);
                try {
                    await this.ami.command(command);
                }
                catch (e) {
                    this.log.warn(`Asterisk command "${command}" failed: ${e.message}`);
                }
            }
            await this.setStateAsync('info.configHash', this.configHash, true);
            this.log.info('Asterisk configuration reloaded');
        };
        const previous = this.reloading || Promise.resolve();
        const current = previous.catch(() => { }).then(run);
        this.reloading = current;
        return current;
    }
    async refreshStatus() {
        if (!this.ami?.connected) {
            return;
        }
        try {
            const contacts = await this.ami.action({ Action: 'PJSIPShowContacts' });
            this.contacts.setFromList(contacts.events);
            for (const sub of this.subscribers) {
                await this.updateRegistration(sub.extension);
            }
            const devices = await this.ami.action({ Action: 'DeviceStateList' });
            for (const ev of devices.events) {
                await this.updateDeviceState(ev);
            }
        }
        catch (e) {
            this.log.debug(`Cannot read the status of the subscribers: ${e.message}`);
        }
        try {
            await this.refreshFritzboxStatus();
        }
        catch (e) {
            this.log.debug(`Cannot read the registration at the FRITZ!Box: ${e.message}`);
        }
    }
    async updateRegistration(extension) {
        if (!this.subscribers.some(s => s.extension === extension)) {
            return;
        }
        const summary = this.contacts.summary(extension);
        await this.setStateChangedAsync(`subscribers.${extension}.registered`, summary.registered, true);
        await this.setStateChangedAsync(`subscribers.${extension}.contacts`, summary.contacts, true);
        await this.setStateChangedAsync(`subscribers.${extension}.userAgent`, summary.userAgent, true);
    }
    async updateDeviceState(ev) {
        const extension = (0, subscriberStatus_1.extensionOfDevice)(ev.Device);
        if (extension && this.subscribers.some(s => s.extension === extension)) {
            const state = (0, subscriberStatus_1.mapDeviceState)(ev.State);
            this.deviceStates.set(extension, state);
            this.cameraPoller?.setActive([...this.deviceStates.values()].some(s => s === 'ringing' || s === 'inuse'));
            await this.setStateChangedAsync(`subscribers.${extension}.state`, state, true);
        }
    }
    async onAmiEvent(ev) {
        try {
            switch (ev.Event) {
                case 'ContactStatus': {
                    const aor = this.contacts.applyContactStatus(ev);
                    if (aor) {
                        await this.updateRegistration(aor);
                    }
                    break;
                }
                case 'DeviceStateChange':
                    await this.updateDeviceState(ev);
                    break;
                case 'Registry':
                    // a registration of Asterisk somewhere else changed: Username is its client URI
                    if (this.fritzbox &&
                        ev.ChannelType === 'PJSIP' &&
                        (ev.Username === `sip:${this.fritzbox.user}@${this.fritzbox.host}` ||
                            ev.Domain === `sip:${this.fritzbox.host}`)) {
                        await this.setFritzboxStatus(ev.Status || 'Unregistered');
                    }
                    break;
                case 'FullyBooted':
                    this.log.debug('Asterisk is fully booted');
                    break;
                default:
                    break;
            }
        }
        catch (e) {
            this.log.debug(`Cannot process AMI event ${ev.Event}: ${e.message}`);
        }
    }
    async onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.command) {
            return;
        }
        const reply = (result) => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
        };
        const message = (obj.message || {});
        switch (obj.command) {
            case 'help':
                // what the instance answers, for an AI agent
                reply({ help: (0, help_1.getHelp)(this.namespace), commands: help_1.COMMANDS });
                break;
            case 'getSubscribers':
                reply(this.getSubscriberList());
                break;
            case 'getCalls':
            case 'call':
            case 'answer':
            case 'transfer':
            case 'hangup':
                try {
                    reply(await this.handleCallCommand(obj.command, message, obj.from));
                }
                catch (e) {
                    reply((0, calls_1.callErrorAnswer)(e));
                }
                break;
            case 'generateCert': {
                let hosts = [];
                if (Array.isArray(message.certHosts)) {
                    hosts = message.certHosts.map(String);
                }
                else if (typeof message.certHosts === 'string') {
                    hosts = message.certHosts.split(/[,;\s]+/);
                }
                hosts = hosts.map(h => h.trim()).filter(Boolean);
                if (!hosts.length) {
                    hosts = (0, certificate_1.getHostAddresses)();
                }
                try {
                    const cert = (0, certificate_1.generateCertificate)(hosts);
                    this.log.info(`New certificate generated, fingerprint ${cert.certFingerprint}`);
                    reply({ native: { ...cert, certHosts: hosts } });
                }
                catch (e) {
                    reply({ error: e.message });
                }
                break;
            }
            case 'getHostAddresses':
                reply({ native: { certHosts: (0, certificate_1.getHostAddresses)() } });
                break;
            case 'getIobFingerprint': {
                // Fingerprint of a certificate from system.certificates for the settings dialog
                const name = typeof message.certIobPublic === 'string' ? message.certIobPublic : '';
                if (!name) {
                    reply({ text: '' });
                    break;
                }
                try {
                    const [certs] = await this.getCertificatesAsync(name, name);
                    reply({ text: certs?.cert ? (0, certificate_1.getFingerprint)(String(certs.cert)) : '' });
                }
                catch (e) {
                    reply({ text: e.message, style: { color: 'red' } });
                }
                break;
            }
            case 'getSubscriberStatus': {
                // a cell of the subscribers table in the admin
                const extension = typeof message.extension === 'string' ? message.extension.trim() : '';
                const known = this.subscribers.some(s => s.extension === extension);
                const config = await this.getForeignObjectAsync('system.config');
                reply((0, subscriberStatus_1.describeSubscriber)(known ? this.contacts.summary(extension) : null, this.deviceStates.get(extension), config?.common?.language || 'en'));
                break;
            }
            case 'getFritzboxStatus': {
                // a line in the tab FRITZ!Box of the admin
                const config = await this.getForeignObjectAsync('system.config');
                reply((0, subscriberStatus_1.describeFritzbox)(this.fritzbox ? this.fritzboxStatus : null, config?.common?.language || 'en'));
                break;
            }
            case 'getTargetOptions':
                // what the calls of the FRITZ!Box may ring at: the subscribers and groups of the form, also not saved
                reply(numberOptions([
                    ...(Array.isArray(message.subscribers) ? message.subscribers : []),
                    ...(Array.isArray(message.groups) ? message.groups : []),
                ]));
                break;
            case 'getSubscriberOptions':
                // the members of a group in the admin: the subscribers of the form, also the ones not saved yet
                reply(numberOptions(Array.isArray(message.subscribers)
                    ? message.subscribers
                    : (this.config.subscribers || []).filter(s => s?.enabled).map(s => [s.extension, s.name])));
                break;
            case 'decline': {
                // "Decline" in one browser: the other devices of the subscriber stop ringing, too
                const extension = textOf(message.extension);
                if (!this.subscribers.some(s => s.extension === extension)) {
                    reply({ error: `Unknown subscriber "${extension}"` });
                    break;
                }
                try {
                    reply({ result: 'ok', channels: await this.declineCall(extension) });
                }
                catch (e) {
                    reply({ error: e.message });
                }
                break;
            }
            case 'reload':
                try {
                    const result = await this.writeConfiguration(await this.getActiveCertificate());
                    await this.syncObjects(result?.subscribers || this.subscribers);
                    await this.syncFritzboxObjects();
                    await this.reloadAsterisk(RELOAD_ALL);
                    await this.refreshStatus();
                    reply({ result: 'ok' });
                }
                catch (e) {
                    reply({ error: e.message });
                }
                break;
            default:
                this.log.warn(`Unknown command: ${obj.command}`);
                reply({ error: `Unknown command: ${obj.command}`, commands: help_1.COMMANDS.map(c => c.command) });
        }
    }
    /** Names of everything that can be called: subscribers, groups, the echo test */
    numberNames() {
        const names = {};
        if (this.config.echoTest !== false) {
            names[configGenerator_1.ECHO_EXTENSION] = 'Echo test';
        }
        for (const group of this.ringGroups) {
            names[group.extension] = group.name;
        }
        for (const sub of this.subscribers) {
            names[sub.extension] = sub.name;
        }
        return names;
    }
    /** Message `getSubscribers`: who can be called, and who is reachable */
    getSubscriberList() {
        return {
            subscribers: this.subscribers.map(sub => {
                const summary = this.contacts.summary(sub.extension);
                return {
                    extension: sub.extension,
                    name: sub.name,
                    kind: sub.kind,
                    registered: summary.registered,
                    devices: summary.contacts,
                    state: this.deviceStates.get(sub.extension) || 'unavailable',
                };
            }),
            groups: this.ringGroups.map(group => ({
                extension: group.extension,
                name: group.name,
                members: group.members,
            })),
            echoTest: this.config.echoTest !== false ? configGenerator_1.ECHO_EXTENSION : '',
        };
    }
    /**
     * The extension `resolveNumber` or `defaultCaller` found, or their error with the code of the shared catalog
     *
     * @param resolved what they found
     * @param unknown the text for an unknown number: the one the message `call` had before names were accepted
     */
    numberOf(resolved, unknown) {
        if ('extension' in resolved) {
            return resolved.extension;
        }
        const text = unknown && (resolved.reason === 'NOT_FOUND' || resolved.reason === 'BAD_REQUEST');
        throw new calls_1.CallError(text ? unknown : resolved.error, resolved.reason, resolved.candidates);
    }
    /**
     * The room of a request, for the phone that rings first with `call` without "from": the subscribers in its enum
     * and its names
     *
     * @param room an enum ID (enum.rooms.kitchen) or the name of a room
     */
    async roomOf(room) {
        if (!room) {
            return undefined;
        }
        const texts = (name) => typeof name === 'string' ? [name] : Object.values(name || {}).filter(n => typeof n === 'string');
        const names = [room];
        let members = [];
        try {
            const rooms = await this.getForeignObjectsAsync('enum.rooms.*', 'enum');
            const wanted = room.toLocaleLowerCase();
            const found = rooms[room] ||
                Object.values(rooms).find(r => texts(r?.common?.name).some(n => n.toLocaleLowerCase() === wanted));
            if (found) {
                names.push(...texts(found.common?.name));
                members = found.common?.members || [];
            }
        }
        catch {
            // without the enums: by the name only
        }
        const prefix = `${this.namespace}.subscribers.`;
        const extensions = members.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length).split('.')[0]);
        return { extensions, names };
    }
    /**
     * A number with a device that can ring: a registered subscriber, a group with one, the echo test. Throws if not.
     *
     * @param number subscriber, group or echo test
     * @param role name of the field, for the error
     */
    checkReachable(number, role) {
        const names = this.numberNames();
        if (!names[number]) {
            throw new calls_1.CallError(`"${role}" must be a subscriber, a group or the echo test (getSubscribers), not "${number}"`, 'NOT_FOUND', Object.values(names));
        }
        const group = this.ringGroups.find(g => g.extension === number);
        const members = group ? group.members : this.subscribers.some(s => s.extension === number) ? [number] : [];
        if (members.length && !members.some(ext => this.contacts.summary(ext).registered)) {
            throw new calls_1.CallError(`No device of ${names[number]} (${number}) is connected`, 'NOT_CONNECTED');
        }
    }
    /** An AMI action that must succeed */
    async amiAction(fields) {
        if (!this.ami?.connected) {
            throw new Error('Not connected to Asterisk');
        }
        const result = await this.ami.action(fields);
        if (result.response.Response === 'Error') {
            throw new Error(result.response.Message || `${fields.Action} failed`);
        }
        return result;
    }
    async getCalls() {
        const { events } = await this.amiAction({ Action: 'CoreShowChannels' });
        return (0, calls_1.listCalls)(events.filter(e => e.Event === 'CoreShowChannel'), this.numberNames());
    }
    /**
     * The messages about calls, for scripts and AI agents: `getCalls`, `call`, `answer`, `transfer`, `hangup`
     *
     * @param command the message
     * @param message its data
     * @param sender who sent it, for the log
     */
    async handleCallCommand(command, message, sender) {
        if (command === 'getCalls') {
            return { calls: (await this.getCalls()).map(calls_1.callInfo) };
        }
        if (command === 'call') {
            // the phone "from" rings; when somebody answers there, Asterisk calls "to".
            // phone.call of the shared catalog: both also as names, "from" may be left out
            if (textOf(message.text)) {
                // a call that should say something must not ring silently
                throw new calls_1.CallError('"text" cannot be spoken: nobody talks in a call made by "call"', 'NOT_SUPPORTED');
            }
            const names = this.numberNames();
            const to = this.numberOf((0, calls_1.resolveNumber)(textOf(message.to), Object.entries(names).map(([extension, name]) => ({ extension, name }))), `"to" must be a subscriber, a group or the echo test (getSubscribers), not "${textOf(message.to)}"`);
            const fromText = textOf(message.from);
            const from = fromText
                ? this.numberOf((0, calls_1.resolveNumber)(fromText, this.subscribers), `"from" must be a subscriber (getSubscribers), not "${fromText}"`)
                : this.numberOf((0, calls_1.defaultCaller)(this.subscribers.map(s => ({
                    extension: s.extension,
                    name: s.name,
                    registered: this.contacts.summary(s.extension).registered,
                })), to, await this.roomOf(textOf(message.room))));
            if (from === to) {
                throw new calls_1.CallError('"from" and "to" are the same', 'BAD_REQUEST');
            }
            this.checkReachable(from, 'from');
            this.checkReachable(to, 'to');
            await this.amiAction({
                Action: 'Originate',
                // the dialplan of the subscriber: all its devices ring
                Channel: `Local/${from}@${configGenerator_1.CONTEXT}`,
                Context: configGenerator_1.CONTEXT,
                Exten: to,
                Priority: 1,
                // shown on the phone that rings: whom it is going to be connected with
                CallerID: `"${names[to]}" <${to}>`,
                Timeout: 30000,
                Async: 'true',
            });
            this.log.info(`${sender}: call from ${from} to ${to}`);
            return {
                ok: true,
                result: 'ok',
                from,
                to,
                text: `${names[from]} (${from}) rings; when somebody answers there, ${names[to]} (${to}) is called`,
            };
        }
        if (command === 'answer') {
            const dtmf = textOf(message.dtmf);
            if (!(0, calls_1.isValidDtmf)(dtmf)) {
                throw new Error('"dtmf" is required: the tones to send, digits, *, #, A-D and w (a pause)');
            }
            const seconds = Number(message.hangupAfter ?? 3);
            const hangupAfter = Number.isFinite(seconds) ? Math.min(60, Math.max(1, Math.round(seconds))) : 3;
            const call = this.takeCall(await this.getCalls(), message, true);
            await this.amiAction({ Action: 'Setvar', Channel: call.callerChannel, Variable: 'IOB_DTMF', Value: dtmf });
            await this.amiAction({
                Action: 'Setvar',
                Channel: call.callerChannel,
                Variable: 'IOB_HANGUP',
                Value: hangupAfter,
            });
            // out of Dial: the devices stop ringing, and the dialplan of AGENT_CONTEXT answers
            await this.amiAction({
                Action: 'Redirect',
                Channel: call.callerChannel,
                Context: configGenerator_1.AGENT_CONTEXT,
                Exten: 'answer',
                Priority: 1,
            });
            this.log.info(`${sender}: answered the call of ${call.from} to ${call.to}, sent DTMF ${dtmf}`);
            return { result: 'ok', call: (0, calls_1.callInfo)(call) };
        }
        if (command === 'transfer') {
            const to = textOf(message.to);
            if (!this.subscribers.some(s => s.extension === to) && !this.ringGroups.some(g => g.extension === to)) {
                throw new Error(`"to" must be a subscriber or a group (getSubscribers), not "${to}"`);
            }
            this.checkReachable(to, 'to');
            const call = this.takeCall(await this.getCalls(), message, false);
            if (call.from === to) {
                throw new Error(`${to} is the caller itself`);
            }
            await this.amiAction({
                Action: 'Redirect',
                Channel: call.callerChannel,
                Context: configGenerator_1.CONTEXT,
                Exten: to,
                Priority: 1,
            });
            this.log.info(`${sender}: transferred the call of ${call.from} to ${to}`);
            return { result: 'ok', call: (0, calls_1.callInfo)(call) };
        }
        // hangup
        const found = (0, calls_1.findCall)(await this.getCalls(), message, false);
        if ('error' in found) {
            throw new Error(found.error);
        }
        let channels = 0;
        for (const channel of found.call.channels) {
            try {
                // 16: normal clearing
                await this.amiAction({ Action: 'Hangup', Channel: channel, Cause: 16 });
                channels++;
            }
            catch {
                // ended in the meantime, e.g. with the other line of the call
            }
        }
        this.log.info(`${sender}: ended the call of ${found.call.from} to ${found.call.to}`);
        return { result: 'ok', channels };
    }
    /**
     * The call `answer` or `transfer` means, with the line of its caller
     *
     * @param calls the calls going on
     * @param message `call` and/or `extension`
     * @param ringingOnly only a call that rings
     */
    takeCall(calls, message, ringingOnly) {
        const found = (0, calls_1.findCall)(calls, message, ringingOnly);
        if ('error' in found) {
            throw new Error(found.error);
        }
        if (!found.call.callerChannel) {
            throw new Error('This call was started with "call" and has no caller to take over: end it with hangup');
        }
        return found.call;
    }
    /**
     * End the ringing on all devices of a subscriber. The caller hears "busy" if nobody else rings, e.g. no other
     * member of a ring group.
     *
     * @param extension the subscriber
     * @returns number of the ended lines
     */
    async declineCall(extension) {
        if (!this.ami?.connected) {
            throw new Error('Not connected to Asterisk');
        }
        const { events } = await this.ami.action({ Action: 'CoreShowChannels' });
        const channels = (0, subscriberStatus_1.ringingChannels)(events, extension);
        for (const channel of channels) {
            // 17: user busy, as the 486 of the declining browser
            await this.ami.action({ Action: 'Hangup', Channel: channel, Cause: 17 }).catch(() => {
                // answered or ended in the meantime
            });
        }
        if (channels.length) {
            this.log.debug(`Call to ${extension} declined, ended ${channels.length} ringing device(s)`);
        }
        return channels.length;
    }
    getLogLevel() {
        const level = this.config.asteriskLogLevel;
        return configGenerator_1.ASTERISK_LOG_LEVELS.includes(level) ? level : 'errors';
    }
    /** Forward the log file of Asterisk to the ioBroker log */
    startLogTail() {
        if (this.getLogLevel() === 'none') {
            return;
        }
        this.logTail = new logTail_1.LogTail({
            file: (0, node_path_1.join)(this.configDir, configGenerator_1.LOG_FILE),
            onMessage: raw => {
                const { message, tlsPeer } = (0, logTail_1.classifyMessage)(raw);
                this.log[message.level](`Asterisk: ${message.text}`);
                if (tlsPeer) {
                    this.warnTlsPeer(tlsPeer);
                }
            },
            onSkipped: count => this.log.warn(`Asterisk: ${count} log messages skipped (more than 50 per second)`),
        });
        this.logTail.start();
    }
    /**
     * A client aborted the TLS handshake. Browsers do that with spare connections now and then, which
     * is harmless; only a client that fails again and again (20 times in 10 minutes) gets a warning.
     *
     * @param peer IP address of the client
     */
    warnTlsPeer(peer) {
        if (!this.tlsFailures.record(peer)) {
            return;
        }
        this.log.warn(`The client ${peer} repeatedly cannot establish the secure WebSocket connection (TLS handshake aborted), ` +
            'usually because it does not trust the certificate. Open the test page once on that device and ' +
            'accept the certificate, or close the page/app that still uses an old certificate.');
    }
    /** Verbosity of the Asterisk core and SIP trace: runtime settings, applied after every connect */
    async applyLogSettings() {
        for (const command of (0, configGenerator_1.getLogCommands)(this.getLogLevel(), !!this.config.sipTrace)) {
            try {
                await this.ami?.command(command);
            }
            catch (e) {
                this.log.debug(`Asterisk command "${command}" failed: ${e.message}`);
            }
        }
        if (this.config.sipTrace) {
            this.log.warn('SIP trace is enabled: every SIP message is logged. Disable it after troubleshooting');
        }
    }
    /**
     * Snapshot proxy: fetch the pictures of the cameras (with credentials the browser cannot send in an
     * `<img>`) into `cameras.<name>.image` as data URL, for the camera picture of the phone widget.
     */
    async startCameras() {
        const rows = (this.config.cameras || []).map(c => ({
            ...c,
            password: c?.password ? this.decrypt(c.password) : '',
        }));
        const { cameras, warnings } = (0, cameras_1.validateCameras)(rows);
        warnings.forEach(w => this.log.warn(w));
        await this.setObjectNotExistsAsync('cameras', {
            type: 'folder',
            common: { name: 'Cameras' },
            native: {},
        });
        for (const camera of cameras) {
            await this.extendObjectAsync(`cameras.${camera.id}`, {
                type: 'channel',
                common: { name: camera.id },
                native: {},
            });
            await this.extendObjectAsync(`cameras.${camera.id}.image`, {
                type: 'state',
                common: {
                    name: 'Picture (data URL)',
                    desc: 'Select it in the phone widget under "Camera picture from state"',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                    def: '',
                },
                native: {},
            });
            await this.extendObjectAsync(`cameras.${camera.id}.error`, {
                type: 'state',
                common: { name: 'Error', type: 'string', role: 'text', read: true, write: false, def: '' },
                native: {},
            });
            await this.extendObjectAsync(`cameras.${camera.id}.watch`, {
                type: 'state',
                common: {
                    name: 'Picture is shown',
                    desc: 'A browser writes its ID every 10 s while it shows the picture, "-<ID>" when it stops',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: true,
                    def: '',
                },
                native: {},
            });
            await this.extendObjectAsync(`cameras.${camera.id}.viewers`, {
                type: 'state',
                common: {
                    name: 'Browsers showing the picture',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    def: 0,
                },
                native: {},
            });
            await this.setStateAsync(`cameras.${camera.id}.viewers`, 0, true);
        }
        const channels = await this.getChannelsOfAsync('cameras').catch(() => []);
        for (const channel of channels || []) {
            const id = channel._id.split('.').pop() || '';
            if (!cameras.some(c => c.id === id)) {
                this.log.info(`Deleting objects of removed camera ${id}`);
                await this.delObjectAsync(`cameras.${id}`, { recursive: true });
            }
        }
        if (!cameras.length) {
            return;
        }
        const describe = (camera) => `Camera ${camera.id} (${(0, snapshot_1.describeUrl)(camera.url)})`;
        const errorLog = new cameras_1.ErrorThrottle();
        this.cameraPoller = new cameras_1.CameraPoller({
            cameras,
            fetch: camera => (0, snapshot_1.fetchSnapshot)({
                url: camera.url,
                auth: camera.auth,
                user: camera.user,
                password: camera.password,
                insecure: camera.insecure,
            }),
            onImage: (camera, dataUrl) => void this.setState(`cameras.${camera.id}.image`, dataUrl, true),
            onError: (camera, error) => {
                if (error && errorLog.warn(camera.id, error)) {
                    this.log.warn(`${describe(camera)}: ${error} (the same error again within ${cameras_1.ERROR_LOG_PERIOD / 60_000} minutes: only in the debug log)`);
                }
                else if (error) {
                    this.log.debug(`${describe(camera)}: ${error}`);
                }
                else {
                    this.log.debug(`${describe(camera)}: OK`);
                }
                void this.setState(`cameras.${camera.id}.error`, error, true);
            },
            onViewers: (camera, viewers) => {
                this.log.debug(`${describe(camera)}: shown in ${viewers} browser(s)`);
                void this.setState(`cameras.${camera.id}.viewers`, viewers, true);
            },
        });
        this.cameraPoller.start();
        await this.subscribeStatesAsync('cameras.*.watch');
        this.log.info(`Snapshot proxy for ${cameras.length} camera(s) started`);
    }
    /** A browser starts or stops showing the picture of a camera: `cameras.<id>.watch` */
    onStateChange(id, state) {
        if (!state || state.ack || !this.cameraPoller) {
            return;
        }
        const match = id.match(/\.cameras\.([^.]+)\.watch$/);
        const watch = (0, cameras_1.parseWatch)(state.val);
        if (match && watch && this.cameraPoller.watch(match[1], watch.viewer, watch.watching)) {
            void this.setState(id, state.val, true);
        }
    }
    onUnload(callback) {
        try {
            this.cameraPoller?.stop();
            this.cameraPoller = null;
            this.logTail?.stop();
            this.logTail = null;
            if (this.statusTimer) {
                this.clearInterval(this.statusTimer);
                this.statusTimer = undefined;
            }
            const ami = this.ami;
            this.ami = null;
            void Promise.race([ami?.stop(), new Promise(r => setTimeout(r, 300))]).finally(() => callback());
        }
        catch {
            callback();
        }
    }
}
exports.IntercomAdapter = IntercomAdapter;
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new IntercomAdapter(options);
}
else {
    // otherwise start the instance directly
    (() => new IntercomAdapter())();
}
//# sourceMappingURL=main.js.map