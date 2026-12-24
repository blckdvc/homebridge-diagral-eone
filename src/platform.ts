import type { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DiagralApi, AlarmConfiguration, SystemAction, SystemStatus } from './diagralApi';
import { PLATFORM_NAME, PLUGIN_NAME, pollSeconds, webhookPort } from './settings';
import {
  DiagralNotification, WebhookReceiver, loadState, newState, publicOrigin, saveState, subscribe, unsubscribe, webhookUrl,
} from './webhook';

const WEBHOOK_RETRY_MS = 5 * 60_000;

type ArmMode = 'start' | 'presence' | 'partial_start_1' | 'partial_start_2' | 'none';

interface DiagralConfig extends PlatformConfig {
  username?: string; password?: string;
  serialId?: string; pinCode?: string;
  apiKey?: string; secretKey?: string;
  pollInterval?: number;
  stayMode?: ArmMode;   // HomeKit "Home"
  awayMode?: ArmMode;   // HomeKit "Away"
  nightMode?: ArmMode;  // HomeKit "Night"
  webhookEnabled?: boolean; webhookUrl?: string; webhookPort?: number; webhookReplace?: boolean;
}

export class DiagralPlatform implements DynamicPlatformPlugin {
  private readonly Service: typeof Service;
  private readonly Char: typeof Characteristic;
  private readonly cached: PlatformAccessory[] = [];
  private api_?: DiagralApi;
  private alarmConfig: AlarmConfiguration = {};
  private service?: Service;
  private lastTarget?: number;
  private lastCurrent?: number;
  private timer?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private serial = '';
  private accessory?: PlatformAccessory;
  private receiver?: WebhookReceiver;
  private webhookRetry?: NodeJS.Timeout;
  private statusRefresh?: NodeJS.Timeout;

  constructor(private readonly log: Logger, private readonly config: DiagralConfig, private readonly hap: API) {
    this.Service = hap.hap.Service;
    this.Char = hap.hap.Characteristic;
    hap.on('didFinishLaunching', () => { void this.boot(); });
    hap.on('shutdown', () => {
      if (this.timer) clearInterval(this.timer);
      for (const t of [this.retry, this.webhookRetry, this.statusRefresh]) if (t) clearTimeout(t);
      this.receiver?.close();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void { this.cached.push(accessory); }

  // ---- startup -------------------------------------------------------------------------
  private keyFile(): string { return join(this.hap.user.storagePath(), 'diagral-eone-keys.json'); }

  /** Runs start() and never throws: a temporary failure (network down at boot) is retried, a rejected credential is not. */
  private async boot(): Promise<void> {
    try { await this.start(); } catch (e: any) {
      if (this.pinRejected(e)) return;
      this.log.error('Startup failed, retrying in 60 s:', e?.message ?? e);
      this.retry = setTimeout(() => { void this.boot(); }, 60_000);
    }
  }

  private async start(): Promise<void> {
    const serialId = String(this.config.serialId ?? '').trim().toUpperCase();
    const pinCode = String(this.config.pinCode ?? '').trim();
    this.serial = serialId;
    if (!serialId || !pinCode) { this.log.error('Not configured: the box serial number and the PIN code are required.'); return; }
    if (!/^\d+$/.test(pinCode)) { this.log.error('The PIN code must contain digits only: nothing was sent to Diagral.'); return; }

    let { apiKey, secretKey } = this.config;
    if ((!apiKey || !secretKey) && existsSync(this.keyFile())) {
      ({ apiKey, secretKey } = JSON.parse(readFileSync(this.keyFile(), 'utf8')));
    }
    let api = new DiagralApi({ serialId, pinCode, apiKey, secretKey, username: this.config.username, password: this.config.password });
    if (!apiKey || !secretKey) {
      this.log.info('No API key yet: creating one from the account credentials (done once).');
      const keys = await api.createApiKey();
      writeFileSync(this.keyFile(), JSON.stringify(keys), { mode: 0o600 });
      try { chmodSync(this.keyFile(), 0o600); } catch { /* best effort */ }
      this.log.info('API key created and stored; you can now remove username/password from the config.');
      api = new DiagralApi({ serialId, pinCode, ...keys });
    }
    this.api_ = api;
    this.alarmConfig = await api.getConfiguration();
    this.setupAccessory();
    // The cloud may be unable to reach the box right now: keep polling instead of giving up.
    try { await this.refresh(); } catch (e: any) {
      if (this.pinRejected(e)) return;
      this.log.warn('First status read failed, will retry:', e.message);
    }
    const every = pollSeconds(this.config.pollInterval);
    this.timer = setInterval(() => this.refresh().catch((e) => { if (!this.pinRejected(e)) this.log.warn('Refresh failed:', e.message); }), every * 1000);
    await this.startWebhook(api);
  }

  // ---- intrusion alerts ----------------------------------------------------------------
  private webhookFile(): string { return join(this.hap.user.storagePath(), 'diagral-eone-webhook.json'); }

  /** Never throws: arming, disarming and polling must keep working without the alerts. */
  private async startWebhook(api: DiagralApi): Promise<void> {
    try {
      if (!this.config.webhookEnabled) { await this.removeSubscription(api); return; }
      const origin = publicOrigin(this.config.webhookUrl);
      const port = webhookPort(this.config.webhookPort);
      if (!origin) { this.log.error('Intrusion alerts are off: the public address must start with https://'); return; }
      if (!port) { this.log.error('Intrusion alerts are off: the local port must be between 1024 and 65535.'); return; }

      const state = loadState(this.webhookFile()) ?? newState();
      saveState(this.webhookFile(), state);
      const receiver = new WebhookReceiver(state.secret, (n) => this.onNotification(n),
        () => this.log.info('Intrusion alerts: message without an alarm code received (Diagral sends one to check the address).'));
      await receiver.listen(port);
      this.receiver = receiver;
      this.log.info(`Intrusion alerts: listening on 127.0.0.1:${port}.`);
      await this.registerSubscription(api, origin, state.secret);
    } catch (e: any) {
      this.log.error('Intrusion alerts could not be started:', e?.message ?? e);
    }
  }

  private async registerSubscription(api: DiagralApi, origin: string, secret: string): Promise<void> {
    const url = webhookUrl(origin, secret);
    try {
      const { conflict } = await subscribe(api, url, loadState(this.webhookFile())?.url, this.config.webhookReplace === true);
      if (conflict) {
        this.log.error(`Intrusion alerts are off: Diagral already sends its notifications to ${conflict}, probably for another tool. `
          + 'Only one address is allowed per alarm: enable "Replace an existing subscription" to use this plugin instead.');
        return;
      }
      saveState(this.webhookFile(), { secret, url });
      this.log.info(`Intrusion alerts: Diagral will notify ${origin}.`);
    } catch (e: any) {
      // The answer may quote the address, whose path is a secret.
      const message = String(e?.message ?? e).replaceAll(secret, '***');
      const permanent = e?.status >= 400 && e?.status < 500 && e?.status !== 408 && e?.status !== 429;
      this.log.error(`Intrusion alerts: subscription failed${permanent ? '' : ', retrying in 5 minutes'}:`, message);
      if (!permanent) {
        this.webhookRetry = setTimeout(() => { void this.registerSubscription(api, origin, secret); }, WEBHOOK_RETRY_MS);
      }
    }
  }

  private async removeSubscription(api: DiagralApi): Promise<void> {
    const state = loadState(this.webhookFile());
    if (!state?.url) return;
    try {
      await unsubscribe(api, state.url);
      saveState(this.webhookFile(), { secret: state.secret });
      this.log.info('Intrusion alerts are disabled: the Diagral subscription was removed.');
    } catch (e: any) {
      const message = String(e?.message ?? e).replaceAll(state.secret, '***');
      this.log.warn('The Diagral subscription could not be removed, will retry at next start:', message);
    }
  }

  private onNotification(n: DiagralNotification): void {
    const text = `Diagral notification ${n.code}${n.description ? ` (${n.description})` : ''}`;
    if (n.kind === 'intrusion') {
      this.log.warn(`${text}: alarm triggered.`);
      this.setTriggered(true);
      this.lastCurrent = this.Char.SecuritySystemCurrentState.ALARM_TRIGGERED;
      this.service?.updateCharacteristic(this.Char.SecuritySystemCurrentState, this.lastCurrent);
      return;
    }
    this.log.info(text);
    if (n.kind !== 'status' || this.statusRefresh) return;
    // Several messages can arrive together: read the status once.
    this.statusRefresh = setTimeout(() => {
      this.statusRefresh = undefined;
      this.refresh().catch((e) => { if (!this.pinRejected(e)) this.log.warn('Refresh failed:', e.message); });
    }, 1000);
  }

  /** Stored with the accessory, so that a triggered alarm is still shown after a restart. */
  private isTriggered(): boolean { return this.accessory?.context.triggered === true; }
  private setTriggered(value: boolean): void {
    if (!this.accessory || this.isTriggered() === value) return;
    this.accessory.context.triggered = value;
    this.hap.updatePlatformAccessories([this.accessory]);
  }

  /**
   * A rejected PIN, password or API key must not be retried: repeated wrong codes can lock the alarm.
   * Stops all calls until restart.
   */
  private pinRejected(e: any): boolean {
    if (e?.status !== 401 && e?.status !== 403) return false;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    this.api_ = undefined;
    this.log.error(`Diagral rejected the credentials (${e.message}). All calls are stopped: fix the plugin settings (PIN code, or email/password on first start), then restart.`);
    return true;
  }

  // ---- HomeKit mapping -----------------------------------------------------------------
  private modeFor(target: number): ArmMode {
    const c = this.config;
    const t = this.Char.SecuritySystemTargetState;
    if (target === t.STAY_ARM) return c.stayMode ?? 'presence';
    if (target === t.AWAY_ARM) return c.awayMode ?? 'start';
    if (target === t.NIGHT_ARM) return c.nightMode ?? 'partial_start_1';
    return 'none';
  }

  private setupAccessory(): void {
    const uuid = this.hap.hap.uuid.generate(`diagral-${this.serial}`);
    let acc = this.cached.find((a) => a.UUID === uuid);
    if (!acc) {
      acc = new this.hap.platformAccessory(this.config.name ?? 'Alarme Diagral', uuid);
      this.hap.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    }
    this.accessory = acc;
    acc.getService(this.Service.AccessoryInformation)!
      .setCharacteristic(this.Char.Manufacturer, 'Diagral')
      .setCharacteristic(this.Char.Model, 'e-One')
      .setCharacteristic(this.Char.SerialNumber, this.serial);

    const svc = acc.getService(this.Service.SecuritySystem) ?? acc.addService(this.Service.SecuritySystem, this.config.name ?? 'Alarme Diagral');
    const T = this.Char.SecuritySystemTargetState;
    const valid = [T.DISARM, ...[T.STAY_ARM, T.AWAY_ARM, T.NIGHT_ARM].filter((t) => this.modeFor(t) !== 'none')];
    svc.getCharacteristic(T).setProps({ validValues: valid });
    svc.getCharacteristic(T)
      .onGet(() => this.lastTarget ?? T.DISARM)
      .onSet((v) => this.onSetTarget(Number(v)));
    svc.getCharacteristic(this.Char.SecuritySystemCurrentState).onGet(() => this.lastCurrent
      ?? (this.isTriggered() ? this.Char.SecuritySystemCurrentState.ALARM_TRIGGERED : this.Char.SecuritySystemCurrentState.DISARMED));
    this.service = svc;
  }

  private async onSetTarget(target: number): Promise<void> {
    if (!this.api_) throw new this.hap.hap.HapStatusError(this.hap.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    const T = this.Char.SecuritySystemTargetState;
    try {
      let st: SystemStatus;
      if (target === T.DISARM) st = await this.api_.action('stop');
      else {
        const mode = this.modeFor(target);
        if (mode === 'none') throw new Error('mode not enabled');
        st = await this.api_.action(mode as SystemAction);
      }
      this.lastTarget = target;
      this.apply(st);
    } catch (e: any) {
      if (!this.pinRejected(e)) this.log.error('Command failed:', e.message);
      throw new this.hap.hap.HapStatusError(this.hap.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private sameSet(a: number[] = [], b: number[] = []): boolean {
    return a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
  }

  /** Diagral status -> HomeKit {current, target}. */
  mapStatus(st: SystemStatus): { current: number; target: number } {
    const C = this.Char.SecuritySystemCurrentState;
    const g = st.activatedGroups ?? [];
    switch (st.status) {
      case 'OFF': return { current: C.DISARMED, target: C.DISARMED };
      case 'PRESENCE': return { current: C.STAY_ARM, target: C.STAY_ARM };
      case 'GROUP':
      case 'TEMPO_GROUP': {
        const night = this.config.nightMode ?? 'partial_start_1';
        const p = night === 'partial_start_2' ? this.alarmConfig.partialGroup2 : this.alarmConfig.partialGroup1;
        // When the partial set is every group (single-group install), total and partial look the same:
        // show Night only if Night is what HomeKit last asked for.
        const all = (this.alarmConfig.groups ?? []).map((x) => x.index);
        const ambiguous = this.sameSet(p, all);
        const isNight = (night === 'partial_start_1' || night === 'partial_start_2') && this.sameSet(g, p)
          && (!ambiguous || this.lastTarget === this.Char.SecuritySystemTargetState.NIGHT_ARM);
        const mode = isNight ? C.NIGHT_ARM : C.AWAY_ARM;
        // TEMPO_GROUP = exit delay running: the target is armed, the current state stays unchanged.
        return { current: st.status === 'TEMPO_GROUP' ? (this.lastCurrent ?? C.DISARMED) : mode, target: mode };
      }
      default:
        this.log.warn(`Unknown Diagral status "${st.status}"`);
        return { current: this.lastCurrent ?? C.DISARMED, target: this.lastTarget ?? C.DISARMED };
    }
  }

  private apply(st: SystemStatus): void {
    const mapped = this.mapStatus(st);
    const target = mapped.target;
    // The status never says that the alarm was triggered: keep showing it until the alarm is disarmed.
    if (st.status === 'OFF') this.setTriggered(false);
    const current = this.isTriggered() ? this.Char.SecuritySystemCurrentState.ALARM_TRIGGERED : mapped.current;
    this.lastCurrent = current; this.lastTarget = target;
    this.service?.updateCharacteristic(this.Char.SecuritySystemCurrentState, current);
    this.service?.updateCharacteristic(this.Char.SecuritySystemTargetState, target);
  }

  private async refresh(): Promise<void> {
    if (!this.api_) return;
    this.apply(await this.api_.getStatus());
  }
}
