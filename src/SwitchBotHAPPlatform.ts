import type { SwitchBotPluginConfig } from './settings.js'
import type { API, Logger, PlatformConfig } from 'homebridge'

import { createDevice } from './deviceFactory.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import { SwitchBotClient } from './switchbotClient.js'
import { normalizeTypeForMatter } from './utils.js'

type PublishHapValue = (value: number | undefined) => void
type ReadHapValue = (publish: PublishHapValue) => Promise<void>
const hapReadListeners = new WeakMap<object, (callback: (error: Error | null, value?: number) => void) => void>()

/**
 * Homebridge platform class for SwitchBot HAP (HomeKit Accessory Protocol) integration.
 * Handles device discovery, registration, polling, and accessory lifecycle for HAP-enabled SwitchBot devices.
 *
 * @class SwitchBotHAPPlatform
 * @param {Logger} log - Homebridge logger instance
 * @param {PlatformConfig} config - Platform configuration object
 * @param {API} [api] - Optional Homebridge API instance
 * @property {API | undefined} api - Homebridge API instance
 * @property {Logger} log - Homebridge logger instance
 * @property {SwitchBotPluginConfig} config - Parsed plugin config
 * @property {any[]} devices - All created device instances
 * @property {Map<string, any>} accessories - Map of accessory UUID to accessory object
 * @property {string} lastConfigHash - Hash of last loaded config for change detection
 * @property {NodeJS.Timeout | null} configReloadInterval - Interval for periodic config reload
 * @property {Map<string, NodeJS.Timeout>} openApiPollTimers - Timers for per-device OpenAPI polling
 * @property {NodeJS.Timeout | null} openApiBatchTimer - Timer for batched OpenAPI polling
 * @property {number} openApiRequestsToday - Count of OpenAPI requests made today
 * @property {number} openApiLastReset - Timestamp (ms) of last OpenAPI daily counter reset
 */
export class SwitchBotHAPPlatform {
  /** Homebridge API instance */
  api: API | undefined
  /** Homebridge logger instance */
  log: Logger
  /** Parsed plugin config */
  config: SwitchBotPluginConfig
  /** All created device instances */
  devices: any[] = []
  /** Map of accessory UUID to accessory object */
  accessories: Map<string, any>
  /** Hash of last loaded config for change detection */
  private lastConfigHash: string = ''
  /** Interval for periodic config reload */
  private configReloadInterval: NodeJS.Timeout | null = null
  /** Readable characteristics per device id, so a poll can push new values */
  private hapPushTargets: Map<string, { device: any, entries: Array<{ service: any, characteristic: any, get: () => Promise<any>, readForHap?: ReadHapValue, isCurrent?: () => boolean }> }> = new Map()

  /** Timers for per-device OpenAPI polling */
  private openApiPollTimers: Map<string, NodeJS.Timeout> = new Map()
  /** Timer for batched OpenAPI polling */
  private openApiBatchTimer: NodeJS.Timeout | null = null
  /** Count of OpenAPI requests made today */
  private openApiRequestsToday = 0
  /** Timestamp (ms) of last OpenAPI daily counter reset */
  private openApiLastReset = 0

  /**
   * Construct the SwitchBot HAP platform.
   * @param log Homebridge logger
   * @param config Platform config
   * @param api Homebridge API instance
   */
  constructor(log: Logger, config: PlatformConfig, api?: API) {
    this.log = log
    // Ensure both log and logger are set for downstream device constructors
    this.config = { ...(config as any), log, logger: log }
    this.api = api
    this.accessories = new Map()
    this.log.info('SwitchBot HAP platform initialized')

    // Create/shared SwitchBot client and attach to config so child devices reuse it.
    try {
      const client = new SwitchBotClient(this.config)
      void client.init();
      (this.config as any)._client = client
    } catch (e) {
      this.log.debug('Failed to create shared SwitchBot client', e)
    }

    // Wait for Homebridge to finish launching to create/register accessories
    if (this.api && typeof (this.api as any).on === 'function') {
      (this.api as any).on('didFinishLaunching', async () => {
        await this.loadDevices()
        this._setupOpenApiPolling()
        // Start periodic config reload to pick up UI changes
        this.configReloadInterval = setInterval(() => {
          void this.checkAndReloadDevices()
        }, 10000) // Check every 10 seconds
        // Listen for Homebridge shutdown to clear interval
        if (typeof (this.api as any).on === 'function') {
          (this.api as any).on('shutdown', () => {
            this.shutdown()
          })
        }
      })
    } else {
      void this.loadDevices()
      this._setupOpenApiPolling()
      // Start periodic config reload to pick up UI changes
      this.configReloadInterval = setInterval(() => {
        void this.checkAndReloadDevices()
      }, 10000) // Check every 10 seconds
    }
  }

  /**
   * Discover and create all device instances from config.
   * Populates this.devices and registers HAP accessories for each device.
   * Ensures Matter API is loaded before loading devices if available.
   *
   * @returns {Promise<void>} Resolves when all devices are loaded and registered
   */
  async loadDevices(): Promise<void> {
    // Matter API readiness logic (hybrid only)
    const maxAttempts = 20
    let attempt = 0
    let matterLoaded = false
    if (this.api && typeof (this.api as any).isMatterAvailable === 'function' && typeof (this.api as any).isMatterEnabled === 'function' && typeof (this.api as any).loadMatterAPI === 'function') {
      if ((this.api as any).isMatterAvailable() && (this.api as any).isMatterEnabled()) {
        try {
          await (this.api as any).loadMatterAPI()
          this.log.info('Homebridge Matter API loaded successfully')
        } catch (e) {
          this.log.warn('Failed to load Homebridge Matter API', e)
        }
        while (attempt < maxAttempts) {
          if ((this.api as any).matter) {
            matterLoaded = true
            break
          }
          await new Promise(res => setTimeout(res, 500))
          attempt++
        }
        if (!matterLoaded) {
          this.log.warn('Matter API did not become available after loadMatterAPI()')
        }
      }
    }

    const newHash = this.getConfigHash()
    if (newHash === this.lastConfigHash) {
      this.log.debug('Config unchanged, skipping device reload')
      return
    }

    const devices = (this.config as any)?.devices ?? []
    const createdDevices: { created: any, d: any, type: string }[] = []
    for (const raw of devices) {
      // Normalize config keys from UI schema to internal shape (for cross-platform consistency)
      const d: any = {
        id: raw.deviceId ?? raw.id,
        name: raw.configDeviceName ?? raw.name,
        type: raw.configDeviceType ?? raw.type ?? raw.deviceType ?? 'unknown',
        encryptionKey: raw.encryptionKey,
        keyId: raw.keyId,
        _raw: raw,
      }
      const type: string = normalizeTypeForMatter(d.type)
      // `type` is normalised for class selection, so MeterPro(CO2) and Meter both
      // become 'meter'. Pass the configured type too, so a class can tell them apart.
      const deviceOpts: any = { id: d.id, type, deviceType: d.type, name: d.name, encryptionKey: d.encryptionKey, keyId: d.keyId, log: this.log }
      this.log.debug(`[HAP/Debug] Device options for ${d.name ?? d.id}:`, JSON.stringify(deviceOpts, null, 2))
      try {
        const created = await createDevice(deviceOpts, this.config, false)
        this.devices.push(created)
        createdDevices.push({ created, d, type })
      } catch (e: any) {
        this.log.error(`Failed to create HAP device ${d.id}:`, e instanceof Error ? e.stack || e.message : e)
      }
    }
    // Register HAP accessories after all devices are created for symmetry with Matter platform
    await this.registerHAPAccessories(createdDevices)
    this.primeHapValues()
    this.lastConfigHash = newHash
  }

  /**
   * Registers all HAP accessories with the Homebridge HAP API.
   *
   * This method is called after all device instances have been created. It handles both new and restored
   * accessories, updating their context and adding or updating HAP services and characteristics as needed.
   * Accessories are registered with Homebridge using the HAP API, and the internal accessory map is updated accordingly.
   *
   * @param {Array<{created: any, d: any, type: string}>} createdDevices - Array of device descriptors:
   *   - created: The created device instance
   *   - d: The normalized device config object
   *   - type: The normalized device type string
   * @returns {Promise<void>} Resolves when registration is complete
   *
   * Differences from Matter registration:
   *   - Uses the HAP API (not Matter API) for accessory registration.
   *   - Adds HAP services and characteristics to each accessory based on the device descriptor.
   *   - Does not require or check for Matter support or availability.
   *   - Accessory context and service wiring are HAP-specific.
   *
   * If the Homebridge HAP API is not available, registration is skipped and a log message is emitted.
   */
  private async registerHAPAccessories(createdDevices: { created: any, d: any, type: string }[]): Promise<void> {
    if (!this.api || !(this.api as any).hap || typeof (this.api as any).registerPlatformAccessories !== 'function') {
      this.log.info('HAP API not available to register accessories')
      return
    }
    const hap = (this.api as any).hap
    const accessoriesToRegister: any[] = []
    for (const { created, d, type } of createdDevices) {
      try {
        const uuid = hap.uuid.generate(`${d.id}`)
        let accessory: any = this.accessories.get(uuid)
        if (!accessory) {
          for (const [, a] of this.accessories.entries()) {
            try {
              if (a && a.context && a.context.deviceId === d.id) {
                accessory = a
                break
              }
            } catch (e) {
              // ignore
            }
          }
        }
        if (!accessory) {
          accessory = new (this.api as any).platformAccessory(d.name || type, uuid)
          try {
            accessory.context = accessory.context || {}
            accessory.context.deviceId = d.id
            accessory.context.type = type
          } catch (e) {
            // ignore context failures
          }
          accessoriesToRegister.push(accessory)
          this.accessories.set(uuid, accessory)
        } else {
          try {
            accessory.context = accessory.context || {}
            accessory.context.deviceId = accessory.context.deviceId || d.id
            accessory.context.type = accessory.context.type || type
            accessory.deviceType = type
            const accDesc = await created.createAccessory?.(this.api)
            accessory.displayName = (accDesc && accDesc.name) || d.name || type
            accessory.manufacturer = (accDesc && accDesc.manufacturer) || accessory.manufacturer || 'SwitchBot'
            accessory.model = (accDesc && accDesc.model) || accessory.model || type
            accessory.serialNumber = (accDesc && accDesc.serialNumber) || accessory.serialNumber || d.id
            accessory.firmwareRevision = (accDesc && accDesc.firmwareRevision) || accessory.firmwareRevision || '1.0.0'
            accessory.hardwareRevision = (accDesc && accDesc.hardwareRevision) || accessory.hardwareRevision || ''
            accessory.UUID = accessory.UUID || accessory.uuid || uuid
          } catch (e) {
            // ignore
          }
        }
        // Ensure AccessoryInformation service exists - required for cache deserialization.
        // Without it, hap-nodejs _sideloadServices crashes on next start.
        try {
          const InfoService = hap.Service.AccessoryInformation
          if (InfoService) {
            const info = accessory.getService(InfoService) || accessory.addService(InfoService)
            const accDescForInfo = await created.createAccessory?.(this.api).catch?.(() => undefined)
            const manufacturer = (accDescForInfo && accDescForInfo.manufacturer) || 'SwitchBot'
            const model = (accDescForInfo && accDescForInfo.model) || type || 'SwitchBot Device'
            const serial = (accDescForInfo && accDescForInfo.serialNumber) || d.id
            const firmware = (accDescForInfo && accDescForInfo.firmwareRevision) || '1.0.0'
            try {
              info.setCharacteristic(hap.Characteristic.Manufacturer, manufacturer)
              info.setCharacteristic(hap.Characteristic.Model, model)
              info.setCharacteristic(hap.Characteristic.SerialNumber, serial)
              info.setCharacteristic(hap.Characteristic.FirmwareRevision, firmware)
            } catch (e) {
              // ignore
            }
          }
        } catch (e) {
          // ignore
        }
        // Add basic service descriptor from device (symmetrical to Matter: remove stale services/chars)
        const accDesc = await created.createAccessory?.(this.api)
        if (accDesc && accDesc.services) {
          // Match services by UUID, not class name: HAP restores a cached service whose
          // class name was not stored as a plain `Service`. Matching by name then removed
          // AccessoryInformation, and HAP crashes loading that cache on the next start (#1424).
          const wantedServiceUUIDs = new Set(
            accDesc.services.map((s: any) => hap.Service[s.type]?.UUID).filter(Boolean),
          )
          const infoUUID = hap.Service.AccessoryInformation?.UUID
          for (const existingService of accessory.services.slice()) {
            if (existingService.UUID === infoUUID || wantedServiceUUIDs.has(existingService.UUID)) {
              continue
            }
            accessory.removeService(existingService)
          }
          for (const s of accDesc.services) {
            const Service = hap.Service[s.type] || hap.Service[s.type]
            if (!Service) {
              continue
            }
            const service = accessory.getService(Service) || accessory.addService(Service)
            const characteristicUUIDs = new Set(
              Object.keys(s.characteristics || {})
                .map(name => hap.Characteristic[name]?.UUID)
                .filter(Boolean),
            )
            for (const existingChar of service.characteristics.slice()) {
              if (!characteristicUUIDs.has(existingChar.UUID)) {
                service.removeCharacteristic(existingChar)
              }
            }
            let replacesPushTarget = false
            for (const [charName, getterSetterRaw] of Object.entries(s.characteristics || {})) {
              const getterSetter: any = getterSetterRaw
              const Characteristic = (hap.Characteristic as any)[charName]
              if (!Characteristic) {
                continue
              }
              if (getterSetter && getterSetter.props) {
                try {
                  service.getCharacteristic(Characteristic).setProps(getterSetter.props)
                } catch (e) {
                  // ignore setProps failures on older HAP implementations
                }
              }
              if (getterSetter && typeof getterSetter.get === 'function') {
                const characteristic = service.getCharacteristic(Characteristic)
                const previous = hapReadListeners.get(characteristic)
                if (previous) {
                  characteristic.removeListener('get', previous)
                  hapReadListeners.delete(characteristic)
                }
                const readForHap: ReadHapValue | undefined = getterSetter.readForHap
                let isCurrent: (() => boolean) | undefined
                if (readForHap) {
                  if (!replacesPushTarget) {
                    this.hapPushTargets.delete(d.id)
                    replacesPushTarget = true
                  }
                  // HAP's callback applies the value synchronously, without an await after validation.
                  characteristic.removeOnGet()
                  const listener = (callback: (error: Error | null, value?: number) => void) => {
                    void readForHap((value) => {
                      if (hapReadListeners.get(characteristic) !== listener || value === undefined) {
                        callback(new Error('Lock state unavailable'))
                      } else {
                        callback(null, value)
                      }
                    }).catch(callback)
                  }
                  characteristic.on('get', listener)
                  hapReadListeners.set(characteristic, listener)
                  isCurrent = () => hapReadListeners.get(characteristic) === listener
                } else {
                  characteristic.onGet(getterSetter.get)
                }
                // Remember it so a poll can push the new value.
                const target = this.hapPushTargets.get(d.id) ?? { device: created?.instance ?? created, entries: [] }
                target.entries.push({
                  service,
                  characteristic: Characteristic,
                  get: getterSetter.get,
                  readForHap,
                  isCurrent,
                })
                this.hapPushTargets.set(d.id, target)
              }
              if (getterSetter && typeof getterSetter.set === 'function') {
                const characteristic = service.getCharacteristic(Characteristic)
                const readListener = hapReadListeners.get(characteristic)
                const isCurrent = () => !readListener || hapReadListeners.get(characteristic) === readListener
                characteristic.onSet(async (value: any) => {
                  const setResult = await getterSetter.set(value)
                  if (!isCurrent()) {
                    throw new Error('Lock handler was replaced')
                  }

                  const refreshAfterSet = Array.isArray(getterSetter.refreshAfterSet) ? getterSetter.refreshAfterSet : []
                  // HAP stores the requested value after onSet resolves. Refresh on the next tick
                  // so a momentary control can return to its resting value.
                  if (refreshAfterSet.length > 0 || typeof getterSetter.afterSet === 'function') {
                    setTimeout(async () => {
                      for (const refreshCharName of refreshAfterSet) {
                        const refreshGetterSetter: any = (s.characteristics || {})[refreshCharName]
                        const RefreshCharacteristic = (hap.Characteristic as any)[refreshCharName]
                        if (!RefreshCharacteristic || typeof refreshGetterSetter?.get !== 'function') {
                          continue
                        }
                        try {
                          service.getCharacteristic(RefreshCharacteristic).updateValue(await refreshGetterSetter.get())
                        } catch (e) {
                          this.log.debug?.(`Failed to refresh ${refreshCharName} after setting ${charName}`, e)
                        }
                      }
                      if (typeof getterSetter.afterSet === 'function') {
                        try {
                          await getterSetter.afterSet(value, service, hap, setResult, isCurrent)
                        } catch (e) {
                          this.log.debug?.(`Failed afterSet for ${charName}`, e)
                        }
                      }
                    }, 0)
                  }
                })
              }
            }
          }
        }
        this.log.info(`Created/updated HAP accessory ${d.id} (${type})`)
      } catch (e) {
        this.log.warn('HAP accessory creation failed', e)
      }
    }
    if (accessoriesToRegister.length > 0) {
      try {
        (this.api as any).registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessoriesToRegister)
        this.log.info(`Registered ${accessoriesToRegister.length} HAP accessory(ies) with Homebridge`)
      } catch (e) {
        this.log.warn('Failed to register HAP accessories', e)
      }
    } else {
      this.log.info('No HAP accessories to register')
    }
  }

  /**
   * Returns the timestamp (ms) of the last OpenAPI daily counter reset.
   * @returns {number} Timestamp in ms
   */
  getOpenApiLastReset(): number {
    return this.openApiLastReset
  }

  /**
   * Logs the last OpenAPI reset time in a human-readable format.
   * @returns {void}
   */
  logOpenApiLastReset(): void {
    if (this.openApiLastReset) {
      const date = new Date(this.openApiLastReset)
      this.log.info(`[OpenAPI] Last daily counter reset: ${date.toLocaleString()}`)
    } else {
      this.log.info('[OpenAPI] Daily counter has not been reset yet.')
    }
  }

  /**
   * Compute a hash of the current device config for change detection.
   * @returns {string} JSON string hash of device config
   */
  private getConfigHash(): string {
    // Create a simple hash of current device config to detect changes
    const devices = (this.config as any)?.devices ?? []
    return JSON.stringify(devices.map((d: any) => ({
      id: d.deviceId ?? d.id,
      type: d.configDeviceType ?? d.type,
      name: d.configDeviceName ?? d.name,
      botDisplay: d.botDisplay ?? d.type,
      mode: d.mode || d.botMode,
    })))
  }

  /**
   * Reload devices if config has changed since last load.
   * Unregisters accessories and removes devices no longer in config.
   * Calls loadDevices to repopulate devices and accessories.
   *
   * @returns {Promise<void>} Resolves when reload is complete
   */
  private async checkAndReloadDevices(): Promise<void> {
    const currentHash = this.getConfigHash()
    if (currentHash !== this.lastConfigHash) {
      this.log.info('[SwitchBot] Detected config changes, reloading devices...')
      // Identify device IDs in new config
      const devicesInConfig = new Set(((this.config as any)?.devices ?? []).map((d: any) => d.deviceId ?? d.id))
      // Find accessories to remove (not in config)
      const accessoriesToRemove: any[] = []
      for (const [uuid, accessory] of this.accessories.entries()) {
        const deviceId = accessory?.context?.deviceId
        if (deviceId && !devicesInConfig.has(deviceId)) {
          accessoriesToRemove.push({ accessory, uuid })
        }
      }
      // Unregister removed accessories from Homebridge
      if (accessoriesToRemove.length > 0 && this.api && (this.api as any).unregisterPlatformAccessories) {
        try {
          (this.api as any).unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessoriesToRemove.map(a => a.accessory))
          this.log.info(`Unregistered ${accessoriesToRemove.length} accessory(ies) removed from config`)
          for (const { uuid } of accessoriesToRemove) {
            this.accessories.delete(uuid)
          }
        } catch (e) {
          this.log.warn('Failed to unregister removed accessories', e)
        }
      }
      // Remove devices from this.devices that are no longer in config
      this.devices = this.devices.filter((dev: any) => devicesInConfig.has(dev?.id))
      await this.loadDevices()
      this.lastConfigHash = currentHash
    }
  }

  /**
   * Cleanup method to clear config reload interval on shutdown.
   * Called by Homebridge on shutdown event.
   * @returns {void}
   */
  shutdown(): void {
    if (this.configReloadInterval) {
      clearInterval(this.configReloadInterval)
      this.configReloadInterval = null
      this.log.info('Cleared config reload interval on shutdown')
    }
  }

  /**
   * Setup OpenAPI polling for all devices according to config (global, per-device, batch, rate limit).
   * Handles daily request limits, per-device and batch polling, and resets.
   *
   * @returns {void}
   */
  /**
   * Read every registered characteristic for a device and notify HomeKit.
   *
   * The device state is cached and de-duplicated, so one call costs a single
   * API request however many characteristics the accessory has.
   */
  private async _pushDeviceState(id: string): Promise<void> {
    const target = this.hapPushTargets.get(id)
    if (!target?.entries.length) {
      return
    }
    // Read once first. A device that could not be read must push nothing: the
    // getters report a fallback for a missing field, and pushing that would
    // replace a good value in HomeKit with one that looks like a measurement.
    try {
      const state = await target.device?.getState?.()
      if (state?.unreadable) {
        this.log.debug?.(`Skipped pushing updates for ${id}: device not readable`)
        return
      }
    } catch (e) {
      this.log.debug?.(`Skipped pushing updates for ${id}:`, (e as Error)?.message)
      return
    }
    for (const { service, characteristic, get, readForHap, isCurrent } of target.entries) {
      try {
        if (readForHap) {
          await readForHap((value) => {
            if (isCurrent?.() && value !== undefined) {
              service.getCharacteristic(characteristic).updateValue(value)
            }
          })
        } else {
          const value = await get()
          if (value !== undefined && value !== null) {
            service.getCharacteristic(characteristic).updateValue(value)
          }
        }
      } catch (e) {
        this.log.debug?.(`Failed to push an update for ${id}:`, (e as Error)?.message)
      }
    }
  }

  /**
   * Push once now, so the Home app shows a value without waiting for the first
   * poll interval.
   */
  private primeHapValues(): void {
    for (const id of this.hapPushTargets.keys()) {
      void this._pushDeviceState(id)
    }
  }

  private _setupOpenApiPolling(): void {
    // Clear any existing timers
    for (const t of this.openApiPollTimers.values()) clearInterval(t)
    this.openApiPollTimers.clear()
    if (this.openApiBatchTimer) {
      clearInterval(this.openApiBatchTimer)
    }
    this.openApiBatchTimer = null

    const cfg = this.config as any
    const devices = cfg.devices ?? []
    const globalRate = Math.max(Number(cfg.openApiRefreshRate) || 300, 30)
    const batchEnabled = cfg.matterBatchEnabled !== false
    const batchRate = Math.max(Number(cfg.matterBatchRefreshRate) || globalRate, 30)
    const batchConcurrency = Math.max(Number(cfg.matterBatchConcurrency) || 5, 1)
    const batchJitter = Math.max(Number(cfg.matterBatchJitter) || 0, 0)
    const dailyLimit = Math.max(Number(cfg.dailyApiLimit) || 10000, 1000)
    const dailyReserve = Math.max(Number(cfg.dailyApiReserveForCommands) || 1000, 0)
    const resetAtLocalMidnight = !!cfg.dailyApiResetLocalMidnight
    const webhookOnlyOnReserve = !!cfg.webhookOnlyOnReserve

    // Helper to reset daily counter
    const resetCounter = () => {
      this.openApiRequestsToday = 0
      this.openApiLastReset = Date.now()
      this.log.info('[OpenAPI] Daily request counter reset')
    }
    // Schedule reset at midnight
    const scheduleMidnightReset = () => {
      const now = new Date()
      let nextReset: Date
      if (resetAtLocalMidnight) {
        nextReset = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
      } else {
        nextReset = new Date(now)
        nextReset.setUTCHours(24, 0, 1, 0)
      }
      const ms = nextReset.getTime() - now.getTime()
      setTimeout(() => {
        resetCounter()
        scheduleMidnightReset()
      }, ms)
    }
    scheduleMidnightReset()

    // Helper to check if polling is allowed
    const canPoll = () => {
      if (this.openApiRequestsToday + dailyReserve >= dailyLimit) {
        if (!webhookOnlyOnReserve) {
          this.log.warn('[OpenAPI] Daily request limit reached, pausing background polling')
        }
        return false
      }
      return true
    }

    // Per-device polling (devices with per-device refreshRate)
    for (const dev of devices) {
      const id = dev.deviceId ?? dev.id
      const enabled = dev.enabled !== false
      if (!id || !enabled) {
        continue
      }
      const perDeviceRate = dev.refreshRate ? Math.max(Number(dev.refreshRate), 30) : null
      if (perDeviceRate) {
        // Individual polling interval for this device
        const timer = setInterval(async () => {
          if (!canPoll()) {
            return
          }
          try {
            const client = (this.config as any)._client
            if (client && typeof client.getDevice === 'function') {
              await client.getDevice(id)
              this.openApiRequestsToday++
              await this._pushDeviceState(id)
              this.log.debug(`[OpenAPI] Polled device ${id} (per-device interval ${perDeviceRate}s) [${this.openApiRequestsToday}/${dailyLimit}]`)
            }
          } catch (e) {
            this.log.debug(`[OpenAPI] Polling failed for device ${id}:`, (e as Error)?.message)
          }
        }, perDeviceRate * 1000)
        this.openApiPollTimers.set(id, timer)
      }
    }

    // Batched polling for all other devices
    if (batchEnabled) {
      // Devices not already polled individually
      const batchDevices = devices.filter((dev: any) => {
        const id = dev.deviceId ?? dev.id
        const enabled = dev.enabled !== false
        const perDeviceRate = dev.refreshRate ? Math.max(Number(dev.refreshRate), 30) : null
        return id && enabled && !perDeviceRate
      })
      // Optional jitter before first batch
      const startBatch = () => {
        this.openApiBatchTimer = setInterval(async () => {
          if (!canPoll()) {
            return
          }
          const client = (this.config as any)._client
          if (!client || typeof client.getDevice !== 'function') {
            return
          }
          // Limit concurrency
          const chunks: any[][] = []
          for (let i = 0; i < batchDevices.length; i += batchConcurrency) {
            chunks.push(batchDevices.slice(i, i + batchConcurrency))
          }
          for (const chunk of chunks) {
            await Promise.all(chunk.map(async (dev: any) => {
              try {
                await client.getDevice(dev.deviceId ?? dev.id)
                this.openApiRequestsToday++
                await this._pushDeviceState(dev.deviceId ?? dev.id)
                this.log.debug(`[OpenAPI] Batched poll device ${dev.deviceId ?? dev.id} [${this.openApiRequestsToday}/${dailyLimit}]`)
              } catch (e) {
                this.log.debug(`[OpenAPI] Batched polling failed for device ${dev.deviceId ?? dev.id}:`, (e as Error)?.message)
              }
            }))
          }
        }, batchRate * 1000)
      }
      if (batchJitter > 0) {
        setTimeout(startBatch, Math.floor(Math.random() * batchJitter * 1000))
      } else {
        startBatch()
      }
    }
  }

  /**
   * Called by Homebridge to restore cached HAP accessories on startup.
   * @param {any} accessory - The cached accessory object
   * @returns {Promise<void>} Resolves when accessory is restored
   */
  async configureAccessory(accessory: any): Promise<void> {
    try {
      const uuid = accessory.UUID || accessory.UUID
      this.accessories.set(uuid, accessory)
      this.log.info(`Restored cached accessory ${accessory.displayName || uuid}`)
    } catch (e) {
      this.log.warn('configureAccessory failed to restore accessory', e)
    }
  }

  /**
   * Called by Homebridge when a cached Matter accessory is restored (optional signature).
   * @param {any} accessory - The cached accessory object
   * @returns {void}
   */
  configureMatterAccessory?(accessory: any): void {
    try {
      const uuid = accessory.uuid || accessory.UUID || accessory.uuid
      this.accessories.set(uuid, accessory)
      this.log.info(`Restored cached Matter accessory ${accessory.displayName || uuid}`)
    } catch (e) {
      this.log.warn('configureMatterAccessory failed to restore accessory', e)
    }
  }
}

export default SwitchBotHAPPlatform
