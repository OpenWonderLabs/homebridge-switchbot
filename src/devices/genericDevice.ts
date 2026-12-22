// Utility: Validate BLE response length before parsing
/* eslint-disable style/max-statements-per-line, unused-imports/no-unused-vars */

/**
 * Status Update Strategy for BLE and OpenAPI
 *
 * BLE (Bluetooth Low Energy):
 * - Primary: Subscribes to device notifications for real-time state updates using _subscribeBLENotifications().
 * - Fallback: (Recommended) Optionally, a low-frequency polling timer (e.g., every 5–10 minutes) can call getState() to recover from missed notifications or connection loss.
 *   - This ensures state stays in sync even if notifications are unreliable or the device reconnects.
 *   - Polling should be infrequent to avoid battery drain and BLE congestion.
 *
 * BLE Polling Options (config & per-device):
 * - blePollingEnabled (boolean): Enable/disable BLE polling fallback (default: true).
 * - blePollIntervalMs (integer): Polling interval in ms (default: 600000, min: 60000).
 *   - These can be set globally in config or overridden per device.
 *   - Setting a lower interval increases update frequency but may drain battery faster.
 *   - Setting a higher interval reduces battery impact but may delay state recovery.
 *
 * OpenAPI (Cloud):
 * - Uses periodic polling to fetch device status at a configurable interval (default: 300 seconds, can be set per device or platform).
 * - Platform supports batched refresh (matterBatchEnabled, matterBatchRefreshRate, etc.) and per-device refreshRate overrides.
 * - Rate limiting:
 *   - Default daily limit: 10,000 OpenAPI requests (configurable via options.dailyApiLimit).
 *   - Reserve: 1,000 requests for user commands (options.dailyApiReserveForCommands).
 *   - When the remaining budget reaches the reserve, background polling/discovery pauses, but user commands and webhooks continue.
 *   - Counter resets at local or UTC midnight (options.dailyApiResetLocalMidnight).
 *
 * Best Practices:
 * - BLE: Use notifications for instant updates, add periodic polling as a safety net.
 * - OpenAPI: Tune polling intervals to balance freshness and rate limit budget.
 * - Both: Document and expose polling intervals and rate limit settings in config.
 *
 * See README.md and docs for more details.
 */
import type { SwitchBotPluginConfig } from '../settings.js'

import { Buffer } from 'node:buffer'

import { MATTER_ATTRIBUTE_IDS, MATTER_CLUSTER_IDS } from '../utils.js'
import { DeviceBase } from './deviceBase.js'

function validateBLEResponseLength(buf: Buffer | Uint8Array | any[], expected: number, context = '', log: import('homebridge').Logger): boolean {
  if (!buf || typeof buf.length !== 'number' || buf.length !== expected) {
    log.warn(`[BLE] Invalid response length${context
      ? ` for ${context}`
      : ''}: expected ${expected}, got ${buf?.length}`)
    return false
  }
  return true
}

// BLE notification handling: per-command notification futures and unsolicited notification logging
const BLE_NOTIFICATION_HANDLERS = new Map<string, (payload: Buffer) => void>()

// Module-scope regex pattern to avoid recompilation
const HEX_COLOR_REGEX = /^#?[0-9A-F]{6}$/i

export class GenericDevice extends DeviceBase {
  protected log: import('homebridge').Logger
  private _blePollTimer: NodeJS.Timeout | null = null
  private _blePollIntervalMs: number
  private _blePollingEnabled: boolean

  constructor(opts: any, cfg: SwitchBotPluginConfig) {
    super(opts, cfg)
    // Require logger from opts or cfg
    this.log = opts?.log || cfg?.log
    if (!this.log) {
      throw new Error('Device requires a logger (Homebridge logger) in opts or cfg')
    }
    // BLE encryption key (relay switches, locks, air purifiers, bulbs): the client applies it to the
    // node-switchbot device when that device is discovered.
    if (opts.encryptionKey && typeof this.client?.setDeviceKey === 'function') {
      this.client.setDeviceKey(opts.id, { encryptionKey: opts.encryptionKey, keyId: opts.keyId || undefined })
    }
    // BLE polling config: allow override via opts.blePollingEnabled/blePollIntervalMs or cfg.blePollingEnabled/blePollIntervalMs
    this._blePollingEnabled = opts?.blePollingEnabled ?? cfg?.blePollingEnabled ?? true
    let pollMs = opts?.blePollIntervalMs ?? cfg?.blePollIntervalMs ?? 10 * 60 * 1000 // default: 10 min
    if (typeof pollMs !== 'number' || Number.isNaN(pollMs) || pollMs < 60000) {
      this.log.warn(`[BLE] Invalid blePollIntervalMs (${pollMs}), using minimum 60000ms`)
      pollMs = 60000
    }
    this._blePollIntervalMs = pollMs
    // Subscribe to BLE notifications if supported (node-switchbot v4+)
    this._subscribeBLENotifications()
    // Start BLE polling fallback if enabled, and only when BLE itself is enabled
    if (this._blePollingEnabled && (cfg as any)?.enableBLE !== false) {
      this._startBlePolling()
    }
  }

  /**
   * Start periodic BLE polling as a fallback to notifications.
   */
  private _startBlePolling() {
    if (this._blePollTimer) {
      clearInterval(this._blePollTimer)
    }
    this._blePollTimer = setInterval(async () => {
      try {
        // Only poll over BLE. For a device without a BLE connection, getState() reads status over
        // the OpenAPI, which the regular refresh already does within the daily API budget.
        const nodeDevice = this.client?.devices?.get?.(this.opts.id)
        if (typeof nodeDevice?.hasBLE !== 'function' || !nodeDevice.hasBLE()) {
          return
        }
        this.log.debug(`[BLE] Polling getState() for device ${this.opts.id}`)
        await this.getState()
      } catch (e) {
        this.log.debug(`[BLE] Polling getState() failed for device ${this.opts.id}:`, (e as Error)?.message)
      }
    }, this._blePollIntervalMs)
  }

  /**
   * Clean up BLE polling timer on destroy.
   */
  async destroy(): Promise<void> {
    if (this._blePollTimer) {
      clearInterval(this._blePollTimer)
      this._blePollTimer = null
    }
    // Only call super.destroy if DeviceBase.prototype.destroy is a function and not this method itself
    const baseProto = Object.getPrototypeOf(GenericDevice.prototype)
    if (typeof baseProto.destroy === 'function' && baseProto.destroy !== GenericDevice.prototype.destroy) {
      await super.destroy()
    }
  }

  /**
   * Subscribe to BLE notifications for this device (if supported by node-switchbot)
   * Logs unsolicited notifications and enables per-command notification futures.
   */
  private async _subscribeBLENotifications() {
    if (!this.client || typeof this.client.devices?.get !== 'function') { return }
    const dev = this.client.devices.get(this.opts.id)
    if (!dev || typeof dev.mac !== 'string' || !dev.mac) { return }
    // Only subscribe once per device
    if (BLE_NOTIFICATION_HANDLERS.has(dev.mac)) { return }
    if (typeof dev.subscribeNotifications === 'function') {
      const handler = (payload: Buffer) => {
        // If a per-command notification future is waiting, let node-switchbot handle it
        // Otherwise, log unsolicited notification
        if (payload && payload.length > 0) {
          // Unsolicited notification logging
          // (node-switchbot will resolve per-command futures internally)
          this.log.debug(`[BLE] Unsolicited notification from ${dev.mac}: ${payload.toString('hex')}`)
        }
      }
      try {
        // Subscribe and remember handler for possible cleanup
        await dev.subscribeNotifications(handler)
        BLE_NOTIFICATION_HANDLERS.set(dev.mac, handler)
      } catch (e) {
        // ignore if subscription fails
      }
    }
  }

  /**
   * Await a BLE notification for this device (for advanced use in subclasses)
   * Returns the notification payload or throws on timeout.
   */
  protected async _awaitBLENotification(timeoutMs = 5000): Promise<Buffer> {
    if (!this.client || typeof this.client.devices?.get !== 'function') { throw new Error('No BLE client/device') }
    const dev = this.client.devices.get(this.opts.id)
    if (!dev || typeof dev.mac !== 'string' || !dev.mac) { throw new Error('No BLE MAC for device') }
    if (typeof dev.bleConnection?.sendCommand !== 'function') { throw new TypeError('BLE connection does not support sendCommand') }
    // This is a low-level utility; in most cases, node-switchbot handles notification futures for commands
    // Here, we expose a direct await for advanced use
    return new Promise<Buffer>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const handler = (payload: Buffer) => {
        clearTimeout(timer)
        dev.bleConnection?.unsubscribeNotifications(dev.mac, handler)
        resolve(payload)
      }
      dev.bleConnection?.subscribeNotifications(dev.mac, handler).then(() => {
        timer = setTimeout(() => {
          dev.bleConnection?.unsubscribeNotifications(dev.mac, handler)
          reject(new Error('BLE notification timeout'))
        }, timeoutMs)
      }).catch(reject)
    })
  }

  /**
   * How long a fetched state is reused. HomeKit reads every characteristic of
   * an accessory together, so without this a single read costs one API request
   * per characteristic.
   */
  private static readonly STATE_TTL_MS = 15_000

  /** Marks a state that carries no readings, so a caller can skip it. */
  static readonly UNREADABLE = Symbol('unreadable')

  private stateCache?: { at: number, value: any }
  private stateInFlight?: Promise<any>

  async getState(): Promise<any> {
    if (this.stateCache && (Date.now() - this.stateCache.at) < GenericDevice.STATE_TTL_MS) {
      return this.stateCache.value
    }
    // Collapse the burst of reads HomeKit makes into a single fetch.
    if (this.stateInFlight) {
      return this.stateInFlight
    }
    const request = this.fetchState()
      .then((value) => {
        if (this.stateInFlight !== request) {
          return this.getState()
        }
        if (value === GenericDevice.UNREADABLE) {
          // Do not cache a failure. Caching it would hold every characteristic
          // at its fallback for the whole window after one transient error.
          return { id: this.opts.id, type: this.opts.type, unreadable: true }
        }
        this.stateCache = {
          at: Date.now(),
          value,
        }
        return value
      })
      .finally(() => {
        if (this.stateInFlight === request) {
          this.stateInFlight = undefined
        }
      })
    this.stateInFlight = request
    return request
  }

  protected replaceCachedState(value?: any): void {
    // An older request must neither repopulate the cache nor return its stale reading.
    this.stateInFlight = undefined
    this.stateCache = value === undefined
      ? undefined
      : {
          at: Date.now(),
          value,
        }
  }

  protected readDeviceStatus(device: any): Promise<any> {
    return device.getStatus()
  }

  protected async fetchState(): Promise<any> {
    // Default: return minimal info; implementations should override
    if (this.client && typeof this.client.getDevice === 'function') {
      try {
        const raw = await this.client.getDevice(this.opts.id)
        // If this is a BLE buffer/array, validate length (common BLE status: 12 bytes, but may vary by device)
        if (raw && (raw instanceof Buffer || Array.isArray(raw) || raw instanceof Uint8Array)) {
          // Default to 12, override per device if needed
          if (!validateBLEResponseLength(raw, 12, this.opts.type, this.log)) {
            return {
              id: this.opts.id,
              type: this.opts.type,
              error: 'invalid_ble_response_length',
              raw,
            }
          }
        }
        // Normalize common response shapes
        try {
          const device = raw?.body ?? raw
          // node-switchbot returns a device instance, not a status. The instance
          // exposes id/name/deviceType/mac but carries no readings, so a caller
          // reading state.temperature would get undefined. Ask it for status.
          if (device && typeof device.getStatus === 'function') {
            const status = await this.readDeviceStatus(device)
            if (status && typeof status === 'object') {
              return status
            }
            // Fall through to the minimal info below rather than returning the
            // instance, which would look like a state with every field missing.
          } else {
            return device
          }
        } catch (e: any) {
          this.log?.debug?.(`getState: could not read status for ${this.opts.id}:`, e instanceof Error
            ? e.message
            : e)
        }
      } catch (e) {
        // ignore and fallback
      }
    }
    return GenericDevice.UNREADABLE
  }

  async setState(change: any): Promise<any> {
    // Apply change via SwitchBot API in real implementation
    // Translate common high-level changes into SwitchBot OpenAPI commands
    if (!this.client) {
      return { success: false, reason: 'no client', change }
    }

    const cmdBody: any = {}

    if (typeof change.on === 'boolean') {
      cmdBody.command = change.on ? 'turnOn' : 'turnOff'
      cmdBody.parameter = 'default'
      cmdBody.commandType = 'command'
    } else if (typeof change.brightness === 'number') {
      const v = Math.max(0, Math.min(100, Number(change.brightness)))
      cmdBody.command = 'setBrightness'
      cmdBody.parameter = String(v)
      cmdBody.commandType = 'command'
    } else if (typeof change.speed === 'number') {
      const v = Math.max(0, Math.min(100, Number(change.speed)))
      cmdBody.command = 'setFanSpeed'
      cmdBody.parameter = String(v)
      cmdBody.commandType = 'command'
    } else if (typeof change.position === 'number') {
      const v = Math.max(0, Math.min(100, Number(change.position)))
      cmdBody.command = 'setPosition'
      cmdBody.parameter = String(v)
      cmdBody.commandType = 'command'
    } else if (typeof change.locked === 'boolean') {
      cmdBody.command = change.locked ? 'lock' : 'unlock'
      cmdBody.parameter = 'default'
      cmdBody.commandType = 'command'
    } else if (typeof change.start === 'boolean') {
      cmdBody.command = change.start ? 'start' : 'stop'
      cmdBody.parameter = 'default'
      cmdBody.commandType = 'command'
    } else {
      // If caller supplied an explicit command body, pass through
      if (change && typeof change.command === 'string') {
        Object.assign(cmdBody, change)
      } else {
        // Fallback: send raw change to client setDeviceState
        try {
          if (typeof this.client.setDeviceState === 'function') {
            return await this.client.setDeviceState(this.opts.id, change)
          }
          if (typeof this.client.sendCommand === 'function') {
            return await this.client.sendCommand(this.opts.id, change)
          }
        } catch (err) {
          const e = err as any
          return { success: false, reason: e?.message ?? String(e) }
        }
        return { success: false, reason: 'unsupported change', change }
      }
    }

    try {
      return await this.client.setDeviceState(this.opts.id, cmdBody)
    } catch (err) {
      // try alternative client API if available
      try {
        if (typeof this.client.sendCommand === 'function') {
          return await this.client.sendCommand(this.opts.id, cmdBody)
        }
      } catch (e2) {
        // ignore
      }
      const e = err as any
      return { success: false, reason: e?.message ?? String(e) }
    }
  }

  createHAPAccessory(api: any): any {
    // Default HAP descriptor: a Switch service with On characteristic
    return {
      services: [
        {
          type: 'Switch',
          characteristics: {
            On: {
              get: async () => {
                const s = await this.getState()
                return !!(s && (s.on === true || s.state === 'on' || s.power === 'on'))
              },
              set: async (v: any) => {
                await this.setState({ on: !!v })
              },
            },
          },
        },
      ],
    }
  }

  // Default Matter descriptor mirrors HAP descriptor structure so the
  // platform can construct a Matter accessory representation when
  // Homebridge Matter APIs are available. Device subclasses may override
  // this to provide Matter-specific clusters/attributes if desired.
  async createMatterAccessory(api: any): Promise<any> {
    // Dynamically detect features from getState()
    const state = await this.getState()
    const clusters: any[] = []

    // On/Off (Switch/Plug/Generic)
    if ('on' in state || 'power' in state || 'state' in state) {
      clusters.push({
        type: 'OnOff',
        clusterId: MATTER_CLUSTER_IDS.OnOff,
        attributes: {
          onOff: {
            read: async () => !!(await this.getState()).on || (await this.getState()).power === 'on' || (await this.getState()).state === 'on',
            write: async (v: any) => this.setState({ on: !!v }),
          },
          [MATTER_ATTRIBUTE_IDS.OnOff.OnOff]: {
            read: async () => !!(await this.getState()).on || (await this.getState()).power === 'on' || (await this.getState()).state === 'on',
            write: async (v: any) => this.setState({ on: !!v }),
          },
        },
      })
    }

    // Brightness (Light)
    if ('brightness' in state) {
      clusters.push({
        type: 'LevelControl',
        clusterId: MATTER_CLUSTER_IDS.LevelControl,
        attributes: {
          currentLevel: {
            read: async () => (await this.getState()).brightness ?? 100,
            write: async (v: any) => this.setState({
              brightness: Number(v),
            }),
          },
          [MATTER_ATTRIBUTE_IDS.LevelControl.CurrentLevel]: {
            read: async () => (await this.getState()).brightness ?? 100,
            write: async (v: any) => this.setState({
              brightness: Number(v),
            }),
          },
        },
      })
    }

    // Color (Light)
    if ('hue' in state && 'saturation' in state) {
      clusters.push({
        type: 'ColorControl',
        clusterId: MATTER_CLUSTER_IDS.ColorControl,
        attributes: {
          colorMode: {
            read: async () => 0,
          },
          colorHue: {
            read: async () => (await this.getState()).hue ?? 0,
            write: async (v: any) => this.setState({
              hue: Number(v),
            }),
          },
          [MATTER_ATTRIBUTE_IDS.ColorControl.CurrentHue]: {
            read: async () => (await this.getState()).hue ?? 0,
            write: async (v: any) => this.setState({
              hue: Number(v),
            }),
          },
          colorSaturation: {
            read: async () => (await this.getState()).saturation ?? 0,
            write: async (v: any) => this.setState({
              saturation: Number(v),
            }),
          },
          [MATTER_ATTRIBUTE_IDS.ColorControl.CurrentSaturation]: {
            read: async () => (await this.getState()).saturation ?? 0,
            write: async (v: any) => this.setState({
              saturation: Number(v),
            }),
          },
          ...(typeof state.colorTemperature === 'number' || typeof state.kelvin === 'number'
            ? {
                colorTemperature: {
                  read: async () => typeof (await this.getState()).colorTemperature === 'number'
                    ? (await this.getState()).colorTemperature
                    : Math.round(1000000 / ((await this.getState()).kelvin ?? 2500)),
                  write: async (v: any) => this.setState({
                    colorTemperature: Number(v),
                  }),
                },
                [MATTER_ATTRIBUTE_IDS.ColorControl.ColorTemperatureMireds]: {
                  read: async () => typeof (await this.getState()).colorTemperature === 'number'
                    ? (await this.getState()).colorTemperature
                    : Math.round(1000000 / ((await this.getState()).kelvin ?? 2500)),
                  write: async (v: any) => this.setState({
                    colorTemperature: Number(v),
                  }),
                },
              }
            : {}),
        },
      })
    }

    // Temperature sensor
    if ('temperature' in state) {
      clusters.push({
        type: 'TemperatureMeasurement',
        // No clusterId, not present in MATTER_CLUSTER_IDS
        attributes: {
          measuredValue: {
            read: async () => (await this.getState()).temperature ?? 0,
          },
        },
      })
    }

    // Humidity sensor
    if ('humidity' in state) {
      clusters.push({
        type: 'RelativeHumidityMeasurement',
        clusterId: MATTER_CLUSTER_IDS.RelativeHumidityMeasurement,
        attributes: {
          measuredValue: {
            read: async () => (await this.getState()).humidity ?? 0,
          },
        },
      })
    }

    // CO2 sensor
    if ('CO2' in state) {
      clusters.push({
        type: 'AirQuality',
        attributes: {
          CO2: {
            read: async () => (await this.getState()).CO2 ?? 0,
          },
        },
      })
    }

    // Lock
    if ('lockState' in state || 'locked' in state) {
      clusters.push({
        type: 'DoorLock',
        clusterId: MATTER_CLUSTER_IDS.DoorLock,
        attributes: {
          lockState: {
            read: async () => (await this.getState()).lockState ?? (await this.getState()).locked
              ? 1
              : 0,
            write: async (v: any) => this.setState({ locked: !!v }),
          },
        },
      })
    }

    // Motion sensor
    if ('moveDetected' in state || 'motion' in state) {
      clusters.push({
        type: 'OccupancySensing',
        // No clusterId, not present in MATTER_CLUSTER_IDS
        attributes: {
          // Occupancy is a bitmap: matter.js expects { occupied }, not 1/0
          occupancy: {
            read: async () => {
              const s = await this.getState()
              return { occupied: s?.moveDetected === true || s?.motion === true }
            },
          },
        },
      })
    }

    // Contact sensor
    if ('openState' in state || 'contact' in state || 'open' in state) {
      clusters.push({
        type: 'BooleanState',
        // No clusterId, not present in MATTER_CLUSTER_IDS
        attributes: {
          stateValue: {
            read: async () => (await this.getState()).openState === 'open' || (await this.getState()).open === true
              ? 1
              : 0,
          },
        },
      })
    }

    // Leak sensor
    if ('leak' in state || 'status' in state) {
      clusters.push({
        type: 'LeakSensor',
        attributes: {
          leakDetected: {
            read: async () => (await this.getState()).leak === true || (await this.getState()).status === 1
              ? 1
              : 0,
          },
        },
      })
    }

    // Energy monitoring (Plug)
    if ('voltage' in state || 'power' in state || 'electricCurrent' in state) {
      clusters.push({
        type: 'ElectricalMeasurement',
        // No clusterId, not present in MATTER_CLUSTER_IDS
        attributes: {
          voltage: {
            read: async () => (await this.getState()).voltage ?? 0,
          },
          power: {
            read: async () => (await this.getState()).power ?? 0,
          },
          electricCurrent: {
            read: async () => (await this.getState()).electricCurrent ?? 0,
          },
        },
      })
    }

    // Fan
    if ('speed' in state || 'fanSpeed' in state) {
      clusters.push({
        type: 'FanControl',
        clusterId: MATTER_CLUSTER_IDS.FanControl,
        attributes: {
          speedCurrent: {
            read: async () => (await this.getState()).speed ?? (await this.getState()).fanSpeed ?? 0,
            write: async (v: any) => this.setState({
              speed: Number(v),
            }),
          },
        },
      })
    }

    // Vacuum
    if ('workingStatus' in state) {
      clusters.push({
        type: 'RobotVacuumCleaner',
        attributes: {
          workingStatus: {
            read: async () => (await this.getState()).workingStatus ?? 'StandBy',
          },
        },
      })
    }

    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters,
    }
  }
}

// Specific device classes can extend GenericDevice for custom behavior.
export class BotDevice extends GenericDevice {
  private lastCommand?: { on: boolean, at: number }

  createHAPAccessory(api: any): any {
    const config = this.cfg.devices?.find((device: any) => (device.deviceId ?? device.id) === this.opts.id)
    // Keep the old per-device type override for configurations made before v5.
    const display = config?.botDisplay ?? config?.type ?? 'switch'
    // `botMode` is accepted as an alias for `mode` (it was proposed in #1395 before `mode` existed).
    const mode = config?.mode || config?.botMode
    const pressMode = mode === 'press' || mode === 'multipress'
      || (display === 'door' && mode !== 'switch')

    const isOn = async () => {
      if (pressMode) {
        return false
      }
      if (this.lastCommand && Date.now() - this.lastCommand.at < 15_000) {
        return this.lastCommand.on
      }
      const state = await this.getState()
      return !!(state && (state.on === true || state.state === 'on' || state.power === 'on'))
    }

    const setOn = async (on: boolean) => {
      if (pressMode && !on) {
        return
      }
      const command = pressMode
        ? 'press'
        : on ? 'turnOn' : 'turnOff'
      const result = await this.setState({ command, parameter: 'default', commandType: 'command' })
      if (result !== true && result?.success !== true) {
        throw new Error(`SwitchBot Bot ${command} failed: ${result?.reason ?? 'unknown error'}`)
      }
      if (!pressMode) {
        this.lastCommand = {
          on,
          at: Date.now(),
        }
      }
    }

    const control = (name: string, active: number | boolean, inactive: number | boolean, requestedOn: (value: any) => boolean) => ({
      get: async () => (await isOn())
        ? active
        : inactive,
      set: async (value: any) => setOn(requestedOn(value)),
      ...(pressMode
        ? {
            refreshAfterSet: [name],
          }
        : {}),
    })
    const position = () => ({
      CurrentPosition: {
        get: async () => (await isOn())
          ? 100
          : 0,
      },
      PositionState: {
        get: async () => 2,
      },
      TargetPosition: control('TargetPosition', 100, 0, value => Number(value) > 0),
    })
    const active = (value: any) => Number(value) === 1
    const presentations: Record<string, { type: string, characteristics: Record<string, any> }> = {
      switch: {
        type: 'Switch',
        characteristics: {
          On: control('On', true, false, value => value === true),
        },
      },
      outlet: {
        type: 'Outlet',
        characteristics: {
          On: control('On', true, false, value => value === true),
        },
      },
      door: {
        type: 'Door',
        characteristics: position(),
      },
      window: {
        type: 'Window',
        characteristics: position(),
      },
      windowcovering: {
        type: 'WindowCovering',
        characteristics: position(),
      },
      garagedoor: {
        type: 'GarageDoorOpener',
        characteristics: {
          CurrentDoorState: {
            get: async () => (await isOn())
              ? 0
              : 1,
          },
          TargetDoorState: control('TargetDoorState', 0, 1, value => Number(value) === 0),
          ObstructionDetected: {
            get: async () => false,
          },
        },
      },
      lock: {
        type: 'LockMechanism',
        characteristics: {
          LockCurrentState: {
            get: async () => (await isOn())
              ? 0
              : 1,
          },
          LockTargetState: control('LockTargetState', 0, 1, value => Number(value) === 0),
        },
      },
      faucet: {
        type: 'Faucet',
        characteristics: {
          Active: control('Active', 1, 0, active),
        },
      },
      fan: {
        type: 'Fanv2',
        characteristics: {
          Active: control('Active', 1, 0, active),
        },
      },
      stateful: {
        type: 'StatefulProgrammableSwitch',
        characteristics: {
          ProgrammableSwitchEvent: {},
          ProgrammableSwitchOutputState: {
            ...control('ProgrammableSwitchOutputState', 1, 0, active),
            ...(pressMode
              ? {
                  refreshAfterSet: ['ProgrammableSwitchOutputState'],
                }
              : {}),
            afterSet: (value: any, service: any, hap: any) => {
              if (!pressMode || active(value)) {
                service.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent).sendEventNotification(0)
              }
            },
          },
        },
      },
    }

    return {
      services: [presentations[display] ?? presentations.switch],
    }
  }
}

export class CurtainDevice extends GenericDevice {
  private lastKnownPosition = 0
  private lastTargetPosition = 0
  private positionState = 2
  private preferLocalPositionUntil = 0
  private lastAdvertisement?: object
  private positionBeforeCommand?: number

  protected clampHomeKitPosition(position: number): number {
    return Math.max(0, Math.min(100, Math.round(Number(position))))
  }

  protected toHomeKitPosition(switchBotPosition: number): number {
    return 100 - this.clampHomeKitPosition(switchBotPosition)
  }

  protected toSwitchBotPosition(homeKitPosition: number): number {
    return 100 - this.clampHomeKitPosition(homeKitPosition)
  }

  private async getPositionForHomeKit(): Promise<number> {
    const device = this.client?.getCachedDevice?.(this.opts.id)
    if (device?.hasBLE?.()) {
      const advertisement = device.getInfo?.()?.bleServiceData
      if (advertisement && advertisement !== this.lastAdvertisement) {
        this.lastAdvertisement = advertisement
        if (typeof advertisement.position === 'number' && Number.isFinite(advertisement.position)) {
          const position = this.toHomeKitPosition(advertisement.position)
          if (this.positionBeforeCommand === undefined || position !== this.positionBeforeCommand) {
            this.lastKnownPosition = position
            this.lastTargetPosition = position
          }
        }
      }
      return this.lastKnownPosition
    }
    if (Date.now() < this.preferLocalPositionUntil) {
      return this.lastKnownPosition
    }
    const state = await Promise.race([
      this.getState(),
      new Promise(resolve => setTimeout(resolve, 1000)),
    ])
    if (Date.now() < this.preferLocalPositionUntil) {
      return this.lastKnownPosition
    }
    if (typeof state?.position === 'number') {
      this.lastKnownPosition = this.toHomeKitPosition(Number(state.position))
      this.lastTargetPosition = this.lastKnownPosition
    }
    return this.lastKnownPosition
  }

  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'WindowCovering',
          characteristics: {
            CurrentPosition: {
              get: async () => {
                void this.getPositionForHomeKit().catch(() => {})
                return this.lastKnownPosition
              },
            },
            PositionState: {
              get: async () => this.positionState,
            },
            TargetPosition: {
              get: async () => {
                void this.getPositionForHomeKit().catch(() => {})
                return this.lastTargetPosition
              },
              set: async (v: any) => {
                const position = this.clampHomeKitPosition(Number(v))
                const bleDevice = this.client?.getCachedDevice?.(this.opts.id)
                if (bleDevice?.hasBLE?.()) {
                  await this.getPositionForHomeKit()
                }
                const previousPosition = this.lastKnownPosition
                this.lastTargetPosition = position
                this.positionState = position > this.lastKnownPosition
                  ? 1
                  : position < this.lastKnownPosition
                    ? 0
                    : 2
                try {
                  const result = await this.setState({
                    position: this.toSwitchBotPosition(position),
                  })
                  if (result === false || result?.success === false) {
                    throw new Error(result?.reason ?? 'Curtain position command failed')
                  }
                  this.lastKnownPosition = position
                  if (bleDevice?.hasBLE?.()) {
                    this.positionBeforeCommand = previousPosition
                  }
                  this.preferLocalPositionUntil = Date.now() + 30000
                } catch (error) {
                  this.lastTargetPosition = this.lastKnownPosition
                  throw error
                } finally {
                  this.positionState = 2
                }
              },
              refreshAfterSet: ['CurrentPosition', 'TargetPosition', 'PositionState'],
            },
          },
        },
      ],
    }
  }

  // Matter-specific descriptor for Curtain (WindowCovering cluster) with new attributes
  async createMatterAccessory(api: any): Promise<any> {
    // Get current state for dynamic attributes
    const state = await this.getState()
    // Compose attributes for Matter WindowCovering cluster
    const attributes: Record<string, any> = {
      currentPositionLiftPercent100ths: {
        read: async () => {
          const s = await this.getState()
          return typeof s.position === 'number'
            ? Math.round(s.position * 100)
            : 0
        },
        write: undefined,
      },
      targetPositionLiftPercent100ths: {
        read: async () => {
          const s = await this.getState()
          return typeof s.position === 'number'
            ? Math.round(s.position * 100)
            : 0
        },
        write: async (v: any) => this.setState({
          position: Math.round(Number(v) / 100),
        }),
      },
      operationalStatus: {
        read: async () => state.operationalStatus ?? { global: 0, lift: 0, tilt: 0 },
        write: undefined,
      },
      endProductType: {
        read: async () => state.endProductType ?? 0,
        write: undefined,
      },
      configStatus: {
        read: async () => state.configStatus ?? {
          operational: true,
          onlineReserved: true,
          liftMovementReversed: false,
          liftPositionAware: true,
          tiltPositionAware: false,
          liftEncoderControlled: true,
          tiltEncoderControlled: false,
        },
        write: undefined,
      },
    }
    // If tilt is supported, add tilt attributes
    if (typeof state.tilt === 'number') {
      attributes.currentPositionTiltPercent100ths = {
        read: async () => {
          const s = await this.getState()
          return typeof s.tilt === 'number'
            ? Math.round(s.tilt * 100)
            : 0
        },
        write: undefined,
      }
      attributes.targetPositionTiltPercent100ths = {
        read: async () => {
          const s = await this.getState()
          return typeof s.tilt === 'number'
            ? Math.round(s.tilt * 100)
            : 0
        },
        write: async (v: any) => this.setState({
          tilt: Math.round(Number(v) / 100),
        }),
      }
    }
    const windowCoveringCluster = {
      type: 'WindowCovering',
      clusterId: MATTER_CLUSTER_IDS.WindowCovering,
      attributes,
    }
    // Provide both array and named property for clusters for compatibility with test expectations
    const clustersArr: any[] = [windowCoveringCluster]
    const clusters: any = [...clustersArr]
    // Always set clusters.windowCovering to the WindowCovering cluster by clusterId
    const foundWC = clustersArr.find((c: any) => c && c.clusterId === MATTER_CLUSTER_IDS.WindowCovering)
    clusters.windowCovering = foundWC || null
    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters,
    }
  }
}

export class FanDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'Fan',
          characteristics: {
            On: {
              get: async () => {
                const s = await this.getState()
                return !!(s && (s.on === true || s.state === 'on'))
              },
              set: async (v: any) => {
                await this.setState({ on: !!v })
              },
            },
            RotationSpeed: {
              get: async () => {
                const s = await this.getState()
                return typeof s.speed === 'number'
                  ? s.speed
                  : 0
              },
              set: async (v: any) => {
                await this.setState({
                  speed: Number(v),
                })
              },
            },
          },
        },
      ],
    }
  }

  async setState(change: any): Promise<any> {
    if (!this.client) { return { success: false, reason: 'no client' } }

    // Oscillation support
    if (typeof change.oscillate === 'boolean') {
      const body = {
        command: 'setOscillation',
        parameter: change.oscillate ? 'on' : 'off',
        commandType: 'command',
      }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    // Swing / sweep support (angle or mode)
    if (change && (typeof change.swing === 'boolean' || typeof change.swingAngle === 'number' || typeof change.swingMode === 'string')) {
      let param: string = 'default'
      if (typeof change.swingMode === 'string') { param = change.swingMode } else if (typeof change.swingAngle === 'number') { param = String(Number(change.swingAngle)) } else {
        param = change.swing ? 'on' : 'off'
      }

      const body = { command: 'setSwing', parameter: param, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    return super.setState(change)
  }

  // Matter-specific descriptor for Fan
  createMatterAccessory(api: any): any {
    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters: [
        {
          // OnOff cluster
          type: 'OnOff',
          clusterId: MATTER_CLUSTER_IDS.OnOff,
          attributes: {
            onOff: {
              read: async () => { const s = await this.getState(); return !!(s && (s.on === true || s.state === 'on')) },
              write: async (v: any) => this.setState({ on: !!v }),
            },
            // numeric attribute id for onOff
            [MATTER_ATTRIBUTE_IDS.OnOff.OnOff]: {
              read: async () => { const s = await this.getState(); return !!(s && (s.on === true || s.state === 'on')) },
              write: async (v: any) => this.setState({ on: !!v }),
            },
          },
        },
        {
          // Fan Control cluster
          type: 'FanControl',
          clusterId: MATTER_CLUSTER_IDS.FanControl,
          attributes: {
            rotationSpeed: {
              read: async () => {
                const s = await this.getState(); return typeof s.speed === 'number'
                  ? s.speed
                  : 0
              },
              write: async (v: any) => this.setState({
                speed: Number(v),
              }),
            },
            [MATTER_ATTRIBUTE_IDS.FanControl.SpeedCurrent]: {
              read: async () => {
                const s = await this.getState(); return typeof s.speed === 'number'
                  ? s.speed
                  : 0
              },
              write: async (v: any) => this.setState({
                speed: Number(v),
              }),
            },
            oscillation: {
              read: async () => { const s = await this.getState(); return !!s?.oscillating },
              write: async (v: any) => this.setState({ oscillate: !!v }),
            },
            swingMode: {
              read: async () => { const s = await this.getState(); return s?.swingMode ?? null },
              write: async (v: any) => this.setState({ swingMode: v }),
            },
          },
        },
      ],
    }
  }
}
export class LightDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'Lightbulb',
          characteristics: {
            On: {
              get: async () => {
                const s = await this.getState()
                return !!(s && (s.on === true || s.state === 'on' || s.power === 'on'))
              },
              set: async (v: any) => {
                await this.setState({ on: !!v })
              },
            },
            Brightness: {
              props: { minValue: 0, maxValue: 100, minStep: 1 },
              get: async () => {
                const s = await this.getState()
                return typeof s.brightness === 'number'
                  ? s.brightness
                  : 100
              },
              set: async (v: any) => {
                await this.setState({
                  brightness: Number(v),
                })
              },
            },
            Hue: {
              props: { minValue: 0, maxValue: 360, minStep: 1 },
              get: async () => {
                const s = await this.getState()
                // prefer explicit hue if provided
                if (s && typeof s.hue === 'number') { return s.hue }
                // try HSV from color hex
                const hex = s?.color || s?.colorHex || s?.colour
                if (typeof hex === 'string' && HEX_COLOR_REGEX.test(hex)) {
                  const h = (() => {
                    const hsl = (h: number, s: number, l: number) => ({ h, s, l })
                    // convert hex -> rgb -> hsv
                    const cleaned = hex.replace('#', '')
                    const r = Number.parseInt(cleaned.substr(0, 2), 16) / 255
                    const g = Number.parseInt(cleaned.substr(2, 2), 16) / 255
                    const b = Number.parseInt(cleaned.substr(4, 2), 16) / 255
                    const mx = Math.max(r, g, b); const mn = Math.min(r, g, b)
                    const d = mx - mn
                    if (d === 0) { return 0 }
                    let hue = 0
                    switch (mx) {
                      case r: hue = ((g - b) / d) % 6; break
                      case g: hue = (b - r) / d + 2; break
                      case b: hue = (r - g) / d + 4; break
                    }
                    hue = Math.round(hue * 60)
                    if (hue < 0) { hue += 360 }
                    return hue
                  })()
                  return h
                }
                return 0
              },
              set: async (v: any) => {
                await this.setState({
                  hue: Number(v),
                })
              },
            },
            Saturation: {
              props: { minValue: 0, maxValue: 100, minStep: 1 },
              get: async () => {
                const s = await this.getState()
                if (s && typeof s.saturation === 'number') { return s.saturation }
                // if color hex is available, derive saturation from rgb
                const hex = s?.color || s?.colorHex || s?.colour
                if (typeof hex === 'string' && HEX_COLOR_REGEX.test(hex)) {
                  const cleaned = hex.replace('#', '')
                  const r = Number.parseInt(cleaned.substr(0, 2), 16) / 255
                  const g = Number.parseInt(cleaned.substr(2, 2), 16) / 255
                  const b = Number.parseInt(cleaned.substr(4, 2), 16) / 255
                  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b)
                  const d = mx - mn
                  const sat = mx === 0
                    ? 0
                    : Math.round((d / mx) * 100)
                  return sat
                }
                return 0
              },
              set: async (v: any) => {
                await this.setState({
                  saturation: Number(v),
                })
              },
            },
            ColorTemperature: {
              props: { minValue: 153, maxValue: 500, minStep: 1 },
              get: async () => {
                const s = await this.getState()
                // prefer mired if provided
                if (s && typeof s.colorTemperature === 'number') { return s.colorTemperature }
                if (s && typeof s.color_temp === 'number') { return s.color_temp }
                // some devices provide kelvin
                if (s && typeof s.kelvin === 'number' && s.kelvin > 0) {
                  return Math.round(1000000 / s.kelvin)
                }
                return 400
              },
              set: async (v: any) => {
                await this.setState({
                  colorTemperature: Number(v),
                })
              },
            },
          },
        },
      ],
    }
  }

  async setState(change: any): Promise<any> {
    if (!this.client) { return { success: false, reason: 'no client' } }

    // Color temperature (mired) or brightness/hue/sat
    if (typeof change.colorTemperature === 'number' || typeof change.color_temp === 'number') {
      const v = String(Number(change.colorTemperature ?? change.color_temp))
      const body = { command: 'setColorTemperature', parameter: v, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    if (typeof change.hue === 'number' && typeof change.saturation === 'number') {
      const body = { command: 'setColor', parameter: `${Number(change.hue)},${Number(change.saturation)}`, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    if (change && typeof change.color === 'string') {
      const body = { command: 'setColor', parameter: change.color, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    // Fallback to generic handler (brightness/on)
    return super.setState(change)
  }

  // Matter-specific descriptor for lights (OnOff + Level + Color)
  createMatterAccessory(api: any): any {
    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters: [
        {
          // OnOff cluster
          type: 'OnOff',
          clusterId: MATTER_CLUSTER_IDS.OnOff,
          attributes: {
            onOff: {
              read: async () => { const s = await this.getState(); return !!(s && (s.on === true || s.state === 'on' || s.power === 'on')) },
              write: async (v: any) => this.setState({ on: !!v }),
            },
            [MATTER_ATTRIBUTE_IDS.OnOff.OnOff]: {
              read: async () => { const s = await this.getState(); return !!(s && (s.on === true || s.state === 'on' || s.power === 'on')) },
              write: async (v: any) => this.setState({ on: !!v }),
            },
          },
        },
        {
          // Level Control cluster
          type: 'LevelControl',
          clusterId: MATTER_CLUSTER_IDS.LevelControl,
          attributes: {
            currentLevel: {
              read: async () => {
                const s = await this.getState(); return typeof s.brightness === 'number'
                  ? s.brightness
                  : 100
              },
              write: async (v: any) => this.setState({
                brightness: Number(v),
              }),
            },
            [MATTER_ATTRIBUTE_IDS.LevelControl.CurrentLevel]: {
              read: async () => {
                const s = await this.getState(); return typeof s.brightness === 'number'
                  ? s.brightness
                  : 100
              },
              write: async (v: any) => this.setState({
                brightness: Number(v),
              }),
            },
          },
        },
        {
          // Color Control cluster
          type: 'ColorControl',
          clusterId: MATTER_CLUSTER_IDS.ColorControl,
          attributes: {
            // Required colorMode attribute for Matter conformance (0 = currentHueAndSaturation)
            colorMode: {
              read: async () => 0,
            },
            colorHue: {
              read: async () => {
                const s = await this.getState(); return typeof s.hue === 'number'
                  ? s.hue
                  : 0
              },
              write: async (v: any) => this.setState({
                hue: Number(v),
              }),
            },
            [MATTER_ATTRIBUTE_IDS.ColorControl.CurrentHue]: {
              read: async () => {
                const s = await this.getState(); return typeof s.hue === 'number'
                  ? s.hue
                  : 0
              },
              write: async (v: any) => this.setState({
                hue: Number(v),
              }),
            },
            colorSaturation: {
              read: async () => {
                const s = await this.getState(); return typeof s.saturation === 'number'
                  ? s.saturation
                  : 0
              },
              write: async (v: any) => this.setState({
                saturation: Number(v),
              }),
            },
            [MATTER_ATTRIBUTE_IDS.ColorControl.CurrentSaturation]: {
              read: async () => {
                const s = await this.getState(); return typeof s.saturation === 'number'
                  ? s.saturation
                  : 0
              },
              write: async (v: any) => this.setState({
                saturation: Number(v),
              }),
            },
            colorTemperature: {
              read: async () => {
                const s = await this.getState(); if (typeof s.colorTemperature === 'number') { return s.colorTemperature } if (typeof s.kelvin === 'number') { return Math.round(1000000 / s.kelvin) } return 400
              },
              write: async (v: any) => this.setState({
                colorTemperature: Number(v),
              }),
            },
            [MATTER_ATTRIBUTE_IDS.ColorControl.ColorTemperatureMireds]: {
              read: async () => {
                const s = await this.getState(); if (typeof s.colorTemperature === 'number') { return s.colorTemperature } if (typeof s.kelvin === 'number') { return Math.round(1000000 / s.kelvin) } return 400
              },
              write: async (v: any) => this.setState({
                colorTemperature: Number(v),
              }),
            },
          },
        },
      ],
    }
  }
}

export class LightStripDevice extends LightDevice {}

export class MotionSensorDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'MotionSensor',
          characteristics: {
            MotionDetected: {
              get: async () => {
                const s = await this.getState()
                return !!(s && s.motion === true)
              },
            },
          },
        },
      ],
    }
  }

  async setState(change: any): Promise<any> {
    if (!this.client) { return { success: false, reason: 'no client' } }

    // Oscillation support
    if (typeof change.oscillate === 'boolean') {
      const body = {
        command: 'setOscillation',
        parameter: change.oscillate ? 'on' : 'off',
        commandType: 'command',
      }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    // Swing / sweep support (angle or mode)
    if (change && (typeof change.swing === 'boolean' || typeof change.swingAngle === 'number' || typeof change.swingMode === 'string')) {
      let param: string = 'default'
      if (typeof change.swingMode === 'string') { param = change.swingMode } else if (typeof change.swingAngle === 'number') { param = String(Number(change.swingAngle)) } else {
        param = change.swing ? 'on' : 'off'
      }

      const body = { command: 'setSwing', parameter: param, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    return super.setState(change)
  }
}

export class ContactSensorDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'ContactSensor',
          characteristics: {
            ContactSensorState: {
              get: async () => {
                const s = await this.getState()
                return s && s.open
                  ? 1
                  : 0
              },
            },
          },
        },
      ],
    }
  }
}

export class VacuumDevice extends GenericDevice {
  // Use DeviceBase defaults (Switch-style) — no override needed
  createHAPAccessory(api: any) {
    return super.createHAPAccessory(api)
  }
}

interface LockCommand {
  id: number
  target: number
  expiresAt?: number
  confirmed?: number
  timers: NodeJS.Timeout[]
  publish?: (current: number) => void
}

const LOCK_CONFIRMATION_WINDOW_MS = 20_000

export class LockDevice extends GenericDevice {
  private trackHapStatusReads = false
  private statusReadOrder = 0
  private readonly statusReads = new WeakMap<object, number>()

  protected readDeviceStatus(device: any): Promise<any> {
    if (this.trackHapStatusReads && device.hasAPI?.() && typeof device.getLockInfo === 'function') {
      // The normalized SDK status substitutes 'locked' for a missing API field.
      return device.getLockInfo()
    }
    return super.readDeviceStatus(device)
  }

  protected async fetchState(): Promise<any> {
    if (!this.trackHapStatusReads) {
      return super.fetchState()
    }
    const order = ++this.statusReadOrder
    const state = await super.fetchState()
    if (state && typeof state === 'object') {
      const reading = { ...state }
      this.statusReads.set(reading, order)
      return reading
    }
    return state
  }

  createHAPAccessory(api: any) {
    const deviceType = String(this.opts.deviceType ?? this.opts.type).toLowerCase()
    const isClassicLock = deviceType === 'smart lock' || deviceType === 'lock'
    const bleEnabled = this.cfg.nodeClientConfig?.enableBLE ?? this.cfg.enableBLE
    const refreshAfterCommand = bleEnabled === false && isClassicLock
    this.trackHapStatusReads = refreshAfterCommand
    let commandId = 0
    let stateRevision = 0
    let lastReadOrder = 0
    let lastObserved: number | undefined
    let command: LockCommand | undefined

    const lockStateValue = (state: any) => {
      if (isClassicLock && state?.lockState === 'locked') {
        return 1
      }
      if (isClassicLock && state?.lockState === 'unlocked') {
        return 0
      }
      return state?.locked
        ? 1
        : 0
    }

    const readLockState = async () => lockStateValue(await this.getState())
    const knownLockState = (state: any) => state?.lockState === 'locked' || state?.lockState === 'unlocked'
      || typeof state?.locked === 'boolean'

    const observe = (state: any) => {
      if (!knownLockState(state)) {
        return
      }
      const order = this.statusReads.get(state)
      if (order === undefined || order < lastReadOrder) {
        return
      }
      lastReadOrder = order
      lastObserved = lockStateValue(state)
      return lastObserved
    }

    const finish = (active: LockCommand, reason: string) => {
      active.timers.forEach(timer => clearTimeout(timer))
      active.timers.length = 0
      this.log.debug(`[${this.opts.id}] Lock command ${active.id}: ${reason}`)
    }

    const confirm = (active: LockCommand, state: any, observed: number, source: string) => {
      active.confirmed = observed
      stateRevision++
      // Keep any newer request in flight. Its result may represent a subsequent
      // physical change and is ordered independently of the confirmation.
      if (this.statusReads.get(state) === this.statusReadOrder) {
        this.replaceCachedState(state)
      }
      finish(active, `confirmed by ${source}; follow-up ended`)
      active.publish?.(observed)
    }

    const readForHap = async (readTarget: boolean, publish: (value: number | undefined) => void) => {
      // The revision check and the HAP write must happen in the same turn.
      // Returning a plain Promise value to HAP leaves a gap after that check.
      for (;;) {
        const revision = stateRevision
        const state = await this.getState()
        if (revision !== stateRevision) {
          continue
        }
        const active = command
        const observed = observe(state)
        if (active?.expiresAt !== undefined && active.confirmed === undefined
          && Date.now() < active.expiresAt && observed === active.target) {
          confirm(active, state, observed, 'status read')
        }
        const pendingTarget = command?.confirmed === undefined
          ? command?.target
          : undefined
        publish(readTarget
          ? pendingTarget ?? lastObserved
          : lastObserved)
        return
      }
    }

    const setTarget = async (value: number) => {
      if (!refreshAfterCommand) {
        await this.setState({ locked: !!value })
        return
      }

      if (command && command.confirmed === undefined) {
        finish(command, 'superseded; follow-up ended')
      }
      const active: LockCommand = {
        id: ++commandId,
        target: value ? 1 : 0,
        timers: [],
      }
      command = active
      stateRevision++
      try {
        const result = await this.setState({ locked: !!value })
        if (command !== active) {
          throw new Error('Lock command superseded')
        }
        if (result !== true && result?.success !== true) {
          throw new Error('Lock command failed')
        }
        // Only reads started after the successful write can confirm it.
        stateRevision++
        active.expiresAt = Date.now() + LOCK_CONFIRMATION_WINDOW_MS
        this.replaceCachedState()
        this.log.debug(`[${this.opts.id}] Lock command ${active.id}: follow-up started for target ${active.target}`)
        return active
      } catch (error) {
        if (command === active) {
          command = undefined
          stateRevision++
          finish(active, 'write failed; follow-up ended')
        }
        throw error
      }
    }

    const afterSet = (_value: number, service: any, hap: any, active: LockCommand, isCurrent: () => boolean) => {
      const expiresAt = active.expiresAt
      if (!isCurrent() || command !== active || expiresAt === undefined) {
        return
      }
      active.publish = (value) => {
        if (!isCurrent()) {
          return
        }
        service.getCharacteristic(hap.Characteristic.LockCurrentState).updateValue(value)
        if (command === undefined || command === active) {
          service.getCharacteristic(hap.Characteristic.LockTargetState).updateValue(value)
        }
      }
      if (active.confirmed !== undefined) {
        active.publish(lastObserved ?? active.confirmed)
        return
      }

      const expiresIn = expiresAt - Date.now()
      for (const delay of [2000, 6000, 16_000]) {
        active.timers.push(setTimeout(async () => {
          if (!isCurrent() || command !== active || active.confirmed !== undefined || Date.now() >= expiresAt) {
            return
          }
          this.log.debug(`[${this.opts.id}] Lock command ${active.id}: requesting status at +${delay} ms`)
          const state = await this.fetchState()
          if (!isCurrent() || command !== active || active.confirmed !== undefined || Date.now() >= expiresAt) {
            return
          }
          const observed = observe(state)
          if (observed === active.target) {
            confirm(active, state, observed, 'follow-up')
          }
        }, Math.max(0, expiresIn - LOCK_CONFIRMATION_WINDOW_MS + delay)))
      }
      active.timers.push(setTimeout(() => {
        if (command === active && active.confirmed === undefined) {
          command = undefined
          stateRevision++
          this.replaceCachedState()
          finish(active, 'confirmation timed out; follow-up ended')
          if (isCurrent() && lastObserved !== undefined) {
            active.publish?.(lastObserved)
          }
        }
      }, Math.max(0, expiresIn)))
    }

    const lockGetter = (readTarget: boolean) => ({
      get: readLockState,
      ...(refreshAfterCommand && {
        readForHap: (publish: (value: number | undefined) => void) => readForHap(readTarget, publish),
      }),
    })

    return {
      services: [
        {
          type: 'LockMechanism',
          characteristics: {
            LockCurrentState: lockGetter(false),
            LockTargetState: {
              ...lockGetter(true),
              set: setTarget,
              ...(refreshAfterCommand && { afterSet }),
            },
          },
        },
      ],
    }
  }

  async setState(change: any): Promise<any> {
    if (!this.client) { return { success: false, reason: 'no client' } }

    // User management actions: add/remove/list users, unlock with pin
    if (change && typeof change.action === 'string') {
      const action = change.action
      try {
        if (action === 'addUser' && (change.user || change.userId) && (change.pin || change.code)) {
          const user = change.user ?? change.userId
          const p = String(change.pin ?? change.code)
          const body = { command: 'addUserCode', parameter: `${user}:${p}`, commandType: 'command' }
          return await this.client.setDeviceState(this.opts.id, body)
        }

        if (action === 'removeUser' && (change.user || change.userId)) {
          const user = change.user ?? change.userId
          const body = {
            command: 'removeUserCode',
            parameter: String(user),
            commandType: 'command',
          }
          return await this.client.setDeviceState(this.opts.id, body)
        }

        if (action === 'listUsers') {
          const body = { command: 'listUsers', parameter: 'default', commandType: 'command' }
          return await this.client.setDeviceState(this.opts.id, body)
        }

        if (action === 'unlockWithPin' && (change.pin || change.code)) {
          const p = String(change.pin ?? change.code)
          const body = { command: 'unlockWithPin', parameter: p, commandType: 'command' }
          return await this.client.setDeviceState(this.opts.id, body)
        }
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, { command: action, parameter: change.parameter ?? 'default', commandType: 'command' }) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    // Support setting lock PIN/passcode via `pin` or `passcode` (fallback)
    const pin = change?.pin ?? change?.passcode ?? change?.code
    if (typeof pin === 'string' || typeof pin === 'number') {
      const body = {
        command: 'setLockPin',
        parameter: String(pin),
        commandType: 'command',
      }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    return super.setState(change)
  }

  // Matter DoorLock descriptor including simple user-management actions
  createMatterAccessory(api: any): any {
    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters: [
        {
          // DoorLock cluster
          type: 'DoorLock',
          clusterId: MATTER_CLUSTER_IDS.DoorLock,
          attributes: {
            lockState: {
              read: async () => { const s = await this.getState(); return !!(s && s.locked) },
              write: async (v: any) => this.setState({ locked: !!v }),
            },
            [MATTER_ATTRIBUTE_IDS.DoorLock.LockState]: {
              read: async () => { const s = await this.getState(); return !!(s && s.locked) },
              write: async (v: any) => this.setState({ locked: !!v }),
            },
          },
        },
        {
          // DoorLock user mgmt cluster (conceptual)
          type: 'DoorLockUserManagement',
          clusterId: 0x0301,
          attributes: {
            addUser: {
              write: async (v: any) => this.setState({ action: 'addUser', user: v?.user, pin: v?.pin }),
            },
            removeUser: {
              write: async (v: any) => this.setState({ action: 'removeUser', user: v?.user }),
            },
            listUsers: {
              read: async () => { const r = await this.setState({ action: 'listUsers' }); return r },
              write: undefined,
            },
            unlockWithPin: {
              write: async (v: any) => this.setState({ action: 'unlockWithPin', pin: v?.pin }),
            },
          },
        },
      ],
    }
  }
}

export class HumidifierDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'HumidifierDehumidifier',
          characteristics: {
            Active: {
              get: async () => {
                const s = await this.getState()
                return s && s.on
                  ? 1
                  : 0
              },
              set: async (v: any) => {
                await this.setState({ on: v === 1 })
              },
            },
            CurrentHumidifierDehumidifierState: {
              get: async () => {
                const s = await this.getState()
                return s && s.on
                  ? 2
                  : 0 // 0 = Inactive, 2 = Humidifying
              },
            },
            TargetHumidifierDehumidifierState: {
              get: async () => 1, // 1 = Humidifier
              set: async (v: any) => {
                // Support humidifier mode
              },
            },
            CurrentRelativeHumidity: {
              get: async () => {
                const s = await this.getState()
                return typeof s.humidity === 'number'
                  ? s.humidity
                  : 0
              },
            },
            RelativeHumidityHumidifierThreshold: {
              get: async () => {
                const s = await this.getState()
                return typeof s.targetHumidity === 'number'
                  ? s.targetHumidity
                  : 50
              },
              set: async (v: any) => {
                await this.setState({
                  humidity: Number(v),
                })
              },
            },
          },
        },
      ],
    }
  }

  async setState(change: any): Promise<any> {
    if (!this.client) { return { success: false, reason: 'no client' } }

    if (typeof change.humidity === 'number') {
      const v = String(Number(change.humidity))
      const body = { command: 'setHumidity', parameter: v, commandType: 'command' }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    if (typeof change.dry === 'boolean') {
      const body = {
        command: 'setDry',
        parameter: change.dry ? 'on' : 'off',
        commandType: 'command',
      }
      try {
        return await this.client.setDeviceState(this.opts.id, body)
      } catch (err) {
        try {
          if (typeof this.client.sendCommand === 'function') { return await this.client.sendCommand(this.opts.id, body) }
        } catch (e) {}
        const e = err as any
        return { success: false, reason: e?.message ?? String(e) }
      }
    }

    return super.setState(change)
  }
}

// Provide Matter descriptor for humidifier (humidity and on/off)
export class HumidifierMatterDevice extends HumidifierDevice {
  async createMatterAccessory(api: any): Promise<any> {
    return {
      id: this.opts.id,
      name: this.opts.name ?? this.opts.type,
      protocol: 'matter',
      clusters: [
        {
          // Relative Humidity Sensor cluster
          type: 'RelativeHumiditySensor',
          clusterId: MATTER_CLUSTER_IDS.RelativeHumidityMeasurement,
          attributes: {
            currentRelativeHumidity: {
              read: async () => {
                const s = await this.getState(); return typeof s.humidity === 'number'
                  ? s.humidity
                  : 0
              },
              write: undefined,
            },
            [MATTER_ATTRIBUTE_IDS.RelativeHumidityMeasurement.MeasuredValue]: {
              read: async () => {
                const s = await this.getState(); return typeof s.humidity === 'number'
                  ? s.humidity
                  : 0
              },
              write: undefined,
            },
          },
        },
        {
          type: 'OnOff',
          clusterId: MATTER_CLUSTER_IDS.OnOff,
          attributes: {
            onOff: {
              read: async () => { const s = await this.getState(); return !!s?.on },
              write: async (v: any) => this.setState({ on: !!v }),
            },
            [MATTER_ATTRIBUTE_IDS.OnOff.OnOff]: {
              read: async () => { const s = await this.getState(); return !!s?.on },
              write: async (v: any) => this.setState({ on: !!v }),
            },
          },
        },
      ],
    }
  }
}

export class TemperatureSensorDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'TemperatureSensor',
          characteristics: {
            CurrentTemperature: {
              get: async () => {
                const s = await this.getState()
                return typeof s.temperature === 'number'
                  ? s.temperature
                  : 0
              },
            },
          },
        },
      ],
    }
  }
}

// Additional device classes (aliases / specialized variants)
export class RelaySwitchDevice extends GenericDevice {}
export class RelaySwitch1PMDevice extends GenericDevice {}
export class PlugDevice extends GenericDevice {
  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'Outlet',
          characteristics: {
            On: {
              get: async () => {
                const s = await this.getState()
                return !!(s && (s.on === true || s.state === 'on'))
              },
              set: async (v: any) => {
                await this.setState({ on: !!v })
              },
            },
            OutletInUse: {
              get: async () => {
                const s = await this.getState()
                return s && s.inUse
                  ? 1
                  : 0
              },
            },
          },
        },
      ],
    }
  }
}

export class PlugMiniDevice extends PlugDevice {}

/**
 * Blind Tilt: a WindowCovering whose position is how far the slats are open.
 *
 * node-switchbot reports and sets the tilt position as 0 = closed down, 50 = open,
 * 100 = closed up (pySwitchbot's scale, which node-switchbot also uses over the OpenAPI,
 * converting `setPosition` to `down;N` / `up;N`). HomeKit's 0-100 runs from closed to open, so 50 maps to 100%
 * and both closed ends map to 0%. When the blind closes again it closes towards the
 * side it was last reported on, down unless it was last seen tilted up.
 */
export class BlindTiltDevice extends CurtainDevice {
  private closeSide: 'up' | 'down' = 'down'

  protected override toHomeKitPosition(tiltPosition: number): number {
    const tilt = this.clampHomeKitPosition(tiltPosition)
    if (tilt > 50) {
      this.closeSide = 'up'
    } else if (tilt < 50) {
      this.closeSide = 'down'
    }
    return tilt <= 50
      ? tilt * 2
      : (100 - tilt) * 2
  }

  protected override toSwitchBotPosition(homeKitPosition: number): number {
    const half = Math.round(this.clampHomeKitPosition(homeKitPosition) / 2)
    return this.closeSide === 'up'
      ? 100 - half
      : half
  }
}
export class Curtain3Device extends CurtainDevice {}
export class RollerShadeDevice extends CurtainDevice {}

/** Default ppm at or above which HomeKit is told the CO2 level is abnormal. */
const CO2_ABNORMAL_PPM_DEFAULT = 1000

export class MeterDevice extends GenericDevice {
  /**
   * The Meter Pro (CO2) reports carbon dioxide as well. `opts.type` is 'meter'
   * for every meter variant, so check the configured device type.
   */
  protected reportsCO2(): boolean {
    return /co2/i.test(String((this.opts as any)?.deviceType ?? ''))
  }

  /** The ppm at which HomeKit reports carbon dioxide as detected. */
  protected co2AbnormalThreshold(): number {
    const value = Number((this.cfg as any)?.co2AbnormalThreshold)
    return Number.isFinite(value) && value > 0
      ? value
      : CO2_ABNORMAL_PPM_DEFAULT
  }

  createHAPAccessory(api: any) {
    const services: any[] = [
      {
        type: 'TemperatureSensor',
        characteristics: {
          CurrentTemperature: {
            get: async () => {
              const s = await this.getState()
              return typeof s.temperature === 'number'
                ? s.temperature
                : 0
            },
          },
        },
      },
      {
        type: 'HumiditySensor',
        characteristics: {
          CurrentRelativeHumidity: {
            get: async () => {
              const s = await this.getState()
              return typeof s.humidity === 'number'
                ? s.humidity
                : 0
            },
          },
        },
      },
    ]

    if (this.reportsCO2()) {
      const co2 = async (): Promise<number> => {
        const s = await this.getState()
        return typeof s.co2 === 'number'
          ? s.co2
          : 0
      }
      services.push({
        type: 'CarbonDioxideSensor',
        characteristics: {
          CarbonDioxideLevel: {
            get: co2,
          },
          CarbonDioxideDetected: {
            get: async () => ((await co2()) >= this.co2AbnormalThreshold()
              ? 1
              : 0),
          },
        },
      })
    }

    // Meters run on batteries. Same shape as the water detector's service: an
    // unknown level reports Not Available rather than a made-up number.
    const battery = async (): Promise<number> => {
      const s = await this.getState()
      const raw = s?.battery
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return Math.max(0, Math.min(100, raw))
      }
      throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    services.push({
      type: 'Battery',
      characteristics: {
        BatteryLevel: {
          get: battery,
        },
        StatusLowBattery: {
          get: async () => ((await battery()) < 20
            ? 1
            : 0),
        },
        ChargingState: {
          get: async () => 2,
        },
      },
    })

    return { services }
  }
}

/** Hub 2 reports temperature and humidity but has no battery. */
export class Hub2Device extends MeterDevice {
  createHAPAccessory(api: any) {
    const descriptor = super.createHAPAccessory(api)
    descriptor.services = descriptor.services.filter(service => service.type !== 'Battery')
    return descriptor
  }
}

export class WaterDetectorDevice extends GenericDevice {
  private _leakRefreshing = false
  private _leakRefreshTs = 0
  private lastLeakDetected?: boolean
  private readonly LEAK_REFRESH_TTL_MS = 30_000

  private lastBatteryLevel?: number
  private _batteryRefreshing = false
  private _batteryRefreshTs = 0
  private readonly BATTERY_REFRESH_TTL_MS = 30_000

  async init(): Promise<void> {
    await super.init()
    await this._refreshLeakState(!this.client)
    await this._refreshBattery()
  }

  private normalizeLeakDetected(state: any): boolean | undefined {
    if (typeof state?.leak === 'boolean') {
      return state.leak
    }
    if (typeof state?.waterLeakDetected === 'boolean') {
      return state.waterLeakDetected
    }
    if (typeof state?.body?.waterLeakDetected === 'boolean') {
      return state.body.waterLeakDetected
    }
    const status = state?.status ?? state?.body?.status
    if (typeof status === 'number') {
      return status === 1
    }
    if (typeof status === 'string') {
      return [
        '1',
        'leak',
        'leaked',
        'detected',
        'water_leak_detected',
      ].includes(status.toLowerCase())
    }
    return undefined
  }

  private normalizeBatteryLevel(state: any): number | undefined {
    const raw = state?.battery ?? state?.body?.battery
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return undefined
    }
    return Math.max(0, Math.min(100, raw))
  }

  private async getOpenAPIStatus(): Promise<any> {
    const token = this.cfg?.openApiToken
    const secret = this.cfg?.openApiSecret
    if (!token || !secret) {
      return undefined
    }

    try {
      const { OpenAPIClient } = await import('node-switchbot')
      const apiClient = new OpenAPIClient(token, secret)
      return await apiClient.getStatus(this.opts.id)
    } catch (e) {
      this.log?.debug?.(`[WaterDetector] direct OpenAPI refresh failed: ${(e as Error)?.message}`)
    }

    return undefined
  }

  private async readLeakDetected(fallbackToDeviceState = true): Promise<boolean | undefined> {
    const status = await this.getOpenAPIStatus()
    if (status) {
      const leak = this.normalizeLeakDetected(status)
      if (typeof leak === 'boolean') {
        return leak
      }
    }
    if (!fallbackToDeviceState) {
      return undefined
    }

    try {
      return this.normalizeLeakDetected(await this.getState())
    } catch (e) {
      this.log?.debug?.(`[WaterDetector] leak refresh failed: ${(e as Error)?.message}`)
    }

    return undefined
  }

  private async readBatteryLevel(): Promise<number | undefined> {
    const status = await this.getOpenAPIStatus()
    if (status) {
      const battery = this.normalizeBatteryLevel(status)
      if (typeof battery === 'number') {
        return battery
      }
    }

    return undefined
  }

  private async _refreshLeakState(fallbackToDeviceState = true): Promise<void> {
    if (this._leakRefreshing) {
      return
    }
    this._leakRefreshing = true
    try {
      const leakDetected = await this.readLeakDetected(fallbackToDeviceState)
      if (typeof leakDetected === 'boolean') {
        this.lastLeakDetected = leakDetected
        this._leakRefreshTs = Date.now()
      }
    } catch (e) {
      this.log?.debug?.(`[WaterDetector] leak refresh failed: ${(e as Error)?.message}`)
    } finally {
      this._leakRefreshing = false
    }
  }

  private async _refreshBattery(): Promise<void> {
    if (this._batteryRefreshing) {
      return
    }
    this._batteryRefreshing = true
    try {
      const battery = await this.readBatteryLevel()
      if (typeof battery === 'number') {
        this.lastBatteryLevel = battery
        this._batteryRefreshTs = Date.now()
      }
    } catch (e) {
      this.log?.debug?.(`[WaterDetector] battery refresh failed: ${(e as Error)?.message}`)
    } finally {
      this._batteryRefreshing = false
    }
  }

  private getLeakDetectedFast(api: any): number {
    if (Date.now() - this._leakRefreshTs >= this.LEAK_REFRESH_TTL_MS) {
      this._refreshLeakState().catch(() => undefined)
    }
    if (typeof this.lastLeakDetected === 'boolean') {
      return this.lastLeakDetected ? 1 : 0
    }
    throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  // Returns the cached battery level immediately and triggers a background
  // refresh if the cache is stale. Throws HapStatusError on true cold start
  // so HomeKit shows "Not Available" rather than fabricating a misleading
  // value or timing out (which surfaces as 0% in the Home app).
  private getBatteryFast(api: any): number {
    if (Date.now() - this._batteryRefreshTs >= this.BATTERY_REFRESH_TTL_MS) {
      this._refreshBattery().catch(() => undefined)
    }
    if (typeof this.lastBatteryLevel === 'number') {
      return this.lastBatteryLevel
    }
    throw new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  createHAPAccessory(api: any) {
    return {
      services: [
        {
          type: 'LeakSensor',
          characteristics: {
            LeakDetected: {
              get: () => this.getLeakDetectedFast(api),
            },
          },
        },
        {
          type: 'Battery',
          characteristics: {
            BatteryLevel: {
              get: () => this.getBatteryFast(api),
            },
            StatusLowBattery: {
              get: () => {
                const b = this.getBatteryFast(api)
                return b < 20
                  ? 1
                  : 0
              },
            },
            ChargingState: {
              get: () => 2,
            },
          },
        },
      ],
    }
  }
}

export class SmartFanDevice extends FanDevice {}

export class StripLightDevice extends LightStripDevice {}

export class WalletFinderDevice extends GenericDevice {}

// K10 / WoSweeper variants map to VacuumDevice
export class WoSweeperDevice extends VacuumDevice {}
export class WoSweeperMiniDevice extends VacuumDevice {}
export class WoSweeperMiniProDevice extends VacuumDevice {}
