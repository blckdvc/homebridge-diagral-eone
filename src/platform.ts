import type { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DiagralApi, AlarmConfiguration, SystemAction, SystemStatus } from './diagralApi';
import { PLATFORM_NAME, PLUGIN_NAME, pollSeconds } from './settings';

type ArmMode = 'start' | 'presence' | 'partial_start_1' | 'partial_start_2' | 'none';

interface DiagralConfig extends PlatformConfig {
  username?: string; password?: string;
  serialId?: string; pinCode?: string;
  apiKey?: string; secretKey?: string;
  pollInterval?: number;
  stayMode?: ArmMode;   // HomeKit "Home"
  awayMode?: ArmMode;   // HomeKit "Away"
  nightMode?: ArmMode;  // HomeKit "Night"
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

  constructor(private readonly log: Logger, private readonly config: DiagralConfig, private readonly hap: API) {
    this.Service = hap.hap.Service;
    this.Char = hap.hap.Characteristic;
    hap.on('didFinishLaunching', () => { void this.boot(); });
    hap.on('shutdown', () => { if (this.timer) clearInterval(this.timer); if (this.retry) clearTimeout(this.retry); });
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
    svc.getCharacteristic(this.Char.SecuritySystemCurrentState).onGet(() => this.lastCurrent ?? this.Char.SecuritySystemCurrentState.DISARMED);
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
    const { current, target } = this.mapStatus(st);
    this.lastCurrent = current; this.lastTarget = target;
    this.service?.updateCharacteristic(this.Char.SecuritySystemCurrentState, current);
    this.service?.updateCharacteristic(this.Char.SecuritySystemTargetState, target);
  }

  private async refresh(): Promise<void> {
    if (!this.api_) return;
    this.apply(await this.api_.getStatus());
  }
}
